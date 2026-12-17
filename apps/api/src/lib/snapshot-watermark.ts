/**
 * Mirror-patch **watermark** (per account, in-process): when a part of the
 * local mirror was last patched directly by a write operation.
 *
 * ## Why it's needed
 * After a position TP/SL amend / plan order amend succeeds, the flow patches
 * the new values straight into the local mirror (`patchPositionTpslMirror` /
 * `patchPlanSnapshot`) so the list shows them immediately. But at that moment
 * a reconciliation round is usually in flight (the read endpoint's stale
 * reconcile every 20s, the timer every 60s, the round pushed when position
 * quantity changes, and one round takes several seconds). Its readings
 * **predate** this amend, yet at the end it writes back the whole
 * `perp_positions.tpsl` slice and the whole `perp_plan_orders` table from
 * the old readings — the patched values get overwritten, and only recover
 * when a later force round (#369: force doesn't piggyback) writes again. The
 * user's glance right after amending lands exactly in that window and sees
 * "ack succeeded, list still shows the old value". #369 logged this as a
 * leftover at the time: "a real fix needs a mirror guard that skips
 * overwriting when the patch is newer than this round's readings" — this is
 * that guard.
 *
 * ## Check
 * Before writing a mirror part, a reconciliation round asks
 * `patchedSince(part, accountId, readAt)`: if this round's readings predate
 * the watermark, that part is **not written** (other parts are), leaving it
 * to a round whose readings are later than the watermark. The criterion is
 * the read time, same idea as the guard in `commitPositionSnapshot`; the
 * difference is that one compares two reconciliation rounds, this one
 * compares reconciliation against a write-operation patch.
 *
 * In-process only: writes and reconciliation both run in the api process; a
 * cross-process (second api instance) tick can still overwrite, a one-round
 * window that self-heals next round; a real fix would persist the watermark
 * as a column with a migration. Watermarks only increase and never expire:
 * one number per account, which doesn't grow.
 */

/**
 * The four parts are tracked separately (#509):
 * - `tpsl`      `perp_positions.tpsl` (amend leg / cancel leg)
 * - `plan`      `perp_plan_orders` (place / cancel / amend plan orders,
 *               including reaping inside sync)
 * - `orders`    the fields of `orders` rows written back from the open-order
 *               list (amending price/qty of in-flight orders)
 * - `positions` the whole `perp_positions` table (close / reverse / adjust
 *               margin)
 */
export type MirrorPart = 'tpsl' | 'plan' | 'orders' | 'positions';
const PARTS: readonly MirrorPart[] = ['tpsl', 'plan', 'orders', 'positions'];

const watermark = new Map<string, number>();

function keyOf(part: MirrorPart, accountId: string): string {
  return `${part}:${accountId}`;
}

/**
 * The write has taken effect on the exchange and the mirror is about to be
 * patched: raise the watermark to now
 */
export function markMirrorPatched(part: MirrorPart, accountId: string): void {
  const key = keyOf(part, accountId);
  watermark.set(key, Math.max(watermark.get(key) ?? 0, Date.now()));
}

/**
 * Whether a reconciliation round with readings at `readAt` may overwrite this
 * mirror part. The same millisecond is allowed: when patch and readings share
 * an instant, the readings can't predate the patch taking effect (the read
 * request must be sent before data comes back, while the patch follows the
 * exchange ack) — to be conservative only strictly earlier ones are blocked.
 */
export function patchedSince(
  part: MirrorPart,
  accountId: string,
  readAt: number,
): boolean {
  return (watermark.get(keyOf(part, accountId)) ?? 0) > readAt;
}

/** Tests only: clear an account's watermarks */
export function resetMirrorWatermark(accountId: string): void {
  for (const part of PARTS) {
    watermark.delete(keyOf(part, accountId));
  }
}
