import type { Position } from '@hoko/schemas';

/**
 * The two estimates in the "add/reduce margin" dialog. Pure functions, no
 * `@/` alias: the root `tests/` imports this file directly (see
 * apps/web/AGENTS.md).
 *
 * Both numbers are **estimates**, always labeled "预估" (Est.) in the dialog;
 * it's normal for the exchange's true values, computed with its own tiered
 * risk controls, to differ. When exceeded, the exchange rejects with
 * MARGIN_ADJUST_EXCEEDED, whose message guides the user to lower the amount.
 * This definition only aims for "right direction, right magnitude", not
 * digit-for-digit agreement with the exchange.
 */

function num(v: string | number | undefined | null): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * How much margin an **in-flight order** will use (in quote currency). Used
 * by the "保证金" (Margin) cell on the small-screen cards of the open-orders
 * panel (the wide-screen tables have enough columns and print order value
 * and reduce-only instead).
 *
 * Definition = order value (price × qty) ÷ leverage, **excluding fees**, the
 * same formula as "所需保证金" (Required margin) in the order panel; the true
 * value is computed by the exchange with tiered risk controls — here we only
 * aim for right direction, right magnitude.
 *
 * Three cases return undefined rather than 0 — 0 would read as the
 * conclusion "computed, and it uses no money":
 * - `reduceOnly`: close orders use no **new** margin (what they free up
 *   settles only on fill);
 * - leverage absent or ≤ 0: Bitget's in-flight plan orders don't report the
 *   multiplier back, and the ledger can't fill it in;
 * - price or qty absent / non-positive: a market order has no notional
 *   value at all until it gets an average fill price.
 */
export function orderMarginEstimate(o: {
  /**
   * Price for computing notional: limit orders use the order price, plan
   * orders the execution price (trigger price for market execution)
   */
  price: string | number | undefined;
  quantity: string | number | undefined;
  leverage: number | undefined;
  reduceOnly: boolean | undefined;
}): number | undefined {
  if (o.reduceOnly) return undefined;
  const price = num(o.price);
  const qty = num(o.quantity);
  const leverage = num(o.leverage);
  if (price === undefined || !(price > 0)) return undefined;
  if (qty === undefined || !(qty > 0)) return undefined;
  if (leverage === undefined || !(leverage > 0)) return undefined;
  return (price * qty) / leverage;
}

/**
 * Maximum margin removable from an isolated position (in margin currency).
 *
 * Definition: position margin + min(unrealized PnL, 0) − initial margin
 * requirement (notional ÷ leverage).
 * - Unrealized loss is deducted from margin first before seeing what's left
 *   to withdraw: when reducing margin, exchanges check the maintenance/
 *   initial requirements against "margin + unrealized loss", so a losing
 *   position can remove less;
 * - unrealized profit is **not** added: mainstream exchanges (OKX/Bitget)
 *   don't allow transferring out an isolated position's unrealized profit;
 *   adding it would overstate "max removable", and a user filling in "全部"
 *   (All) by it would always be rejected;
 * - initial margin is notional ÷ set leverage — below that line the position
 *   effectively exceeds its own set leverage, which the exchange won't
 *   accept. Notional prefers the exchange-converted `notionalUsd`, falling
 *   back to mark price × qty.
 *
 * If any input is absent (exchange gave no margin/leverage/notional) it
 * can't be computed and returns undefined rather than 0: 0 would read as the
 * definite conclusion "not a cent can be removed".
 */
export function maxReducibleMargin(
  p: Pick<
    Position,
    | 'marginUsed'
    | 'leverage'
    | 'notionalUsd'
    | 'markPrice'
    | 'quantity'
    | 'unrealizedPnl'
  >,
): number | undefined {
  const margin = num(p.marginUsed);
  const leverage = num(p.leverage);
  const notional =
    num(p.notionalUsd) ??
    (() => {
      const mark = num(p.markPrice);
      const qty = num(p.quantity);
      return mark !== undefined && qty !== undefined
        ? Math.abs(mark * qty)
        : undefined;
    })();
  if (
    margin === undefined ||
    leverage === undefined ||
    !(leverage > 0) ||
    notional === undefined
  ) {
    return undefined;
  }
  const upl = num(p.unrealizedPnl) ?? 0;
  const initialMargin = notional / leverage;
  return Math.max(0, margin + Math.min(upl, 0) - initialMargin);
}

/**
 * Estimated liquidation price after a margin adjustment.
 *
 * **Anchored on the exchange's own current liquidation price**, computing
 * only how far it moves, rather than recomputing from scratch with the
 * maintenance margin rate: for linear contracts, liquidation price = entry
 * ∓ (margin − maintenance margin) ÷ qty, and maintenance margin depends only
 * on notional and doesn't change with this adjustment, so every Δ of margin
 * moves the liquidation price by exactly Δ ÷ qty — down for longs (adding
 * margin moves it further from the current price), up for shorts. That way
 * the computed "before" matches the panel's number exactly, and the user
 * sees "moves from 51,756 to 50,900" rather than two separately estimated
 * numbers that don't agree.
 *
 * `delta` is in margin currency, positive to add and negative to reduce. A
 * long's liquidation price is never moved below 0 (once margin covers the
 * whole notional, liquidation is effectively impossible; clamping to 0
 * expresses that). Can't be computed when the current liquidation price or
 * qty is absent.
 */
export function liquidationAfterMarginChange(p: {
  side: 'long' | 'short';
  liquidationPrice: string | number | undefined;
  quantity: string | number | undefined;
  delta: number;
}): number | undefined {
  const liq = num(p.liquidationPrice);
  // Absolute value: qty is always positive in the unified model, but don't
  // let some exchange's negative net position flip the direction
  const qty = Math.abs(num(p.quantity) ?? 0);
  if (liq === undefined || !(qty > 0)) return undefined;
  if (!Number.isFinite(p.delta)) return undefined;
  const shift = p.delta / qty;
  return p.side === 'long' ? Math.max(0, liq - shift) : liq + shift;
}
