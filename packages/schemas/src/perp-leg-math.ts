import { snapDecimals } from './decimal-format';

/**
 * Direction and rounding math of perp TP/SL, the **single source**.
 *
 * Two consumers: api's native attached-order conversion (lib/perp-tpsl.ts)
 * and the platform-side conditional order spec conversion
 * (planRulesToSpecs in planners/rules.ts). The direction formula
 * (long TP up, reversed for shorts) and directional rounding of trigger
 * prices must be identical on both chains — separate copies drift sooner or
 * later, and direction drift results in incidents like "a short's SL placed
 * on the profit side", triggering as soon as placed.
 */

/**
 * Trigger price direction: for longs (buy to open) TP goes up and SL down;
 * the reverse for shorts
 */
export function perpLegUp(
  leg: 'takeProfit' | 'stopLoss',
  side: 'buy' | 'sell',
): boolean {
  return leg === 'takeProfit' ? side === 'buy' : side === 'sell';
}

/**
 * Aligns the trigger price to the contract's minimum price increment
 * (tickSize), **rounding in the trigger direction**: upward legs always
 * ceil, downward legs always floor.
 *
 * Why not round to nearest (which the adapter's roundToStep originally did):
 * legs with a size under half a tick (a 0.1% TP on a low-priced coin, an SL
 * hugging the current price) round back onto the anchor or even past it to
 * the other side — resulting in "a long's SL placed above the entry price",
 * triggering immediately, or rejected by the exchange as an illegal price.
 * Directional rounding guarantees it only moves farther from the anchor.
 *
 * If after directional rounding it still equals the (likewise aligned)
 * anchor, push one more tick: that's the nearest expressible price in that
 * direction, closer to the user's intent than rejecting the whole order.
 * Only when pushed to ≤0 is the price deemed uncomputable.
 */
export function alignTriggerAwayFromAnchor(
  raw: number,
  anchor: number,
  up: boolean,
  tick: number,
): number | undefined {
  if (!(tick > 0)) return raw > 0 ? raw : undefined;
  let aligned = alignTriggerToGrid(raw, up, tick);
  // Both sides pinned to the tick's decimals before comparing (see
  // alignTriggerToGrid): a noisy aligned 60492.700000000004 against a clean
  // anchor 60492.7 would read "already past the anchor" and skip the push
  const anchorAligned = snapDecimals(Math.round(anchor / tick) * tick, tick);
  if (up ? aligned <= anchorAligned : aligned >= anchorAligned) {
    aligned = snapDecimals(anchorAligned + (up ? tick : -tick), tick);
  }
  return aligned > 0 ? aligned : undefined;
}

/**
 * The directional rounding step alone: ceil for upward legs, floor for
 * downward ones, **with no anchor check**. `alignTriggerAwayFromAnchor` is
 * this plus "never land on or behind the anchor".
 *
 * Only for prices the user typed as absolute levels, where no anchor applies
 * (api's position-level protection set): such a leg's trigger is checked
 * against the current price separately (firstCrossedLeg), not against the
 * position's average price — a long's profit-locking SL above entry is
 * legitimate, and pushing it "away from the average price" would flip it
 * below entry. When tick metadata is missing (≤ 0) the price passes through
 * unrounded and the adapter rounds to nearest.
 */
export function alignTriggerToGrid(
  raw: number,
  up: boolean,
  tick: number,
): number {
  if (!(tick > 0)) return raw;
  const steps = raw / tick;
  // Floating-point noise (0.1/0.05 = 1.9999999999999998) would make ceil
  // push an extra tick for nothing; flatten errors within 12 digits before
  // rounding
  const eps = 1e-9;
  // `steps × tick` puts the noise right back: 604927 × 0.1 is
  // 60492.700000000004. Callers compare this number with prices the user
  // sent as decimal strings, so the tail decides: a short's limit stop at
  // exactly its trigger read as "limit on the wrong side of the trigger" and
  // refused a breakeven switch that migrated it to Hoko monitoring
  // (2026-11-26). Pinning to the tick's decimals returns the same double
  // `Number('60492.7')` parses to
  return snapDecimals(
    (up ? Math.ceil(steps - eps) : Math.floor(steps + eps)) * tick,
    tick,
  );
}

/**
 * Order price for limit execution = trigger price **conceding** `offsetPct`%
 * (audit H3, 2026-09-02).
 *
 * ## Semantics: the offset is a "concession size", not "signed add/subtract"
 * The concession always points toward **the easier-to-fill side**: selling
 * to close (closing a long, an option buyer exiting) concedes downward,
 * buying to close (closing a short) concedes upward. Identical to the
 * established semantics of `conditionalExecution.limitOffsetAbs` — two
 * offset fields in the same form with opposite direction semantics is
 * something nobody could anticipate.
 *
 * ## Why the sign can't be applied as is
 * All three places used to compute `trigger price × (1 + offset/100)`,
 * ignoring close direction. Meanwhile the template management page's input
 * only accepted non-negative numbers, with copy reading "触发后相对触发价的
 * 挂单偏移" (Order offset relative to the trigger price after trigger), never
 * mentioning direction. So a long (or option buyer) placing a limit SL with
 * offset 1 (meant as slippage tolerance) → sell order price = trigger price
 * × 1.01, **above the trigger price**: it can't fill in a falling market, is
 * canceled when the 30-minute TTL expires, and protection evaporates while
 * the panel shows "已设置止损" (SL set) the whole time. The same +1 for a
 * short is actually a concession, so one template works in one direction and
 * not the other.
 *
 * Absolute value is taken: existing templates may hold negative values (the
 * custom rule form once allowed a minus sign), which likewise express
 * "concede this much"; treating it as a magnitude is closer to the user's
 * intent than reversing by sign.
 */
export function limitPriceFromOffsetPct(args: {
  triggerPrice: number;
  offsetPct: number;
  /**
   * The leg's close direction: sell = close long / option exit, buy = close
   * short
   */
  closeSide: 'buy' | 'sell';
}): number {
  const magnitude = Math.abs(args.offsetPct) / 100;
  return args.closeSide === 'sell'
    ? args.triggerPrice * (1 - magnitude)
    : args.triggerPrice * (1 + magnitude);
}

/**
 * Whether a TP/SL leg's limit order price sits on **the side that fills
 * more easily** relative to its trigger price: closing a long sells, so the
 * price must be ≤ the trigger; closing a short buys, so ≥. Equal is fine
 * (rest at the trigger price).
 *
 * The other side is accepted by both exchanges and by nothing else of ours:
 * a long's TP triggered at 37.65 rests a sell at 39.33 and waits for a price
 * it already turned away from, so the take-profit never happens while the
 * panel says it's set. It used to get in through the amend paths that change
 * the trigger and keep the old order price (2026-12-07, #2041: an order's TP
 * moved from 39.33 down to 37.65 in the dialog, the limit cell stayed at
 * 39.33, then four split tiers copied the +1.68), and only the platform
 * migration (`newLegSpec`) refused it — when the user turned on breakeven,
 * long after the leg was written. Every write path judges with this one
 * function now.
 *
 * Compares raw values; a tiny relative tolerance absorbs binary noise
 * (`60492.7` vs `60492.700000000004`, #1770).
 */
export function limitOnFillSide(
  positionSide: 'long' | 'short',
  triggerPrice: number,
  orderPrice: number,
): boolean {
  if (!(triggerPrice > 0) || !(orderPrice > 0)) return true;
  const offset =
    positionSide === 'long'
      ? triggerPrice - orderPrice
      : orderPrice - triggerPrice;
  return offset >= -Math.abs(triggerPrice) * 1e-12;
}

/**
 * SL line beyond the liquidation price (audit M3): a long SL ≤ liquidation
 * price, or a short SL ≥ liquidation price — the position gets liquidated by
 * the exchange before the price gets there, so this SL never gets its turn.
 * Unknown liquidation price doesn't block. Shared by five places: both
 * attach carriers, position-level amend, in-flight order attached-leg amend,
 * and platform-leg PATCH.
 */
export function slBeyondLiquidation(args: {
  triggerPrice: number;
  liquidationPrice: number | undefined;
  side: 'long' | 'short';
}): boolean {
  const liq = args.liquidationPrice;
  if (liq === undefined || !(liq > 0)) return false;
  return args.side === 'long'
    ? args.triggerPrice <= liq
    : args.triggerPrice >= liq;
}
