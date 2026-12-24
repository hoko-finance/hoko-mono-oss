/**
 * Perp order panel: the number in the input → **the size this side will
 * actually submit**.
 *
 * A layer split out of perp-qty-unit that does just two things, both of the
 * "wrong without an error, just quietly places the wrong order" kind:
 *
 * **1. The cost basis converts per side.** Of the five bases only "cost"
 * depends on leverage (cost = notional ÷ leverage + fees), and under isolated
 * + hedge mode long and short can each have their own multiple. Then the same
 * "spend 90 USDT" means two position sizes on the two sides: 0.0120 BTC at
 * 10x, 0.0036 BTC at 3x, a 3.3x difference. This used to take the **smaller**
 * of the two multiples and share one number on both sides — the open-short
 * side spent exactly 90, but the open-long side spent only 27, not matching
 * what the user typed. Now each side computes its own.
 *
 * The four size bases (coin / notional USDT / contracts / lots) don't depend
 * on leverage, so per-side computation necessarily yields the same number;
 * for them this fork is an identity transform.
 *
 * **2. The real size is after step alignment.** `floorToStep` trims the typed
 * number down to the contract's size grid, and the trimmed bit is far from
 * small on coarse-step contracts: one OKX DOGE step is 1000 DOGE (≈200 USDT
 * notional); typing cost 90 at 10x gives 4.47 steps and 4 actually go out —
 * margin 80 instead of 89.6, 10% off. So **the estimate, local validation and
 * submission must all use the aligned size**; computing margin from the
 * unaligned one shows the user an order they can't place.
 *
 * In lib rather than the panel: these two checks must be mechanically locked
 * down by tests/web-perp-qty-unit, and web has no component-test setup.
 */

import { floorToStep } from './grid';
import type { StopPct } from './perp-loss-sizing';
import { type PerpQtyUnit, toPerpBaseQty } from './perp-qty-unit';

/** Leverage multiple per side (equal for most accounts) */
export interface PerpLeveragePair {
  long: number;
  short: number;
}

export interface PerpOrderQtyParams {
  /** The number in the input (as typed by the user, in unit) */
  value: number;
  unit: PerpQtyUnit;
  /**
   * Conversion reference price (order price for limit, last price for
   * market); ≤0 = conversion not possible
   */
  price: number;
  /**
   * 1 contract = how much base; ≤0 = unknown (the "张" (contracts) basis can't
   * convert)
   */
  contractMultiplier: number;
  leverage: PerpLeveragePair;
  /**
   * Size step (in base); ≤0 = contract rules not read yet, no alignment then
   */
  lotSize: number;
  /** Decimal places of lotSize (fixed-point digits for floorToStep) */
  qtyDp: number;
  /**
   * The trade settings' stop distance (percent or ATR), for the "亏损额" (loss) basis only
   * (#1972); like cost it is leverage-dependent, so it converts per side too
   */
  stopPct?: StopPct;
  /** The "亏损额" (loss) basis only (#2226): see PerpQtyUnitContext.feeRate */
  feeRate?: number;
  /**
   * The "亏损额" (loss) basis only (#1976): the price each side's stop is
   * measured from — the server's TP/SL anchor for an order on that side
   * (`perpTpslPreviewAnchor`). It forks by side even at equal leverage: with
   * the mark at 100 000, a sell limit at 90 000 is marketable and anchors at
   * the mark, while a buy limit at 90 000 rests and anchors at its own
   * price. Sized at `price` (90 000) the sell came out 11% too large for the
   * loss typed, its stop sitting 10 000 higher than the form showed
   * (2026-12-04 review of #1971). Absent = `price` on both sides
   */
  lossPrice?: { buy: number; sell: number };
}

/** This side's multiple: long's for opening long, short's for opening short */
export function perpLeverageFor(
  leverage: PerpLeveragePair,
  side: 'buy' | 'sell',
): number {
  return side === 'buy' ? leverage.long : leverage.short;
}

/**
 * Takes the **smaller** multiple when long and short share one number.
 *
 * Used where "one number is shared by both sides" (base of the percentage
 * buttons, size-preserving conversion when switching units, the preview size
 * in the leverage dialog): a size computed from the smaller side is always
 * valid for the other side too; the reverse lets users type a number that
 * passes for opening long but gets rejected for opening short. No difference
 * when both sides are equal.
 */
export function sharedPerpLeverage(leverage: PerpLeveragePair): number {
  return Math.min(leverage.long, leverage.short);
}

/**
 * This side's converted base size, **not aligned to the step** (only for
 * showing "how many coins the typed number amounts to")
 */
export function perpOrderBaseQty(
  params: PerpOrderQtyParams,
  side: 'buy' | 'sell',
): number {
  return toPerpBaseQty(params.value, params.unit, {
    price: params.price,
    contractMultiplier: params.contractMultiplier,
    leverage: perpLeverageFor(params.leverage, side),
    ...(params.stopPct !== undefined ? { stopPct: params.stopPct } : {}),
    ...(params.feeRate !== undefined ? { feeRate: params.feeRate } : {}),
    ...(params.lossPrice ? { lossPrice: params.lossPrice[side] } : {}),
  });
}

/**
 * The size this side **will actually submit** (after step alignment). The
 * estimate, local validation and submission all go by it.
 *
 * When alignment isn't possible (contract rules not read yet, lotSize=0) it's
 * returned as is: a separate blocked check sits in front then; no judgment
 * on its behalf here.
 */
export function perpOrderQty(
  params: PerpOrderQtyParams,
  side: 'buy' | 'sell',
): number {
  const raw = perpOrderBaseQty(params, side);
  return params.lotSize > 0
    ? floorToStep(raw, params.lotSize, params.qtyDp)
    : raw;
}

/**
 * The size shared by long and short (aligned): the smaller of the two, for
 * the same reason as sharedPerpLeverage. Under the four size bases both sides
 * are equal anyway, so this is just that value.
 */
export function perpOrderQtyShared(params: PerpOrderQtyParams): number {
  return Math.min(perpOrderQty(params, 'buy'), perpOrderQty(params, 'sell'));
}

/**
 * Whether the long and short order sizes are two different numbers.
 *
 * Only true for the money bases ("成本" (cost), "亏损额" (loss)) + different
 * long/short multiples (i.e. isolated + hedge mode with per-side multiples),
 * or the loss basis when the two sides anchor at different prices
 * (`lossPrice`: one side's limit is marketable). The panel uses it to decide
 * whether the "≈ how many coins" row prints two numbers — a 3.3x difference
 * can't hide behind a single approx sign.
 */
export function perpOrderQtyDiffersBySide(params: PerpOrderQtyParams): boolean {
  return perpOrderQty(params, 'buy') !== perpOrderQty(params, 'sell');
}

/**
 * Step alignment trimmed a bit off the typed number (what actually goes out
 * is smaller than typed).
 *
 * Relative comparison rather than `!==`: the conversion itself is floating
 * point, and numbers like 0.012 often come back with a tail; an equality check
 * would report true even when nothing was trimmed.
 */
export function perpOrderQtyTruncated(
  params: PerpOrderQtyParams,
  side: 'buy' | 'sell',
): boolean {
  const raw = perpOrderBaseQty(params, side);
  if (!(raw > 0)) return false;
  return perpOrderQty(params, side) < raw * (1 - 1e-9);
}
