import { describe, expect, test } from 'bun:test';
import type { Position, PositionTpsl } from '@hoko/schemas';
// Cursor parts were split from perp-activity into keyset (six modules use it
// now; see the comment there); matchPositionTpsl remains in the perp pipeline
import { decodeCursor, encodeCursor, pageSize } from './keyset';
import { externalFillReduceOnly, matchPositionTpsl } from './perp-activity';

describe('cursor encoding/decoding', () => {
  test('round trip restores timestamp and id', () => {
    const ts = new Date(1_700_000_000_000);
    const id = '3f2a1c9e-0000-4000-8000-000000000001';
    const back = decodeCursor(encodeCursor(ts, id));
    expect(back?.ts?.getTime()).toBe(ts.getTime());
    expect(back?.id).toBe(id);
  });

  test('empty timestamp (NULLS LAST segment) stays null through a round trip', () => {
    const id = '3f2a1c9e-0000-4000-8000-000000000002';
    const back = decodeCursor(encodeCursor(null, id));
    expect(back?.ts).toBeNull();
    expect(back?.id).toBe(id);
  });

  /**
   * Forged / outdated cursors are all treated as "no cursor" (back to the
   * first page), never thrown. A cursor is an opaque string to the client,
   * which can't tell whether the one it holds is still valid; making it 500
   * means the whole panel dies halfway through paging.
   */
  test.each([
    ['非 base64', '!!!not-base64!!!'],
    ['缺分隔符', Buffer.from('nosep').toString('base64url')],
    ['缺 id', Buffer.from('123:').toString('base64url')],
    ['时间戳非数字', Buffer.from('abc:some-id').toString('base64url')],
    ['空串', ''],
  ])('malformed cursor (%s) is treated as no cursor', (_label, raw) => {
    expect(decodeCursor(raw)).toBeUndefined();
  });

  test('no cursor passed means no cursor', () => {
    expect(decodeCursor(undefined)).toBeUndefined();
  });
});

describe('page size clamping', () => {
  test('missing and invalid values fall back to the default', () => {
    expect(pageSize(undefined)).toBe(50);
    expect(pageSize(Number.NaN)).toBe(50);
    expect(pageSize(0)).toBe(50);
  });

  test('clamps to the lower and upper bounds', () => {
    expect(pageSize(1)).toBe(1);
    expect(pageSize(-10)).toBe(1);
    expect(pageSize(200)).toBe(200);
    expect(pageSize(10_000)).toBe(200);
  });

  test('fractions round down', () => {
    expect(pageSize(10.9)).toBe(10);
  });
});

/**
 * **Invariant** tests for keyset pagination.
 *
 * An in-memory implementation replicates the server SQL's ordering and cursor
 * predicate, verifying whether the predicate itself has the right shape —
 * the easiest place to get wrong, and when wrong it only shows up as
 * "occasionally one row missing", which reading the code won't reveal.
 *
 * The two replicated pieces:
 *   ORDER BY ts DESC NULLS LAST, id DESC
 *   -- cursor in the non-null segment:
 *   WHERE  ts < c OR ts IS NULL OR (ts = c AND id < cid)
 *   -- cursor has entered the NULL segment:
 *          ts IS NULL AND id < cid
 */
interface Row {
  ts: number | null;
  id: string;
}

function orderRows(rows: Row[]): Row[] {
  return [...rows].sort((a, b) => {
    if (a.ts === null && b.ts !== null) return 1; // NULLS LAST
    if (b.ts === null && a.ts !== null) return -1;
    if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return b.ts - a.ts;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0; // id DESC
  });
}

function queryPage(
  rows: Row[],
  cursor: Row | undefined,
  limit: number,
): { page: Row[]; next?: Row } {
  const ordered = orderRows(rows).filter((r) => {
    if (!cursor) return true;
    if (cursor.ts === null) return r.ts === null && r.id < cursor.id;
    if (r.ts === null) return true;
    return r.ts < cursor.ts || (r.ts === cursor.ts && r.id < cursor.id);
  });
  const page = ordered.slice(0, limit);
  const last = page.at(-1);
  return {
    page,
    ...(ordered.length > limit && last ? { next: last } : {}),
  };
}

function pageThrough(rows: Row[], limit: number): Row[] {
  const seen: Row[] = [];
  let cursor: Row | undefined;
  // Cap against infinite loops: even with a real bug we want a verdict, not a
  // hung test
  for (let guard = 0; guard < 1000; guard++) {
    const { page, next } = queryPage(rows, cursor, limit);
    seen.push(...page);
    if (!next) break;
    cursor = next;
  }
  return seen;
}

function makeRows(n: number, sameTsGroups = 1): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    // sameTsGroups consecutive rows share one timestamp, forcing the "many
    // rows in the same millisecond" scenario
    ts: 1_700_000_000_000 + Math.floor(i / sameTsGroups) * 1000,
    id: `id-${String(i).padStart(4, '0')}`,
  }));
}

describe('keyset pagination invariants', () => {
  test('paging through all pages covers the whole set exactly, no repeats or gaps', () => {
    const rows = makeRows(137);
    const seen = pageThrough(rows, 20);
    expect(seen.map((r) => r.id)).toEqual(orderRows(rows).map((r) => r.id));
  });

  /**
   * Why the sort key must include id: rows stored in the same millisecond
   * (batch-issued child orders do this) have unstable relative positions
   * under a single time column. This case squeezes 8 rows into one
   * timestamp — with a time-only cursor, the second page would restart from
   * the beginning of the group and repeat it entirely.
   */
  test('multiple rows with the same timestamp are neither repeated nor skipped', () => {
    const rows = makeRows(80, 8);
    const seen = pageThrough(rows, 10);
    expect(new Set(seen.map((r) => r.id)).size).toBe(rows.length);
    expect(seen.map((r) => r.id)).toEqual(orderRows(rows).map((r) => r.id));
  });

  test('rows with NULL timestamps sort last and are still reachable (plan orders may have no creation time)', () => {
    const rows: Row[] = [
      ...makeRows(15),
      { ts: null, id: 'id-null-1' },
      { ts: null, id: 'id-null-2' },
      { ts: null, id: 'id-null-3' },
    ];
    const seen = pageThrough(rows, 4);
    expect(seen.map((r) => r.id)).toEqual(orderRows(rows).map((r) => r.id));
    expect(seen.slice(-3).map((r) => r.id)).toEqual([
      'id-null-3',
      'id-null-2',
      'id-null-1',
    ]);
  });

  /**
   * This is **the whole reason for cursors instead of OFFSET**: the panel
   * polls every 10s, and new rows keep being inserted at the head of the
   * result set while paging. A cursor means "continue after this row", which
   * head insertions can't affect; OFFSET 20 points to a different row on the
   * next request, and the user sees duplicate entries.
   */
  test('new rows inserted at the head mid-pagination: already paged parts do not repeat', () => {
    const rows = makeRows(50);
    const limit = 10;

    const firstPage = queryPage(rows, undefined, limit);
    expect(firstPage.next).toBeDefined();

    // Simulate 5 new fills during polling, all with timestamps newer than
    // existing rows (inserted at the head)
    const withNew = [
      ...rows,
      ...Array.from({ length: 5 }, (_, i) => ({
        ts: 1_800_000_000_000 + i,
        id: `id-new-${i}`,
      })),
    ];

    const secondPage = queryPage(withNew, firstPage.next, limit);
    const firstIds = new Set(firstPage.page.map((r) => r.id));
    for (const r of secondPage.page) {
      expect(firstIds.has(r.id)).toBe(false);
    }
    // Newly inserted rows are at the head, so naturally not seen after the
    // cursor — not lost; they show up on the next pull from the top
    expect(secondPage.page.some((r) => r.id.startsWith('id-new'))).toBe(false);
  });

  test('empty set and short page both end cleanly (no next page that turns out empty)', () => {
    expect(queryPage([], undefined, 20).next).toBeUndefined();
    const few = makeRows(3);
    const p = queryPage(few, undefined, 20);
    expect(p.page).toHaveLength(3);
    expect(p.next).toBeUndefined();
  });

  test('an exact multiple of the page size leaves no empty next page', () => {
    const rows = makeRows(20);
    const p = queryPage(rows, undefined, 20);
    expect(p.page).toHaveLength(20);
    expect(p.next).toBeUndefined();
  });
});

/**
 * **Cursor precision contract** (regression anchor for perp audit M-1).
 *
 * The cursor's timestamp comes from `Date.getTime()`, milliseconds only;
 * while the keyset predicate's tie-break branch (`ts = c AND id < cid`)
 * requires the DB column value to **equal** the cursor exactly. If the
 * column carries microseconds (typical source: `DEFAULT now()`, PG's native
 * microsecond precision), the equality branch never hits — rows in the same
 * millisecond with smaller microseconds are excluded by `ts < c` yet can't
 * enter `ts = c`, **silently dropping rows** across page boundaries.
 * Every other case in this file builds timestamps from whole milliseconds and
 * structurally can't detect this defect, so the contract is pinned here:
 * every time column used as a keyset sort key must satisfy one of —
 *   - written from exchange millisecond timestamps: fills.ts,
 *     perp_plan_orders.exchange_created_at;
 *   - the column itself declared timestamptz(3): orders.created_at (default
 *     now() is microseconds; a migration clamps the column to millisecond
 *     precision).
 * Adding a sort key written by now()/defaultNow() on a column not at (3)
 * precision reintroduces this bug — change the column precision first, then
 * add pagination.
 */
describe('cursor precision contract (milliseconds)', () => {
  test('the cursor carries whole milliseconds only: JS Date has no sub-millisecond, so the DB column must match', () => {
    // JS-side fact: Date has only milliseconds. Cursor encoding/decoding
    // neither loses nor can recover finer precision.
    const ts = new Date(1_700_000_000_123);
    expect(ts.getTime() % 1).toBe(0);
    const back = decodeCursor(encodeCursor(ts, 'id-1'));
    expect(back?.ts?.getTime()).toBe(1_700_000_000_123);
  });

  test('tie-break breaks when column values carry microseconds (which is why the column must be millisecond precision)', () => {
    // Simulate microsecond-precision DB column values as "ms + fraction",
    // replicating keysetAfter's predicate: once page-boundary row A (.5µs) is
    // truncated to whole ms into the cursor, B (.3µs) in the same millisecond
    // satisfies neither ts < c nor ts = c — skipped by the whole page.
    // Page-tail row (true DB value)
    const a = { ts: 1_700_000_000_123.5, id: 'id-b' };
    // Same millisecond, ordered after A
    const b = { ts: 1_700_000_000_123.3, id: 'id-a' };
    const cursorTs = Math.trunc(a.ts); // cursor value after Date truncation
    // keysetAfter predicate
    const matched = b.ts < cursorTs || (b.ts === cursorTs && b.id < a.id);
    expect(matched).toBe(false); // ← dropped row: the predicate can't reach B
    // With the column clamped to ms the same scenario is correct again
    // (tie-break via id takes effect)
    const bMs = { ts: Math.trunc(b.ts), id: b.id };
    expect(bMs.ts === cursorTs && bMs.id < a.id).toBe(true);
  });
});

/**
 * "Couldn't read" and "there are none" must be two different verdicts — this
 * invariant lives only in doSync's `if (planRows)` and buildPlanRows' return
 * type, so it's pinned statically: once someone changes the read-failure
 * branch to return an empty array, snapshot rebuild wipes all of the
 * previous round's rows, and the user's conditional orders tab goes from "5
 * orders" to "none at all", while all of them sit perfectly fine on the
 * exchange.
 */
describe('plan order snapshot: unreadable ≠ none at all', () => {
  test('returns undefined when reading the claim ledger fails, with an undefined guard before writing the snapshot', async () => {
    const src = await Bun.file(
      new URL('./perp-activity.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('async function buildPlanRows'),
      src.indexOf('// ---------- 游标分页 ----------'),
    );
    // Ledger read failure = leave the snapshot alone this round (same basis
    // as planOrders.ok=false)
    expect(fn).toContain('resolvePlanLedger');
    expect(fn).toMatch(/catch[\s\S]{0,200}return undefined;/);
    // Snapshot rebuild (delete + insert) must be locked inside the planRows
    // non-empty check; since #507 it must also be gated on "this round's read
    // isn't older than the amend patch" (planDeferred; see snapshot-watermark)
    expect(src).toContain('if (planRows && !planDeferred) {');
    expect(src).not.toContain('if (planRows) {');
    // #509: after amending a resting order, rounds whose reads predate the
    // amend don't write fields back from the resting order list
    const rec = src.slice(
      src.indexOf('async function reconcileOrders'),
      src.indexOf('async function syncFills'),
    );
    expect(rec).toContain("patchedSince('orders', account.id, readAt)");
    expect(rec).toMatch(/if \(match\) \{\s*if \(staleForFields\) continue;/);
  });
});

/**
 * "No account bound at all" and "bound, but only to unsyncable exchanges"
 * are two verdicts (audit R11-9). The former is the entry for auto-provisioning
 * dev custodial accounts in non-production, the latter isn't — a user who
 * only bound Deribit would walk into the okx branch, non-production would
 * conjure up an OKX custodial account out of nowhere, and production would
 * return a no_exchange_account unrelated to what they actually bound. The
 * check lives only in this one line, so it's pinned statically.
 */
describe('full sync: no syncable account ≠ no account bound at all', () => {
  test('the okx fallback lock sits inside accounts.length === 0', async () => {
    const src = await Bun.file(
      new URL('./perp-activity.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('export async function syncAllPerpActivity'),
      src.indexOf('// ---------- 定时兜底 ----------'),
    );
    expect(fn).toMatch(
      /if \(accounts\.length === 0\) \{[\s\S]{0,120}syncPerpActivity\(userId, 'okx'/,
    );
    // Bound but nothing syncable: return the error honestly, don't hit an
    // exchange unrelated to them
    expect(fn).toContain("error: 'exchange_not_supported'");
    // Lock the same-source check in syncIfStale as well (both must use the
    // same basis)
    const stale = src.slice(
      src.indexOf('function syncIfStale'),
      src.indexOf('export async function syncAllPerpActivity'),
    );
    expect(stale).toContain('if (accounts.length === 0) {');
  });
});

describe('matchPositionTpsl (protection leg pairing: [] and null are different things)', () => {
  const pos = (
    symbol: string,
    side: 'long' | 'short',
    marginMode: 'cross' | 'isolated' = 'cross',
  ): Position =>
    ({
      ref: { exchange: 'okx', marketType: 'perp', symbol },
      side,
      quantity: '1',
      entryPrice: '100',
      markPrice: '100',
      unrealizedPnl: '0',
      marginMode,
      ts: 0,
    }) as Position;

  const group = (
    symbol: string,
    positionSide: 'long' | 'short' | undefined,
  ): PositionTpsl => ({
    symbol,
    ...(positionSide ? { positionSide } : {}),
    legs: [
      {
        leg: 'stopLoss',
        orderId: 'a1',
        triggerPrice: '90',
        source: 'mark',
        execution: 'market',
      },
    ],
  });

  test('read succeeded but no leg matched this position → [] ("genuinely unprotected", the whole point of this change)', () => {
    const out = matchPositionTpsl([pos('BTC-USDT-PERP', 'long')], []);
    expect(out.get('BTC-USDT-PERP|long')).toEqual([]);
  });

  test('hedge mode: pairs exactly by positionSide, never attaching to the opposite-side position', () => {
    const out = matchPositionTpsl(
      [pos('BTC-USDT-PERP', 'long'), pos('BTC-USDT-PERP', 'short')],
      [group('BTC-USDT-PERP', 'short')],
    );
    expect(out.get('BTC-USDT-PERP|short')).toHaveLength(1);
    expect(out.get('BTC-USDT-PERP|long')).toEqual([]);
  });

  test('net mode (exchange returns no posSide): claims only when the contract has a single position', () => {
    const out = matchPositionTpsl(
      [pos('BTC-USDT-PERP', 'long')],
      [group('BTC-USDT-PERP', undefined)],
    );
    expect(out.get('BTC-USDT-PERP|long')).toHaveLength(1);
  });

  test('no direction + multiple positions on the contract → all null (unknown), never guessing one', () => {
    const out = matchPositionTpsl(
      [pos('BTC-USDT-PERP', 'long'), pos('BTC-USDT-PERP', 'short')],
      [group('BTC-USDT-PERP', undefined)],
    );
    expect(out.get('BTC-USDT-PERP|long')).toBeNull();
    expect(out.get('BTC-USDT-PERP|short')).toBeNull();
  });

  /**
   * Cross and isolated can coexist on the same contract and side (see the
   * marginMode dimension in perp_positions' unique index), while exchange
   * protection legs carry no margin mode — mismatching means drawing the
   * isolated one's stop-loss onto the cross position.
   */
  test('multiple rows with the same symbol and direction (cross + isolated coexisting) → null, the leg is not drawn on either', () => {
    const out = matchPositionTpsl(
      [
        pos('BTC-USDT-PERP', 'long', 'cross'),
        pos('BTC-USDT-PERP', 'long', 'isolated'),
      ],
      [group('BTC-USDT-PERP', 'long')],
    );
    expect(out.get('BTC-USDT-PERP|long')).toBeNull();
  });

  test('leg exists but the position is closed → no position row is fabricated', () => {
    const out = matchPositionTpsl([], [group('ETH-USDT-PERP', 'long')]);
    expect(out.size).toBe(0);
  });
});

/**
 * A force sync **must not piggyback on the in-flight round** (Issue #369).
 *
 * The failure is silent: the force sync the frontend fires right after a
 * successful amend/cancel/close collides with a round already running (the
 * read endpoints auto-reconcile staleness every 20s, the scheduled fallback
 * runs every 60s, and doSync itself takes several seconds, so overlap
 * windows are common). Piggybacking gets readings sent **before the write
 * landed**, and the snapshot is rebuilt wholesale (`perp_plan_orders`
 * delete + insert, `perp_positions.tpsl` overwritten wholesale), so the new
 * value just patched into the mirror is written back over with the old one
 * — the UI "turns new, then jumps back to old", and the logs show nothing.
 *
 * The fast path (syncPerpPositions, #353 review item 1) set this rule long
 * ago; the full sync missed it at the time. Both must use the same basis, so
 * they're pinned together.
 */
describe('force sync does not piggyback on the in-flight round (#369)', () => {
  // One case per path: whichever fails, the title says which function
  test.each([
    ['syncPerpActivity', 'async function doSync'],
    ['syncPerpPositions', 'function startPositionsFastLane'],
  ])(
    'force is checked first in the in-flight branch of %s',
    async (name, until) => {
      const src = await Bun.file(
        new URL('./perp-activity.ts', import.meta.url),
      ).text();
      const fn = src.slice(
        src.indexOf(`export async function ${name}`),
        src.indexOf(until),
      );
      // The slice isn't empty (goes red if the function is renamed)
      expect(fn.length).toBeGreaterThan(200);
      // Only non-force reuses the in-flight round; force must go to "wait for
      // it to settle, then fire its own"
      expect(fn).toMatch(
        /if \(running\) \{[\s\S]{0,400}if \(!opts\?\.force\) return running;/,
      );
      // Lands on queueAfter: wait for the in-flight round to settle, then fire
      // its own, with colliding calls sharing one successor round (check in
      // sync-queue.test.ts)
      expect(fn).toMatch(/return queueAfter\(/);
      // Unconditional reuse is this bug itself and must never reappear in any
      // form
      expect(fn).not.toMatch(/if \(running\) return running;/);
    },
  );

  test('the in-flight registration clears only its own entry (a shot started after waiting on the in-flight one would collide with the new round)', async () => {
    const src = await Bun.file(
      new URL('./perp-activity.ts', import.meta.url),
    ).text();
    const fn = src.slice(
      src.indexOf('export async function syncPerpActivity'),
      src.indexOf('async function doSync'),
    );
    expect(fn).toContain(
      'if (inflight.get(account.id) === task) inflight.delete(account.id);',
    );
    expect(fn).not.toMatch(
      /\.finally\(\(\) => \{\s*inflight\.delete\(account\.id\);\s*\}\)/,
    );
  });
});

/**
 * Fills without a local order row carry no reduce-only flag of their own.
 * Under hedge mode that leaves the lot ledger unable to orient the close
 * (projectFills marks it `pnl_basis=unknown`), although the exchange's own
 * open/close statement (`Fill.effect`) was on the row all along — production
 * 2026-10-31, Bitget BTC-USDT-PERP: an unclaimed stop-loss child order's fill
 * was booked "无法归因" (unattributable) with `tradeSide=close` in hand.
 */
describe('externalFillReduceOnly: hedge mode takes the exchange’s open/close', () => {
  test('hedge mode: close → reduce-only, open → not', () => {
    expect(externalFillReduceOnly('hedge', 'close')).toBe(true);
    expect(externalFillReduceOnly('hedge', 'open')).toBe(false);
  });

  test('hedge mode without an effect stays unknown (never guess false)', () => {
    expect(externalFillReduceOnly('hedge', undefined)).toBeNull();
  });

  test('one-way mode leaves it to the ledger’s netting rule', () => {
    expect(externalFillReduceOnly('one_way', 'close')).toBeNull();
    expect(externalFillReduceOnly('one_way', 'open')).toBeNull();
  });

  test('position mode never read → unknown; "hedge" must come from the exchange', () => {
    expect(externalFillReduceOnly(null, 'close')).toBeNull();
    expect(externalFillReduceOnly(undefined, 'close')).toBeNull();
  });
});
