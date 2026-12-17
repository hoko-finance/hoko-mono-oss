import type { InstrumentRef } from '@hoko/schemas';

/**
 * "Are this instrument's price / margin / PnL denominated in US dollars?"
 *
 * Every conversion in this package rests on this check, so it must be
 * conservative: **if it can't tell, treat it as not USD**. The cost of the
 * two failure directions is very asymmetric:
 * - Coin-margined taken as USD: 0.42 BTC of margin becomes $0.42, effective
 *   leverage comes out astronomical, and a wrong number appears out of
 *   nowhere in the portfolio totals;
 * - USD taken as coin-margined: that item is simply left absent and the page
 *   shows "未计入" (Not included).
 *
 * The check looks only at the symbol's **quote-currency segment**, not the
 * exchange:
 * - Perp `BTC-USDT-PERP` / spot `BTC-USDT` → quote USDT → yes;
 * - Option `BTC-26DEC25-100000-C` → coin-margined (premium and PnL in BTC)
 *   → no;
 * - Option `BTC_USDC-26DEC25-100000-C` → first segment carries a `_USD`-family
 *   suffix → yes. (The first-segment format matches web's
 *   `parseOptionSymbol`, which also uses `_USD` to tell the family.)
 */
export function isUsdQuoted(ref: Pick<InstrumentRef, 'marketType' | 'symbol'>) {
  return usdQuoteCurrency(ref) !== undefined;
}

/**
 * USD-family currencies: USDT / USDC / USD / USDe… all start with `USD`.
 *
 * Exported for the lot ledger — realized PnL must deduct fees, and the fee
 * currency is independent of the contract quote currency (not USDT when paid
 * with the exchange's platform token). When the fee currency isn't
 * recognizably USD-family, that trade's PnL is marked `unknown`; no exchange
 * rate is guessed.
 */
export function isUsdCurrency(code: string | null | undefined): boolean {
  return typeof code === 'string' && code.startsWith('USD');
}

function isUsdFamily(code: string): boolean {
  return isUsdCurrency(code);
}

/**
 * Returns the instrument's quote currency (`USDT`/`USDC`/…) when it is
 * USD-family, otherwise undefined. Returns the currency rather than a boolean
 * so callers can say in logs / debugging "what it was converted by".
 */
export function usdQuoteCurrency(
  ref: Pick<InstrumentRef, 'marketType' | 'symbol'>,
): string | undefined {
  const segments = ref.symbol.split('-');
  const head = segments[0] ?? '';
  if (ref.marketType === 'option') {
    // Option symbols have no separate quote segment; infer it from the
    // settlement suffix of the first segment (BTC_USDC-…)
    const suffix = head.split('_')[1];
    return suffix && isUsdFamily(suffix) ? suffix : undefined;
  }
  // Perp BASE-QUOTE-PERP / spot BASE-QUOTE: the quote is always segment two
  const quote = segments[1];
  return quote && isUsdFamily(quote) ? quote : undefined;
}

/**
 * **Underlying** key for aggregation: options and perps on the same
 * underlying must merge into one bucket for concentration.
 * `BTC-USDT-PERP` / `BTC-26DEC25-100000-C` / `BTC_USDC-…` all map to `BTC`.
 */
export function underlyingAsset(
  ref: Pick<InstrumentRef, 'marketType' | 'symbol'>,
): string {
  const head = ref.symbol.split('-')[0] ?? ref.symbol;
  return head.split('_')[0] ?? head;
}
