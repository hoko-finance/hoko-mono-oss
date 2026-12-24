import type {
  ActivityOrder,
  PerpPanelPosition,
  PerpPlanOrder,
} from '@hoko/schemas';
import { t } from '@/i18n';
import {
  estimateTpslPnl,
  type PriceLevel,
  positionIdentity,
  type TpslPnlEstimate,
} from '@/lib/chart-overlays';
import type { LadderPreview } from '@/lib/ladder-preview';
import { orderLeverageBadge } from '@/lib/perp-format';
import { type PlanTpslLeg, planTpslDrawnLegs } from '@/lib/vela/plan-lines';

/**
 * Numbers behind the hover cards of the entry line and the resting-order
 * lines on the basic chart (and the same rows in the touch tap menus). Pure:
 * the cards (components/perp-chart-line-info.tsx) only lay them out.
 *
 * **Nothing is made up**: a field the exchange didn't return gives no number
 * here, and the card drops that row. Two things deliberately not computed:
 * the liquidation price after an opening order fills (the exchange's
 * maintenance tiers and cross-margin equity aren't on the web side, any
 * figure would be a guess), and funding countdowns.
 */

/** Signed distance of `price` from `ref` as a fraction (0.05 = 5% above) */
export function distanceFrom(
  price: number,
  ref: number | undefined,
): number | undefined {
  if (!(price > 0) || ref === undefined || !(ref > 0)) return undefined;
  return (price - ref) / ref;
}

/** Positive finite number or undefined (`'0'`, `''`, NaN all = not given) */
function num(v: string | number | undefined): number | undefined {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n > 0
    ? n
    : undefined;
}

export interface LadderInfo {
  rung?: number;
  next?: LadderPreview;
}

export interface PositionInfo {
  /**
   * Liquidation price and its distance from the mark (always ≥ 0: how far
   * the mark has to travel). `cross`: the price moves with the account's
   * equity, the card says so
   */
  liq?: { price: number; distance?: number; cross: boolean };
  marginMode?: 'cross' | 'isolated';
  leverage?: number;
  marginUsed?: number;
  quantity: string;
  /** Contract count, when the market has contracts */
  contracts?: string;
  /** Exchange's notional, else quantity × mark */
  notional?: number;
  entry: number;
  mark?: number;
  /** Mark vs entry, signed fraction */
  markVsEntry?: number;
  /** Only the exchange's own number (bePx / breakEvenPrice) */
  breakEven?: number;
  protection: {
    tp: number;
    sl: number;
    /**
     * An **armed** breakeven backstop (#1488) is on the position. A dormant
     * one doesn't count: it has no line until the first TP fills, so until
     * then "only liquidation stops a loss" is still true
     */
    backstop: boolean;
    breakevenOn: boolean;
    /**
     * The breakeven ladder (#2232): on, and the rung the stop was last moved
     * for (absent = none yet); `next` = where the stop goes when the next TP
     * fills (#2244, absent = no rung left)
     */
    ladder?: LadderInfo;
  };
  /** ms held, from `openedTs`; absent when the exchange didn't give it */
  heldMs?: number;
}

export function positionInfo(
  p: PerpPanelPosition,
  protection: readonly Pick<PriceLevel, 'kind' | 'who'>[],
  breakevenOn: boolean,
  now: number,
  ladder?: LadderInfo,
): PositionInfo {
  const who = positionIdentity(p);
  const mine = protection.filter((l) => l.who === who);
  const mark = num(p.markPrice);
  const entry = Number(p.entryPrice);
  const liq = num(p.liquidationPrice);
  const qty = num(p.quantity);
  const dist = liq === undefined ? undefined : distanceFrom(liq, mark);
  const notional =
    num(p.notionalUsd) ??
    (qty !== undefined && mark !== undefined ? qty * mark : undefined);
  const be = num(p.breakEvenPrice);
  const used = num(p.marginUsed);
  const markVsEntry =
    mark === undefined ? undefined : distanceFrom(mark, entry);
  return {
    ...(liq !== undefined
      ? {
          liq: {
            price: liq,
            ...(dist !== undefined ? { distance: Math.abs(dist) } : {}),
            cross: p.marginMode === 'cross',
          },
        }
      : {}),
    ...(p.marginMode ? { marginMode: p.marginMode } : {}),
    ...(p.leverage !== undefined && p.leverage > 0
      ? { leverage: p.leverage }
      : {}),
    ...(used !== undefined ? { marginUsed: used } : {}),
    quantity: p.quantity,
    ...(num(p.contracts) !== undefined ? { contracts: p.contracts } : {}),
    ...(notional !== undefined ? { notional } : {}),
    entry,
    ...(mark !== undefined ? { mark } : {}),
    ...(markVsEntry !== undefined ? { markVsEntry } : {}),
    ...(be !== undefined ? { breakEven: be } : {}),
    protection: {
      tp: mine.filter((l) => l.kind === 'tp').length,
      sl: mine.filter((l) => l.kind === 'sl').length,
      // protectionLevels only draws armed ones (`backstopLevels`)
      backstop: mine.some((l) => l.kind === 'backstop'),
      breakevenOn,
      ...(breakevenOn && ladder ? { ladder } : {}),
    },
    ...(p.openedTs !== undefined && now >= p.openedTs
      ? { heldMs: now - p.openedTs }
      : {}),
  };
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * "3 天 4 小时" / "2h 5m" / "<1m": two units at most, truncated (a position
 * held 59 minutes isn't "1h")
 */
export function fmtHeld(ms: number): string {
  if (ms < MIN) return t('perp-chart-info-held-lt-1m');
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / HOUR);
  const m = Math.floor((ms % HOUR) / MIN);
  if (d > 0) return t('perp-chart-info-held-dh', { d, h });
  if (h > 0) return t('perp-chart-info-held-hm', { h, m });
  return t('perp-chart-info-held-m', { m });
}

/**
 * What one resting order is: "限价开多 / 限价平空" (Limit open long / close
 * short). Reduce-only = closing the opposite side; otherwise opening its
 * own side — in net mode a non-reduce-only buy against a short would reduce
 * it, but the web side doesn't know the account's position mode, so the
 * effect row is left out in that case (orderGroupInfo), and the name stays
 * with what was placed
 */
export function orderIntent(o: Pick<ActivityOrder, 'side' | 'reduceOnly'>): {
  open: boolean;
  /** The position side it opens / closes */
  posSide: 'long' | 'short';
} {
  const open = !o.reduceOnly;
  const buy = o.side === 'buy';
  return { open, posSide: open === buy ? 'long' : 'short' };
}

type InfoOrder = Pick<
  ActivityOrder,
  | 'orderId'
  | 'side'
  | 'price'
  | 'quantity'
  | 'filledQuantity'
  | 'reduceOnly'
  | 'marginMode'
  | 'leverage'
  | 'timeInForce'
  | 'ttlMinutes'
  | 'createdTs'
  | 'perpTpsl'
>;

export type OrderEffect =
  /** Reduce-only filling: est. PnL on the position it closes */
  | { kind: 'close'; est: TpslPnlEstimate }
  /** Opening filling: new average and size of the position it adds to */
  | { kind: 'open'; avg: number; quantity: number };

export interface OrderGroupInfo {
  side: 'buy' | 'sell';
  count: number;
  price: number;
  quantity: number;
  filled: number;
  /** Price × quantity (whole orders) */
  notional: number;
  /** Order price vs the chart's current price, signed fraction */
  distance?: number;
  /**
   * Margin the unfilled part of the opening orders holds, ≈ remaining
   * notional ÷ leverage (the exchange's own frozen figure isn't returned
   * per order). Absent when any opening order's leverage is unknown;
   * reduce-only orders hold none
   */
  margin?: number;
  /** Distinct leverages of the opening orders (one usually) */
  leverages: number[];
  effect?: OrderEffect;
}

/**
 * The position an order acts on: its side (orderIntent) and, when both say,
 * the same margin mode. None when there's more than one candidate — cross
 * and isolated side by side with the order not saying which
 */
function positionFor(
  o: Pick<ActivityOrder, 'marginMode'>,
  posSide: 'long' | 'short',
  positions: readonly PerpPanelPosition[],
): PerpPanelPosition | undefined {
  const same = positions.filter(
    (p) =>
      p.side === posSide &&
      (o.marginMode === undefined ||
        p.marginMode === undefined ||
        p.marginMode === o.marginMode),
  );
  return same.length === 1 ? same[0] : undefined;
}

export function orderGroupInfo(
  orders: readonly InfoOrder[],
  positions: readonly PerpPanelPosition[],
  ref: number | undefined,
  exchange: string,
  /** The account's real taker rate (#2225); absent = default tier */
  feeRate?: number,
): OrderGroupInfo | undefined {
  const first = orders[0];
  const price = num(first?.price);
  if (!first || price === undefined) return undefined;
  let quantity = 0;
  let filled = 0;
  let margin: number | undefined = 0;
  const leverages = new Set<number>();
  for (const o of orders) {
    const q = Number(o.quantity) || 0;
    const f = Math.min(Number(o.filledQuantity) || 0, q);
    quantity += q;
    filled += f;
    if (o.reduceOnly) continue;
    const pos = positionFor(o, orderIntent(o).posSide, positions);
    const lev = orderLeverageBadge(o, pos).leverage;
    if (lev === undefined || !(lev > 0)) margin = undefined;
    else {
      leverages.add(lev);
      if (margin !== undefined) margin += ((q - f) * price) / lev;
    }
  }
  const allRo = orders.every((o) => o.reduceOnly);
  const noneRo = orders.every((o) => !o.reduceOnly);
  const effect = groupEffect(
    orders,
    allRo ? 'close' : noneRo ? 'open' : undefined,
    quantity - filled,
    price,
    positions,
    exchange,
    feeRate,
  );
  const distance = distanceFrom(price, ref);
  return {
    side: first.side,
    count: orders.length,
    price,
    quantity,
    filled,
    notional: price * quantity,
    ...(distance !== undefined ? { distance } : {}),
    ...(margin !== undefined && !allRo ? { margin } : {}),
    leverages: [...leverages].sort((a, b) => a - b),
    ...(effect ? { effect } : {}),
  };
}

function groupEffect(
  orders: readonly InfoOrder[],
  kind: 'open' | 'close' | undefined,
  remaining: number,
  price: number,
  positions: readonly PerpPanelPosition[],
  exchange: string,
  feeRate: number | undefined,
): OrderEffect | undefined {
  const first = orders[0];
  if (!first || kind === undefined || !(remaining > 0)) return undefined;
  const { posSide } = orderIntent(first);
  // Every order of the group must point at the same position
  const targets = new Set(
    orders.map((o) => positionFor(o, posSide, positions)),
  );
  const pos = targets.size === 1 ? [...targets][0] : undefined;
  if (kind === 'close') {
    if (!pos) return undefined;
    const est = estimateTpslPnl({
      side: pos.side,
      entryPrice: Number(pos.entryPrice),
      triggerPrice: price,
      quantity: remaining,
      positionQuantity: Number(pos.quantity),
      marginUsed: num(pos.marginUsed),
      feeRate,
      exchange,
    });
    return est ? { kind: 'close', est } : undefined;
  }
  if (pos) {
    const q = Number(pos.quantity);
    const entry = Number(pos.entryPrice);
    if (!(q > 0) || !(entry > 0)) return undefined;
    const total = q + remaining;
    return {
      kind: 'open',
      avg: (q * entry + remaining * price) / total,
      quantity: total,
    };
  }
  // Same-side positions exist but the orders don't say which (cross and
  // isolated side by side): don't pick one
  if (positions.some((p) => p.side === posSide)) return undefined;
  // No same-side position: a fresh one — unless the opposite side is held,
  // where net mode would reduce that instead (position mode unknown here)
  const opposite = posSide === 'long' ? 'short' : 'long';
  if (positions.some((p) => p.side === opposite)) return undefined;
  return { kind: 'open', avg: price, quantity: remaining };
}

/**
 * The group's order whose TTL runs out first (the card counts it down with
 * TtlRemaining, from `createdTs` — the engine's TTL scan's clock). None when
 * no order has a TTL
 */
export function firstToExpire<
  T extends Pick<ActivityOrder, 'ttlMinutes' | 'createdTs'>,
>(orders: readonly T[]): (T & { ttlMinutes: number }) | undefined {
  let best: (T & { ttlMinutes: number }) | undefined;
  for (const o of orders) {
    if (!o.ttlMinutes) continue;
    const at = o.createdTs + o.ttlMinutes * MIN;
    if (!best || at < best.createdTs + best.ttlMinutes * MIN) {
      best = o as T & { ttlMinutes: number };
    }
  }
  return best;
}

type InfoPlan = Pick<
  PerpPlanOrder,
  | 'side'
  | 'quantity'
  | 'triggerPrice'
  | 'triggerSource'
  | 'execution'
  | 'price'
  | 'reduceOnly'
  | 'marginMode'
  | 'leverage'
  | 'paused'
  | 'tpTriggerPrice'
  | 'slTriggerPrice'
  | 'tpsl'
  | 'tpslMissing'
>;

export interface PlanOrderInfo {
  /**
   * Open / close and which side; absent when the side isn't read back (Bitget
   * plan orders placed elsewhere) — never guessed, same as the orders table
   */
  intent?: { open: boolean; posSide: 'long' | 'short' };
  trigger: number;
  source: PerpPlanOrder['triggerSource'];
  execution: PerpPlanOrder['execution'];
  /** Post-trigger limit price (limit execution) */
  limit?: number;
  paused: boolean;
  quantity: number;
  /**
   * Where it is expected to fill: the limit price, else the trigger (a market
   * fill after the trigger slips from it — the card says "约" / "≈")
   */
  fillPrice: number;
  notional: number;
  /** Trigger vs the chart's current price, signed fraction */
  distance?: number;
  /** Declared at placement only (never read back; see PerpPlanOrder) */
  marginMode?: PerpPlanOrder['marginMode'];
  leverage?: number;
  /**
   * Margin an opening plan will use once filled ≈ notional ÷ the **declared**
   * leverage. Nothing is held before it triggers, so it isn't called frozen;
   * absent without a declared leverage (no multiple patched in from
   * elsewhere, see PerpPlanOrder.leverage)
   */
  margin?: number;
  legs: PlanTpslLeg[];
  carrier: 'native' | 'platform';
  missing: readonly ('takeProfit' | 'stopLoss')[];
  effect?: OrderEffect;
}

/**
 * The plan-order line's hover card / tap-menu rows: the same reading as the
 * resting-order card (orderGroupInfo), with the trigger in place of the
 * limit price. "成交后" (After fill) reuses groupEffect at `fillPrice`; it
 * needs the side, so an order whose side wasn't read back gets none
 */
export function planOrderInfo(
  p: InfoPlan,
  positions: readonly PerpPanelPosition[],
  ref: number | undefined,
  exchange: string,
  /** The account's real taker rate (#2225); absent = default tier */
  feeRate?: number,
): PlanOrderInfo | undefined {
  const trigger = num(p.triggerPrice);
  const quantity = num(p.quantity);
  if (trigger === undefined || quantity === undefined) return undefined;
  const limit = p.execution === 'limit' ? num(p.price) : undefined;
  const fillPrice = limit ?? trigger;
  const notional = fillPrice * quantity;
  // Unknown reduce-only counts as opening, as chartPlanOrders / the table do
  const reduceOnly = p.reduceOnly === true;
  const intent =
    p.side === undefined
      ? undefined
      : orderIntent({ side: p.side, reduceOnly });
  const leverage =
    p.leverage !== undefined && p.leverage > 0 ? p.leverage : undefined;
  const effect =
    p.side === undefined
      ? undefined
      : groupEffect(
          [
            {
              side: p.side,
              reduceOnly,
              ...(p.marginMode ? { marginMode: p.marginMode } : {}),
            } as InfoOrder,
          ],
          reduceOnly ? 'close' : 'open',
          quantity,
          fillPrice,
          positions,
          exchange,
          feeRate,
        );
  const distance = distanceFrom(trigger, ref);
  return {
    ...(intent ? { intent } : {}),
    trigger,
    source: p.triggerSource,
    execution: p.execution,
    ...(limit !== undefined ? { limit } : {}),
    paused: p.paused === true,
    quantity,
    fillPrice,
    notional,
    ...(distance !== undefined ? { distance } : {}),
    ...(p.marginMode ? { marginMode: p.marginMode } : {}),
    ...(leverage !== undefined ? { leverage } : {}),
    ...(leverage !== undefined && !reduceOnly
      ? { margin: notional / leverage }
      : {}),
    legs: planTpslDrawnLegs(p),
    carrier: p.tpsl?.carrier === 'platform' ? 'platform' : 'native',
    missing: p.tpslMissing ?? [],
    ...(effect ? { effect } : {}),
  };
}
