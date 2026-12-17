import {
  etfSessionSpecOfBase,
  sessionSpecOfBase,
  type TradFiSession,
} from '@hoko/market-hours';
import type { AssetClass } from '@hoko/schemas';
import { isTradFiUnderlying } from './perp-qty-unit';

/**
 * The session spec of a perp's underlying (#1916), or `null` = trades around
 * the clock, no session option: crypto, and TradFi underlyings not in the
 * table. The table and everything computed from it live in
 * `@hoko/market-hours` (shared with the api since #1927); what stays here is
 * web's "is this TradFi" check, which needs the hand table in lib/coin-names
 * (Bitget's contracts carry no asset class). The asset class only decides
 * "is this TradFi", never which spec: OKX files JP225 under equities.
 *
 * BTC and ETH (#1950) get their US spot ETF's hours: still crypto (quantity
 * units and the rest go by `isTradFiUnderlying`), the hours only feed the
 * chart's session option, which opens on NONE (24 / 7)
 */
export function tradFiSessionOf(params: {
  assetClass: AssetClass | undefined;
  base: string;
}): TradFiSession | null {
  if (!isTradFiUnderlying(params)) return etfSessionSpecOfBase(params.base);
  return sessionSpecOfBase(params.base);
}
