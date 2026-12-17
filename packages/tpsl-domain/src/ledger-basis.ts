import type { Db } from '@hoko/db';
import { sql } from 'drizzle-orm';

/**
 * Close legs' target-quantity base **shrinks** with the lot ledger (Issue
 * #521). api (records the starting point on attach) and engine (computes the
 * base on trigger, and the denominator for staged reaping) share this one
 * copy; the definition must not be written separately on each side.
 *
 * ## The problem
 * Target quantity = base × ratio − closed so far in group. The base is the
 * frozen `spec.baseQty` (written from the ledger lot remainder on attach) or
 * the source order's filled quantity (attached-with-order legs), and the
 * ledger is **not consulted again** afterwards. So: orders A and B, 0.5
 * each, both protected; the user manually sells 0.3 in the exchange app (the
 * ledger books it FIFO on A's lot, leaving A 0.2); A's stop triggers →
 * target 0.5, closable 0.7 → closes 0.5, over-closing 0.3 of B. No
 * overselling (closable is clamped to the live position), but B's
 * protection gets used up early.
 *
 * ## Why not "min(ledger remainder, base)"
 * The ledger remainder is a FIFO product: quantity closed by **the
 * platform's own protection orders** is also booked on the oldest lot, and
 * that part was already deducted once via "closed so far in group" in the
 * target:
 * - A alone, a 50% TP closes 0.25 → A has 0.25 left; the SL takes the min
 *   as base 0.25, minus 0.25 closed in group → target 0, **the SL closes
 *   nothing and 0.25 is left naked**;
 * - B's TP closes 0.25, booked FIFO on the older A → A's SL closes only
 *   0.25, and A's remaining share is likewise unguarded.
 * Both under-close the stop, worse than the original over-close. So only
 * **manual closes** are deducted — not the quantity closed by any protection
 * leg (each of those is deducted by its own group's "closed so far").
 *
 * ## What counts as a "manual close" (judged by the fill's current
 * ownership, not the redundant close_order_id on the close row: claiming
 * later reassigns fills from elsewhere to a local order, and that column
 * doesn't follow)
 * - Orders the user placed manually on the platform: `origin='user'` with no
 *   protection attribution (conditional_order_id / parent_order_id /
 *   plan_request_id all null);
 * - **Options only**: external fills that can't be matched to a local
 *   order. Options have no exchange-side protection carrier on either
 *   exchange (capability `attachedTpSl.option=false`, see
 *   hasExchangeAttachedLegs in coverage.ts); all platform protection orders
 *   are placed by engine with the local row written first, so a close that
 *   can't be matched to a local order can only be the user closing
 *   elsewhere.
 *   **Perps don't count**: perps have exchange-side plan orders / attached
 *   TP/SL, and the execution orders they trigger are, until claimed,
 *   external fills not matched to a local order — several stops often fire
 *   in succession in the same move, and counting another lot's exchange
 *   stop as a "manual close" would make this platform leg under-close.
 *   So on the perp side, manual closes in the exchange app don't shrink the
 *   base (keeping the original over-close); only manual closes on the
 *   platform do.
 * - Reconcile closes and expiry settlement don't count: the former has an
 *   unknown source (with late fills, even the platform's own stop can first
 *   be booked as a reconcile close); with the latter the whole position is
 *   gone and no base is needed.
 *
 * When unsure, **don't count it**: one too few deducted = back to the
 * original over-close (closable quantity backstops it, no overselling); one
 * too many = the stop under-closes and the position is left naked.
 *
 * ## Why record a starting point (spec.baseManualClosed) instead of a freeze
 * time
 * The frozen value reads the ledger remainder at that time, which already
 * excludes earlier manual closes. Filtering close rows "after" a timestamp
 * gets broken by projection lag: a fill before the freeze whose projection
 * lands after it is counted on neither side. Recording the cumulative
 * quantity at freeze time and deducting only the increment on trigger is
 * independent of when the projection runs. Lots of attached-with-order legs
 * are created after the legs, so their starting point is always 0.
 */

/** How to find the lot(s) holding the base */
export type LedgerBasisKey =
  | { by: 'order'; id: string }
  | { by: 'lot'; id: string };

/**
 * Which ledger lots this close leg's base lives on. `undefined` = no lot to
 * match (standalone trailing orders: quantity set by the user, unrelated to
 * any lot), no shrinking.
 */
export function ledgerBasisOf(row: {
  sourceOrderId: string | null;
  spec: unknown;
}): LedgerBasisKey | undefined {
  const lotId = (row.spec as { baseLotId?: unknown } | null)?.baseLotId;
  if (typeof lotId === 'string' && lotId) return { by: 'lot', id: lotId };
  if (row.sourceOrderId) return { by: 'order', id: row.sourceOrderId };
  return undefined;
}

/**
 * Cumulative manual-close quantity (base) per base key (by order / by lot).
 *
 * The returned Map **contains only keys whose lot exists in the ledger**: a
 * missing key = the ledger has no such order / lot (not opened, projection
 * not caught up, or lot rebuilt), and callers must fall back to no
 * shrinking — reading "unknown" as 0 is harmless for the starting point, but
 * for "now" it makes start > now, which also means no shrinking but with the
 * wrong semantics, so the two are kept explicitly distinct.
 */
export async function manualClosedByBasis(
  db: Db,
  args: {
    exchangeAccountId: string;
    symbol: string;
    marketType: 'option' | 'perp';
    by: 'order' | 'lot';
    ids: string[];
  },
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!args.ids.length) return out;
  const ids = sql.join(
    args.ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const keyCol = args.by === 'lot' ? sql`l.id` : sql`l.order_id`;
  // Do external fills not matched to a local order count as manual closes:
  // only for options (reason in file header)
  const externalCounts = args.marketType === 'option' ? sql`true` : sql`false`;
  const rows = await db.execute(sql`
    select ${keyCol} as basis_id,
           coalesce(sum(c.qty::numeric) filter (
             where c.close_kind = 'fill'
               and f.id is not null
               and ((f.order_id is null and ${externalCounts})
                    or (o.origin = 'user'
                        and o.conditional_order_id is null
                        and o.parent_order_id is null
                        and o.plan_request_id is null))
           ), 0) as manual
      from hoko.position_lots l
      left join hoko.position_lot_closes c on c.lot_id = l.id
      left join hoko.fills f on f.id = c.close_fill_id
      left join hoko.orders o on o.id = f.order_id
     where l.exchange_account_id = ${args.exchangeAccountId}::uuid
       and l.symbol = ${args.symbol}
       and l.market_type = ${args.marketType}
       and ${keyCol} in (${ids})
     group by ${keyCol}`);
  for (const r of [...rows] as Record<string, unknown>[]) {
    out.set(String(r.basis_id), Number(r.manual ?? 0));
  }
  return out;
}

/**
 * Target-quantity base after ledger shrinking (pure; unit tests hit this
 * layer directly).
 *
 * - `manualNow` absent (ledger can't find this order / lot) → original base;
 * - Frozen base (`frozen`) without a starting point → legacy row, original
 *   base;
 * - Otherwise subtract manual closes added since the starting point, floored
 *   at 0.
 *
 * Only ever shrinks, never grows: however stale the ledger reading, the
 * result is no worse than not shrinking.
 */
export function effectiveCloseBase(args: {
  /** Frozen baseQty, or the source order's filled quantity */
  base: number;
  /**
   * Whether base is the frozen value (spec.baseQty); attached-with-order
   * legs use the source order's filled quantity, starting point always 0
   */
  frozen: boolean;
  /** spec.baseManualClosed */
  mark?: number;
  /** Manual-close quantity now (reading from manualClosedByBasis) */
  manualNow?: number;
}): number {
  if (args.manualNow === undefined) return args.base;
  if (args.frozen && args.mark === undefined) return args.base;
  const start = args.frozen ? (args.mark ?? 0) : 0;
  const shrink = Math.max(0, args.manualNow - start);
  return Math.max(0, args.base - shrink);
}
