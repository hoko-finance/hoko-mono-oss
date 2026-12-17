import type { ConditionalOrderView, PerpPlanOrder } from '@hoko/schemas';
import { isBreakevenBackstop } from '@hoko/schemas';

/**
 * The four sub-tabs under the "当前委托" (Open orders) tab (shared by the
 * perp and option panels).
 *
 * Previously "条件单" (Conditional orders) was a tab at the same level as
 * "当前委托" (Open orders), interleaving exchange-side plan orders,
 * reduceOnly protection orders, platform-monitored staged TP/SL legs and
 * tracking orders in one table by submit time — to cancel one SL the user
 * had to dig through entry trigger orders first. Exchange apps split columns
 * by **the order's intent** (limit/market, plan orders, TP/SL, trailing
 * orders), and this aligns with that.
 *
 * Classification looks only at "what this order is for", not which side it
 * sits on: an exchange-side reduceOnly trigger order and a platform-side
 * fixed SL leg are both "止盈止损" (TP/SL), with each one's carrier still
 * marked per row (cancel/amend routes differ — a row-level concern, not a
 * tab-level one).
 */
export type OrderSubTab = 'plain' | 'plan' | 'tpsl' | 'trail';

/**
 * Which column an exchange-side in-flight plan order (trigger type) goes in.
 *
 * The criterion is `reduceOnly`:
 * - `true`  → TP/SL. A position-level native attach lands as reduceOnly plan
 *   orders (see "逐批次的 reduceOnly 计划委托" (per-batch reduceOnly plan
 *   orders) in api/lib/perp-position-tpsl.ts), and ticking "只减仓"
 *   (Reduce-only) in the plan order form places the same thing — close at a
 *   price, which is exactly how exchanges define their own "止盈止损" (TP/SL)
 *   column.
 * - `false` → plan order (open/add at a price, possibly with TP/SL attached
 *   after fill).
 * - absent  → plan order. Bitget's net mode doesn't report reduceOnly back,
 *   and when the ledger can't fill it in either (ack_unknown rows) it's left
 *   empty truthfully; it must **not** count as a protection order then —
 *   users would think the position has an SL when it's actually an opening
 *   order. Putting it in plan orders is "when unsure, take the most
 *   conservative view".
 */
export function planOrderSubTab<O extends Pick<PerpPlanOrder, 'reduceOnly'>>(
  o: O,
): 'plan' | 'tpsl' {
  return o.reduceOnly === true ? 'tpsl' : 'plan';
}

/**
 * Value of the trigger-order table's "方向" (Direction) column: open long /
 * open short / close long / close short.
 *
 * This column used to say buy / sell, but a "sell" can be opening a short
 * or closing a long — especially bad in the "止盈止损" (TP/SL) column, which
 * is almost all close orders, where users need to tell at a glance "is this
 * the SL for a long (close long) or a short (close short)". The criterion is
 * side × reduceOnly: a reduce-only buy = close short, sell = close long;
 * without reduce-only it reads as opening.
 *
 * - side absent (Bitget net mode doesn't report it, the ledger can't fill
 *   it in) → undefined, the row shows "—";
 * - reduceOnly absent but side known → fall back to buy / sell: when
 *   open/close is unknown we can't make one up; showing a close order as
 *   "开多" (Open long) would lead users to cancel the wrong order.
 */
export type TradeDirection =
  | 'openLong'
  | 'openShort'
  | 'closeLong'
  | 'closeShort'
  | 'buy'
  | 'sell';

export function tradeDirection(
  side: 'buy' | 'sell' | undefined,
  reduceOnly: boolean | undefined,
): TradeDirection | undefined {
  if (side === undefined) return undefined;
  if (reduceOnly === undefined) return side;
  if (reduceOnly) return side === 'buy' ? 'closeShort' : 'closeLong';
  return side === 'buy' ? 'openLong' : 'openShort';
}

/**
 * A protection leg's direction is set by the protected position: a long's
 * TP/SL is always close long
 */
export function closeDirectionOf(
  positionSide: 'long' | 'short' | undefined,
): TradeDirection | undefined {
  if (positionSide === undefined) return undefined;
  return positionSide === 'long' ? 'closeLong' : 'closeShort';
}

/**
 * Which column a platform-side conditional order (monitored by engine) goes
 * in.
 *
 * - legs with `trailing` → trailing/tracking orders. Standalone tracking
 *   orders and template trailing legs are the same thing in data (trigger is
 *   the activation price; after activation it triggers on a callback from
 *   the extreme), so both go here.
 * - other tp/sl legs (fixed price, staged ladder, breakeven ratchet) →
 *   TP/SL.
 * - entry / timed_close are option entry triggers and timed closes (never in
 *   perp lists; see marketType in api/lib/conditional-orders.ts) → plan
 *   orders. Both "place an order automatically when a condition is met",
 *   the same meaning as the perp column; if one ever shows up under perps it
 *   still displays as a plan order, which beats the row vanishing — it's an
 *   order that will really be placed.
 */
export function platformOrderSubTab(
  o: ConditionalOrderView,
): 'plan' | 'tpsl' | 'trail' {
  if (o.trailing) return 'trail';
  if (o.kind === 'tp' || o.kind === 'sl') return 'tpsl';
  return 'plan';
}

/**
 * Whether this protection leg triggers on **rising to** or **falling to**
 * (printed as ≥ / ≤ in the "止盈止损" (TP/SL) column).
 *
 * Long: TP above, SL below; short is fully flipped. When the position side
 * is unknown it's **absent** and the row prints no comparison sign —
 * printing it backwards is far worse than not printing: users would think
 * the SL is on the other side.
 */
export function legTriggerUp(
  leg: 'takeProfit' | 'stopLoss',
  positionSide: 'long' | 'short' | undefined,
): boolean | undefined {
  if (positionSide === undefined) return undefined;
  return (leg === 'takeProfit') === (positionSide === 'long');
}

/**
 * Exchange-side position-level protection legs → grouped **by order** (one
 * row in the "止盈止损" (TP/SL) column = one order).
 *
 * Grouping follows exchange facts, not layout preference: OKX's oco and
 * Bitget's preset tpsl rows are both **one order with two legs**
 * (`PositionTpslLeg.orderId` is the same on both legs); cancelling cancels
 * the whole order, and amending sends both legs' target prices in one
 * request. One leg per row would make "cancel this TP" look like it affects
 * only that row, while the same order's SL actually goes too.
 *
 * Leg order within a group is fixed **TP first, SL second**: the trigger
 * condition / order price / order value cells in the "止盈止损" (TP/SL)
 * column are all laid out per leg, and if the order changed, the position
 * the user just memorized would no longer hold. Groups keep first-appearance
 * order without re-sorting — that's the order the upstream (position
 * snapshot) gives.
 */
export function groupPositionTpslByOrder<
  T extends { orderId: string; leg: 'takeProfit' | 'stopLoss' },
>(legs: readonly T[]): { orderId: string; legs: T[] }[] {
  const byOrder = new Map<string, T[]>();
  for (const leg of legs) {
    const list = byOrder.get(leg.orderId);
    if (list) list.push(leg);
    else byOrder.set(leg.orderId, [leg]);
  }
  return [...byOrder].map(([orderId, group]) => ({
    orderId,
    legs: [...group].sort((a, b) =>
      a.leg === b.leg ? 0 : a.leg === 'takeProfit' ? -1 : 1,
    ),
  }));
}

/**
 * Platform-side conditional orders → grouped **by "the same order
 * placement"** (one row in the "止盈止损" (TP/SL) column = all legs of one
 * order).
 *
 * The criterion is `groupId`: the legs written by one placement (see
 * `conditionalOrderView.groupId` in schemas), which is what users call "the
 * same order". A staged TP template lands three rows, "2 TP tiers + 1 SL" —
 * split into three rows, users see three unrelated orders, while they were
 * placed together and should be cancelled together.
 *
 * The group is **not** the opening order's id (#1492): a rebind or template
 * reshape writes the replacement set under a fresh random id, and a
 * position-level set's group is a position group. Grouping by it is still
 * right — every live leg of one order or one position set shares one group —
 * but anything that needs *which order* a row belongs to reads the legs'
 * `sourceOrderId` (see `optionRowTpslEditTarget`), never this key.
 *
 * Rows without `groupId` (standalone tracking orders, rows predating the
 * column) **each form their own group**: lumping legs of "unknown owner"
 * into one group would invent an ownership that doesn't exist.
 *
 * Leg order within a group = **trigger order**: TP first, SL second; within
 * a kind, ascending trigger price for longs and descending for shorts (a
 * long's first TP tier has the lowest price and is reached first). Without
 * a side or price, fall back to stable order (input order kept), no
 * guessing. Groups keep first-appearance order — the time order the
 * upstream gives.
 *
 * Grouping **must happen after column split**: within one group, trailing
 * legs are in the "移动/追踪委托" (Trailing) column and fixed legs in the
 * "止盈止损" (TP/SL) column, and merging across columns would draw the other
 * column's legs into this one.
 */
export function groupPlatformCondByOrder(
  items: readonly ConditionalOrderView[],
): { key: string; legs: ConditionalOrderView[] }[] {
  const byGroup = new Map<string, ConditionalOrderView[]>();
  for (const item of items) {
    // A missing groupId falls back to the row's own id: its own group, never
    // merged with other rows missing it
    const key = item.groupId ?? item.id;
    const list = byGroup.get(key);
    if (list) list.push(item);
    else byGroup.set(key, [item]);
  }
  return [...byGroup].map(([key, legs]) => ({
    key,
    legs: [...legs].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'tp' ? -1 : 1;
      // The breakeven backstop (#1488) closes last of all — it only acts
      // after a TP filled — and has no price of its own to sort by
      const ab = isBreakevenBackstop(a);
      if (ab !== isBreakevenBackstop(b)) return ab ? 1 : -1;
      const pa = Number(a.trigger?.price);
      const pb = Number(b.trigger?.price);
      if (!Number.isFinite(pa) || !Number.isFinite(pb) || pa === pb) return 0;
      // Long: the lower price is reached first; short is reversed. Unknown
      // side sorts ascending (stable is enough)
      return a.positionSide === 'short' ? pb - pa : pa - pb;
    }),
  }));
}

/**
 * Whether a **reduce-only** exchange-side plan order is a TP leg or an SL
 * leg.
 *
 * The criterion is side × triggerDirection: close long (sell) triggering on
 * rising = TP, on falling = SL; close short (buy) is fully flipped. If
 * either is absent, or the order isn't reduce-only (an order opening at a
 * price has no "TP/SL" to speak of) → undefined, and the row prints neither
 * leg name nor comparison sign: printed backwards, users would think the SL
 * is on the other side (same rule as legTriggerUp).
 *
 * `triggerDirection` exists only in the ledger (the exchange's read-back
 * lacks this dimension; see `perpPlanOrder.triggerDirection` in schemas);
 * orders from other clients and old rows are truthfully absent.
 */
export function planLegOf(
  o: Pick<PerpPlanOrder, 'side' | 'reduceOnly' | 'triggerDirection'>,
): 'takeProfit' | 'stopLoss' | undefined {
  if (o.reduceOnly !== true || !o.side || !o.triggerDirection) return undefined;
  const up = o.triggerDirection === 'risesTo';
  // Close long: TP on rising to; close short: TP on falling to
  return up === (o.side === 'sell') ? 'takeProfit' : 'stopLoss';
}

/**
 * Exchange-side reduce-only plan orders → **one row per OCO group** (one
 * row in the "止盈止损" (TP/SL) column = all legs placed by one attach).
 *
 * The position attach path places **two** independent reduceOnly plan
 * orders (one order per leg, see api/lib/perp-position-tpsl.ts), unknown to
 * each other on the exchange; only the ledger's `ocoGroupId` ties them
 * together. With one leg per row users see two unrelated orders, while they
 * were placed together, one leg triggering reaps the other, and they should
 * be cancelled together.
 *
 * Rows without `ocoGroupId` **each form their own group** (orders from
 * other clients, old rows, the leftover after ungrouping) — lumping orders
 * of "unknown owner" into one group would invent an ownership that doesn't
 * exist. The group key includes the exchange: the two exchanges' ledgers
 * are independent and ids won't collide, but there's no need to bet on it.
 *
 * Leg order within a group is fixed TP first, SL second, unidentified legs
 * last (stable order): the trigger condition / order price / order quantity
 * cells are laid out per leg, and if the order changed, the position the
 * user just memorized would no longer hold. Groups keep first-appearance
 * order — the time order the upstream gives. The input isn't mutated.
 */
export function groupPlanTpslByOco<E extends string, O extends PerpPlanOrder>(
  rows: readonly { exchange: E; item: O }[],
): { key: string; exchange: E; legs: O[] }[] {
  const byGroup = new Map<string, { exchange: E; legs: O[] }>();
  for (const { exchange, item } of rows) {
    const key = item.ocoGroupId
      ? `${exchange}:oco:${item.ocoGroupId}`
      : `${exchange}:${item.planOrderId}`;
    const g = byGroup.get(key);
    if (g) g.legs.push(item);
    else byGroup.set(key, { exchange, legs: [item] });
  }
  const rank = (o: O) => {
    const leg = planLegOf(o);
    return leg === 'takeProfit' ? 0 : leg === 'stopLoss' ? 1 : 2;
  };
  return [...byGroup].map(([key, { exchange, legs }]) => ({
    key,
    exchange,
    legs: [...legs].sort((a, b) => rank(a) - rank(b)),
  }));
}
