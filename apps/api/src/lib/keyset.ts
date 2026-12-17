import { and, eq, gte, isNull, lt, or, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * Shared parts for cursor (keyset) pagination: encode/decode, page size
 * clamping, and the "after cursor" predicate under
 * `(ts DESC NULLS LAST, id DESC)` ordering.
 *
 * Its own module rather than staying on `perp-activity`: its users already
 * include order/fill history, close review, option exercise/settlement, in-app
 * notifications and the cross-product activity feed — every additional
 * module importing pagination tools from `perp-activity` adds another
 * misconception that "the perp pipeline owns these things", and another
 * reason the whole perp sync chain gets dragged into the dependency graph.
 */

// ---------- Cursor pagination ----------

/**
 * Cursor encode/decode. The content is the base64url encoding of the sort key
 * `(timestamp, primary key id)` — **opaque to the client**, which only echoes
 * back the previous page's nextCursor.
 *
 * Why the sort key must include id: two rows stored in the same millisecond
 * (batch-placed child orders do this) have unstable relative order under a
 * single-column time ordering, so paging skips or repeats rows. id is the
 * primary key; adding it yields a total order.
 *
 * **Precision contract**: the cursor's timestamp is `Date.getTime()`,
 * milliseconds only; the `ts = c` equality branch of the keyset predicate
 * requires the DB column value to be an exact millisecond too, otherwise the
 * tie-break never hits and rows with smaller microseconds within the same
 * millisecond are skipped. So every time column used as a sort key must
 * satisfy one of:
 * - written from an exchange millisecond timestamp (fills.ts,
 *   perp_plan_orders.exchange_created_at);
 * - the column itself declared millisecond-precision timestamptz(3)
 *   (orders.created_at — guaranteed by migration; its default now() is
 *   natively microseconds).
 * Adding a sort key written via now()/defaultNow() on a column not of (3)
 * precision reintroduces this bug.
 */
export function encodeCursor(ts: Date | null, id: string): string {
  return Buffer.from(`${ts ? ts.getTime() : ''}:${id}`).toString('base64url');
}

export function decodeCursor(
  raw: string | undefined,
): { ts: Date | null; id: string } | undefined {
  if (!raw) return undefined;
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep < 0) return undefined;
    const tsPart = decoded.slice(0, sep);
    const id = decoded.slice(sep + 1);
    if (!id) return undefined;
    if (tsPart === '') return { ts: null, id };
    const ms = Number(tsPart);
    if (!Number.isFinite(ms)) return undefined;
    return { ts: new Date(ms), id };
  } catch {
    // A forged/stale-format cursor is treated as "no cursor", returning the
    // first page instead of 500: it's an opaque string, and the client can't
    // tell whether it's still valid
    return undefined;
  }
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export function pageSize(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
}

/**
 * keyset condition: rows after the cursor under
 * `(ts DESC NULLS LAST, id DESC)` ordering.
 *
 * Expanded to `ts < c OR ts IS NULL OR (ts = c AND id < cid)` rather than the
 * row comparison `(ts,id) < (c,cid)`: in PG the latter evaluates to NULL as a
 * whole on NULL (i.e. the row is filtered out), exactly the opposite of
 * `NULLS LAST` ordering semantics — mixing them means rows in the NULL
 * segment can never be paged to.
 *
 * Built with drizzle's `lt/eq/isNull` and **not** a bare `sql` template.
 * Bound params in a bare template don't get the column's type mapping: a
 * Date is passed to the driver as is, a uuid column meets a text param, and
 * both blow up at runtime (reporting "Failed query", hiding PG's real
 * reason). With operators the column decides its own encoding; no
 * hand-written casts.
 */
export function keysetAfter(
  tsCol: AnyPgColumn,
  idCol: AnyPgColumn,
  cursor: { ts: Date | null; id: string },
): SQL {
  if (cursor.ts === null) {
    // Cursor already in the NULL segment (NULLS LAST): only NULL-segment rows
    // can follow
    return and(isNull(tsCol), lt(idCol, cursor.id)) as SQL;
  }
  return or(
    lt(tsCol, cursor.ts),
    isNull(tsCol),
    and(eq(tsCol, cursor.ts), lt(idCol, cursor.id)),
  ) as SQL;
}

/**
 * Date range of the history lists (`historyRangeQuery` in @hoko/schemas):
 * half-open `[fromTs, toTs)` on the list's own sort column. Returns the
 * predicates to spread into `and(...)` — none when neither side is given.
 *
 * Range ∧ cursor is still one contiguous slice: the cursor only moves along
 * the same column, so paging inside a range never skips or repeats rows.
 */
export interface TimeRange {
  /** Inclusive, ms */
  fromTs?: number | undefined;
  /** Exclusive, ms */
  toTs?: number | undefined;
}

export function timeRange(tsCol: AnyPgColumn, range: TimeRange): SQL[] {
  return [
    ...(range.fromTs !== undefined ? [gte(tsCol, new Date(range.fromTs))] : []),
    ...(range.toTs !== undefined ? [lt(tsCol, new Date(range.toTs))] : []),
  ];
}

/** The same range on an in-memory ms value (lists filtered in JS) */
export function inTimeRange(ms: number, range: TimeRange): boolean {
  return (
    (range.fromTs === undefined || ms >= range.fromTs) &&
    (range.toTs === undefined || ms < range.toTs)
  );
}

export interface ListOpts {
  limit?: number;
  cursor?: string;
}
