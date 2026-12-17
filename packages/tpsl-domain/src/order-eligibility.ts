/**
 * The **single check** for "should this opening order be able to carry
 * protection / count toward the locally known position".
 *
 * Why a separate layer: this rule used to be written twice —
 * `ATTACHABLE_STATUSES` in `tpsl-amend.ts` (the Set used by per-order
 * attach/rebind) and the line
 * `inArray(orders.status, [...OPEN_STATUSES, 'filled'])` in bulk attach. Both
 * judged by **status** only, so once Phase 1 introduced IOC/FOK they both
 * missed the same kind of order:
 *
 *   After a **partial fill**, an IOC/FOK order ends as `canceled`, yet it
 *   has opened a position.
 *
 * Observed (OKX demo trading): an IOC for 120 contracts filled 99 → status
 * `canceled`, `filledQuantity=0.99`. Both entry points broke together, and
 * the second one **takes the whole contract down with it**:
 *   - Per-order attach → 422 `order_not_open_or_filled` (this position can
 *     never get protection);
 *   - Bulk attach → the order's 0.99 doesn't enter `localKnown`, leaving a
 *     0.98 gap against the exchange position snapshot → the consistency gate
 *     returns `position_lots_ambiguous`, blocking attach for **other** orders
 *     on the same contract too;
 *   - Protection rate flags that 0.98 as `foreignPosition` ("非本平台建立的
 *     仓位", a position not opened on this platform) — yet it was opened by
 *     this platform's own order.
 *
 * The correct split is **two questions, each with its own check**, neither
 * by status alone:
 *
 * 1. `contributesToPosition` — "can local opening orders explain the current
 *    position". Asks only about filled quantity: if it filled, it's in the
 *    position, terminal or not. This is the basis of the consistency gate's
 *    `localKnown`.
 * 2. `isProtectable` — "can this order carry protection". Either filled
 *    (quantity fixed) **or** still able to fill (pending/open/
 *    partiallyFilled) qualifies. Zero-fill `canceled`/`rejected`/`expired`
 *    have nothing to protect and are still rejected.
 *
 * Engine needs no matching change: `checkActivation` (monitor.ts) activates
 * when `filled > 0` first, and only voids legs as `source_unfilled` when
 * `!(filled > 0)` — legs of a terminal source order with fills already
 * activate normally. Confirmed on demo trading.
 */

import { schema } from '@hoko/db';
import { gt, inArray, or, type SQL, sql } from 'drizzle-orm';

const { orders } = schema;

/**
 * Statuses that may still fill (filled quantity can be 0 now and change
 * later)
 */
export const LIVE_ORDER_STATUSES = [
  'pending',
  'open',
  'partiallyFilled',
] as const;

export interface OrderEligibilityInput {
  status: string;
  /** Filled quantity (base, same source as orders.filled_quantity) */
  filledBaseQty: number | string;
}

/**
 * Whether the order contributed quantity to the current position. **Filled
 * quantity only, not status** — the consistency gate asks "can local orders
 * explain the position", and a terminal order's fills sit in the position
 * just the same.
 */
export function contributesToPosition(o: OrderEligibilityInput): boolean {
  return Number(o.filledBaseQty) > 0;
}

/**
 * Whether the order can have protection attached / swapped: already filled
 * (quantity fixed), or may still fill.
 *
 * Note a "filled terminal order" is **safer**, not riskier, than `open` — its
 * quantity won't grow, so the legs' ratioPct anchor is fixed; an `open` order
 * instead has to rescale on later fills.
 */
export function isProtectable(o: OrderEligibilityInput): boolean {
  if (contributesToPosition(o)) return true;
  return (LIVE_ORDER_STATUSES as readonly string[]).includes(o.status);
}

/**
 * **SQL twin** of `contributesToPosition`: filled quantity only, not status.
 *
 * Why not just use `protectableOrderSql` (Issue #556): when claiming
 * exchange-placed child orders, finding "which opening order this protection
 * leg guards" asks **whether it ever opened a position**, not "can it still
 * carry protection" — the latter also admits zero-fill pending / open
 * orders, and the claim side has no second gate on the parent's filled
 * quantity, so one resting unfilled same-side order would collide with the
 * real parent as two candidates and be refused by design. That spot
 * previously used a `status ∈ {filled, partiallyFilled}` allowlist, missing
 * `canceled` / `expired` orders whose remainder was canceled / expired
 * after a partial fill — demo trading on both exchanges showed such orders'
 * attached stop-loss survives the remainder's cancellation with quantity
 * equal to the filled quantity, and the child orders it triggers couldn't be
 * claimed back to the parent.
 */
export function contributesToPositionSql(): SQL {
  return gt(sql`${orders.filledQuantity}::numeric`, 0);
}

/**
 * **SQL twin** of `isProtectable`: the DB pre-filters with it, then the pure
 * function is the final guard.
 *
 * Why consolidate into one function (Issue #545): this predicate was
 * previously written as `inArray(orders.status, [...])` in four places, and
 * the ack_unknown protection-rebuild candidate scan used
 * `['open','partiallyFilled','filled']` — missing `canceled` / `expired`
 * orders with fills (an IOC whose remainder was canceled after a partial
 * fill lands in these), so a position existed yet was neither re-protected
 * nor flagged as missing. The status list derives only from
 * `LIVE_ORDER_STATUSES` and is **row-for-row equivalent** to the pure
 * function (no extra `'filled'`: filled with fills is covered by the second
 * clause, and the pure function already rejects zero-fill filled);
 * `tests/order-eligibility-sql.test.ts` cross-checks the two on a real DB
 * for every status × filled quantity.
 */
export function protectableOrderSql(): SQL {
  return or(
    inArray(orders.status, [...LIVE_ORDER_STATUSES]),
    gt(sql`${orders.filledQuantity}::numeric`, 0),
  ) as SQL;
}
