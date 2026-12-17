import type { ExchangeId } from '@hoko/schemas';
import { takerFeeRateOf } from './chart-overlays';
import { usePerpTakerFeeRate } from './perp-orders';
import { useDraftRisk } from './trade-prefs';

/**
 * The fee rate the loss-amount sizes divide by (#2226): undefined while
 * "止损亏损额含手续费" is off (price move only, as before), else the
 * account's taker rate on this contract (#2225) — or, while that is
 * loading / unreadable, the exchange's default tier, the same fallback the
 * fee estimates use (`takerFeeRateOf`). Never 0 in place of "unknown": a 0
 * rate would size as if fees were off while the switch says they're in.
 *
 * Every loss-amount size takes it from here (draft line, chart pick, the
 * order panel's and market popover's "亏损额" unit), so they never count a
 * different fee for the same order.
 */
export function useLossFeeRate(
  exchange: ExchangeId | undefined,
  symbol: string,
): number | undefined {
  const { includeFees } = useDraftRisk();
  const real = usePerpTakerFeeRate(exchange, symbol);
  if (!includeFees || exchange === undefined) return undefined;
  return takerFeeRateOf(exchange, real).feeRate;
}
