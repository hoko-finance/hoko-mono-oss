import type { ActivityOrder } from '@hoko/schemas';
import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * Resting orders the positions payload already shows as filled, while the
 * order list still lists them as untouched (2026-12-18).
 *
 * Positions and open orders are two polls, and the server writes them at
 * different moments: the position snapshot (and the TP/SL legs now guarding
 * it) moves on the fast path the moment the size changes, while the order row
 * only turns terminal when the full reconciliation round settles a few
 * seconds later (then `acct:me:orders` invalidates the list). In between the
 * chart drew the same fill twice: the order line `卖 58.82 SOXL 42.00` next
 * to the entry line `开仓 58.82 SOXL 42.00`, and every attached leg twice —
 * once as `止盈 41.45 · 24.99% 挂单附带` on the order, once as the
 * position's `止盈 第1档 … · 平台`.
 *
 * Evidence that the order has filled is read from the **same positions
 * payload** that draws the entry line, so the two can't disagree:
 * - a platform leg of the order (`perpTpsl[].conditionalId`) is listed in a
 *   position's `platformTpsl` — that list only holds legs on duty, and the
 *   engine puts an attached leg on duty only on its source order's fill
 *   (pending ones are in `platformTpslAwaiting`);
 * - a native leg read back on a position is attributed to the order
 *   (`tpsl[].sourceOrderId`, matched through the order's clientOrderId).
 * An order with no TP/SL leaves no such trace: its line stays until the list
 * catches up, as before (guessing from the position size would hide resting
 * orders next to an existing position).
 *
 * Only orders the list still reads as untouched count. Once the row says
 * partly filled, the list has caught up and its own lines (remaining size,
 * the in-flight host's "已部分成交" handling) are right.
 */
export function ordersFilledAwaitingSync(
  orders: readonly Pick<
    ActivityOrder,
    'localOrderId' | 'status' | 'filledQuantity' | 'perpTpsl'
  >[],
  positions: readonly {
    tpsl?: readonly { sourceOrderId?: string }[];
    platformTpsl?: readonly { conditionalId: string }[];
  }[],
): ReadonlySet<string> {
  const onDuty = new Set<string>();
  const nativeOf = new Set<string>();
  for (const p of positions) {
    for (const l of p.platformTpsl ?? []) onDuty.add(l.conditionalId);
    for (const l of p.tpsl ?? []) {
      if (l.sourceOrderId) nativeOf.add(l.sourceOrderId);
    }
  }
  const out = new Set<string>();
  if (onDuty.size === 0 && nativeOf.size === 0) return out;
  for (const o of orders) {
    if (o.status === 'partiallyFilled' || Number(o.filledQuantity) > 0) {
      continue;
    }
    const landed =
      nativeOf.has(o.localOrderId) ||
      (o.perpTpsl ?? []).some(
        (l) => l.conditionalId !== undefined && onDuty.has(l.conditionalId),
      );
    if (landed) out.add(o.localOrderId);
  }
  return out;
}

/**
 * The same gap for a plan order that just triggered (2026-12-19): the
 * position and the legs guarding it arrive on the fast path, while the plan
 * list (`/positions/trigger-orders`'s `exchangeSide`, read from the
 * `perp_plan_orders` ledger, not live from the exchange) only drops the plan
 * when the reconciliation round settles. Meanwhile the chart drew the plan
 * line `计划 卖 22.49 SOXL 45.26 → 市价` beside the entry line it had just
 * become, and each attached leg twice (`止损 45.65 计划附带` and the
 * position's own).
 *
 * The evidence is a platform leg of the plan (`tpsl.attached[].conditionalId`)
 * listed in a position's `platformTpsl`: the engine puts a plan's attached
 * leg on duty only once the plan has filled. Native legs (OKX
 * `attachAlgoOrds`) are read back on the position under the order the
 * trigger produced, with no link to the plan id, and a plan without TP/SL
 * leaves no trace at all: those lines stay until the list catches up, as
 * before (a plan must never vanish on a guess)
 */
export function plansTriggeredAwaitingSync(
  plans: readonly {
    planOrderId: string;
    tpsl?: { attached: readonly { conditionalId?: string }[] };
  }[],
  positions: readonly { platformTpsl?: readonly { conditionalId: string }[] }[],
): ReadonlySet<string> {
  const onDuty = new Set<string>();
  for (const p of positions) {
    for (const l of p.platformTpsl ?? []) onDuty.add(l.conditionalId);
  }
  const out = new Set<string>();
  if (onDuty.size === 0) return out;
  for (const plan of plans) {
    const landed = (plan.tpsl?.attached ?? []).some(
      (l) => l.conditionalId !== undefined && onDuty.has(l.conditionalId),
    );
    if (landed) out.add(plan.planOrderId);
  }
  return out;
}

/**
 * How long an order may stay hidden on that evidence. The list normally
 * catches up within seconds (the reconciliation push, else the 10s poll);
 * past this the evidence is treated as wrong (a partial fill the
 * reconciliation hasn't written, a failed round) and the order's lines come
 * back — a resting order must never vanish from the chart for good on an
 * inference
 */
export const FILL_SYNC_HIDE_MS = 20_000;

/**
 * Which of `candidates` are still inside the hide window, given when each
 * was first seen. `firstSeen` is updated in place: ids no longer candidates
 * are dropped (so a later fill of the same order id starts afresh), new ones
 * are stamped `now`. Returns the ids to hide and the next moment one expires
 * (undefined = none pending)
 */
export function fillSyncHidden(
  candidates: ReadonlySet<string>,
  firstSeen: Map<string, number>,
  now: number,
): { hidden: ReadonlySet<string>; nextExpiry?: number } {
  for (const id of [...firstSeen.keys()]) {
    if (!candidates.has(id)) firstSeen.delete(id);
  }
  const hidden = new Set<string>();
  let nextExpiry: number | undefined;
  for (const id of candidates) {
    const since = firstSeen.get(id) ?? now;
    firstSeen.set(id, since);
    const until = since + FILL_SYNC_HIDE_MS;
    if (until <= now) continue;
    hidden.add(id);
    nextExpiry = nextExpiry === undefined ? until : Math.min(nextExpiry, until);
  }
  return { hidden, ...(nextExpiry === undefined ? {} : { nextExpiry }) };
}

/**
 * The chart's set of orders to hide (see ordersFilledAwaitingSync), capped at
 * FILL_SYNC_HIDE_MS per order. Computed during render, so the frame the
 * positions poll lands on already drops the duplicate; a timer bumps `tick`
 * at the next expiry so an expired order comes back without waiting for a
 * poll to re-render (a memo keyed on the data alone would keep it hidden).
 * The `firstSeen` stamps are idempotent across StrictMode's double render
 */
export function useOrdersFilledAwaitingSync(
  orders: Parameters<typeof ordersFilledAwaitingSync>[0],
  positions: Parameters<typeof ordersFilledAwaitingSync>[1],
): ReadonlySet<string> {
  const candidates = useMemo(
    () => ordersFilledAwaitingSync(orders, positions),
    [orders, positions],
  );
  return useCappedHidden(candidates);
}

/** Plan orders to hide (plansTriggeredAwaitingSync), capped the same way */
export function usePlansTriggeredAwaitingSync(
  plans: Parameters<typeof plansTriggeredAwaitingSync>[0],
  positions: Parameters<typeof plansTriggeredAwaitingSync>[1],
): ReadonlySet<string> {
  const candidates = useMemo(
    () => plansTriggeredAwaitingSync(plans, positions),
    [plans, positions],
  );
  return useCappedHidden(candidates);
}

function useCappedHidden(candidates: ReadonlySet<string>): ReadonlySet<string> {
  const firstSeen = useRef(new Map<string, number>());
  const [tick, setTick] = useState(0);
  const r = useMemo(() => {
    void tick;
    return fillSyncHidden(candidates, firstSeen.current, Date.now());
  }, [candidates, tick]);
  const { nextExpiry } = r;
  useEffect(() => {
    if (nextExpiry === undefined) return;
    const id = setTimeout(
      () => setTick((n) => n + 1),
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => clearTimeout(id);
  }, [nextExpiry]);
  return r.hidden;
}
