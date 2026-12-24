/**
 * Plan orders the exchange no longer lists, hidden from the plan list
 * (`/positions/trigger-orders`'s `exchangeSide`) before the sync round that
 * found them gone has rebuilt `perp_plan_orders` (2026-12-19).
 *
 * A full perp round reads the exchange's open plan orders first, but rebuilds
 * the mirror only at its very end — after order reconciliation, child-order
 * claiming, the fill pull and funding, a few seconds on OKX / Bitget. When a
 * plan triggers, the position fast lane has the new position on screen in
 * well under a second, so for those seconds the chart drew the plan line
 * (`计划 卖 22.49 SOXL 45.26 → 市价`) and its attached legs beside the entry
 * line it had just become. Positions were moved to the front of the round for
 * the same reason; the plan mirror can't simply follow:
 *
 * **The mirror rows can't be deleted early.** "Last round's mirror minus this
 * round's open set" (`spentPlanOrderIdsFor`) is what claiming's third key
 * narrows to (claim-orders' `spentPlanOrderIds`: a Bitget plan reads back no
 * clientOid, and without that narrowing its child order is often never
 * claimed — position open, platform legs pending forever). Delete early, and
 * a round that then fails before claiming leaves the next round nothing to
 * compute it from.
 *
 * So this is an in-process overlay on the read side only: the ids are the
 * very rows that round's rebuild deletes (same reading, same `plan`
 * watermark guard), hidden a little sooner. Nothing persistent changes; a
 * restart or a second api instance just falls back to waiting for the
 * rebuild (the single-instance assumption, as snapshot-watermark).
 *
 * Entries expire after `SPENT_PLAN_HIDE_MS`: by then the rebuild has removed
 * the rows; when it was held back (a patch newer than the reading) the next
 * round's is, and a plan id is never reused.
 */

/** Long enough to cover a held-back rebuild until the next timer round (60s) */
export const SPENT_PLAN_HIDE_MS = 60_000;

/** account id → plan order id → expiry */
const hidden = new Map<string, Map<string, number>>();

function prune(
  accountId: string,
  now: number,
): Map<string, number> | undefined {
  const ids = hidden.get(accountId);
  if (!ids) return undefined;
  for (const [id, until] of ids) if (until <= now) ids.delete(id);
  if (ids.size === 0) {
    hidden.delete(accountId);
    return undefined;
  }
  return ids;
}

/** A round found these plans gone from the exchange's open list */
export function hideSpentPlans(
  accountId: string,
  planOrderIds: Iterable<string>,
  now = Date.now(),
): void {
  const ids = prune(accountId, now) ?? new Map<string, number>();
  for (const id of planOrderIds) ids.set(id, now + SPENT_PLAN_HIDE_MS);
  if (ids.size > 0) hidden.set(accountId, ids);
}

export function spentPlanHidden(
  accountId: string,
  planOrderId: string,
  now = Date.now(),
): boolean {
  return prune(accountId, now)?.has(planOrderId) ?? false;
}

/** Tests only */
export function resetSpentPlanOverlay(): void {
  hidden.clear();
}
