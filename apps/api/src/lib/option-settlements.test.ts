import { describe, expect, test } from 'bun:test';
import { decodeCursor, encodeCursor } from './keyset';
import {
  SETTLEMENT_SYNC_MIN_INTERVAL_MS,
  shouldSyncOptionSettlements,
} from './option-settlements';

describe('settlement fetch throttle (at most once per hour per account, in-process)', () => {
  const now = 1_756_281_600_000;

  test('never fetched → fetch', () => {
    expect(shouldSyncOptionSettlements(undefined, now)).toBeTrue();
  });

  test('attempted within the hour (success or failure) → no fetch: a broken upstream must not be hit repeatedly by the 10s poll', () => {
    expect(shouldSyncOptionSettlements(now - 1, now)).toBeFalse();
    expect(
      shouldSyncOptionSettlements(
        now - SETTLEMENT_SYNC_MIN_INTERVAL_MS + 1,
        now,
      ),
    ).toBeFalse();
  });

  test('a full hour passed → fetching resumes (boundary inclusive)', () => {
    expect(
      shouldSyncOptionSettlements(now - SETTLEMENT_SYNC_MIN_INTERVAL_MS, now),
    ).toBeTrue();
    expect(
      shouldSyncOptionSettlements(
        now - SETTLEMENT_SYNC_MIN_INTERVAL_MS - 1,
        now,
      ),
    ).toBeTrue();
  });
});

/**
 * **Invariant** tests for settled-list (GET /options/settlements) pagination.
 *
 * Same idea as the keyset tests in perp-activity.test.ts: an in-memory
 * implementation replicates the server SQL's ordering and cursor predicate to
 * verify the predicate's shape — a mistake would only show up as "occasionally
 * one row missing", invisible from reading the code. Difference: settled_at
 * is a NOT NULL column (written from exchange ms timestamps), so there's no
 * NULLS LAST segment and the predicate is a simplified two-branch form:
 *   ORDER BY settled_at DESC, id DESC
 *   WHERE settled_at < c OR (settled_at = c AND id < cid)
 */
interface Row {
  ts: number;
  id: string;
}

function orderRows(rows: Row[]): Row[] {
  return [...rows].sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0; // id DESC
  });
}

/**
 * Replicates option-settlements.ts's settledKeysetAfter + limit+1 next-page
 * check
 */
function queryPage(
  rows: Row[],
  cursor: Row | undefined,
  limit: number,
): { page: Row[]; next?: Row } {
  const ordered = orderRows(rows).filter((r) => {
    if (!cursor) return true;
    return r.ts < cursor.ts || (r.ts === cursor.ts && r.id < cursor.id);
  });
  const page = ordered.slice(0, limit);
  const last = page.at(-1);
  return {
    page,
    ...(ordered.length > limit && last ? { next: last } : {}),
  };
}

describe('settled-list pagination invariants (keyset: settled_at DESC, id DESC)', () => {
  /**
   * Multiple rows in the same ms are normal: a batch of expiring contracts
   * settles at the same 08:00 UTC with identical exchange timestamps —
   * tie-breaking on id is all that keeps pagination free of duplicates and
   * gaps.
   */
  // Some day at 08:00 UTC
  const T = 1_756_281_600_000;
  const rows: Row[] = [
    { ts: T, id: 'e' },
    { ts: T, id: 'c' },
    { ts: T, id: 'a' },
    { ts: T - 86_400_000, id: 'd' },
    { ts: T - 86_400_000, id: 'b' },
    { ts: T - 2 * 86_400_000, id: 'f' },
    { ts: T - 3 * 86_400_000, id: 'g' },
  ];

  test('paging through every page = full ordered traversal, no row repeated or missed', () => {
    const seen: Row[] = [];
    let cursor: Row | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const { page, next } = queryPage(rows, cursor, 3);
      seen.push(...page);
      if (!next) break;
      cursor = next;
    }
    expect(seen).toEqual(orderRows(rows));
  });

  test('paging at a same-millisecond boundary: cursor lands among same-instant rows and the remaining ones are still reachable', () => {
    // Page 1 has 2 rows: {T,e} {T,c}, cursor = {T,c}; page 2 must continue
    // from {T,a}
    const p1 = queryPage(rows, undefined, 2);
    expect(p1.page.map((r) => r.id)).toEqual(['e', 'c']);
    const p2 = queryPage(rows, p1.next, 2);
    expect(p2.page.map((r) => r.id)).toEqual(['a', 'd']);
  });

  test('last page gives no next: both exact-multiple and short-page endings', () => {
    expect(queryPage(rows, undefined, 7).next).toBeUndefined();
    expect(queryPage(rows, undefined, 100).next).toBeUndefined();
  });

  test('cursor still points to the same row after an encode/decode round trip (same transport form as the route layer)', () => {
    const p1 = queryPage(rows, undefined, 3);
    const wire = encodeCursor(
      new Date((p1.next as Row).ts),
      (p1.next as Row).id,
    );
    const back = decodeCursor(wire);
    expect(back?.ts?.getTime()).toBe((p1.next as Row).ts);
    const p2 = queryPage(
      rows,
      { ts: back?.ts?.getTime() as number, id: back?.id as string },
      3,
    );
    // Page 1 [e,c,a] (all at the same settlement time) → page 2 continues
    // from {T-1d,d}
    expect(p2.page.map((r) => r.id)).toEqual(['d', 'b', 'f']);
  });
});
