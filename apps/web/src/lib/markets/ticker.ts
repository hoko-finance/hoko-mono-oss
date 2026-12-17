/**
 * How the 「行情」 page writes a market's symbol (#2293): TradingView's
 * compact form, a perpetual marked by `.P` — `BTCUSDT.P` for the BTC USDT
 * perp, bare `BTCUSDT` for spot. Display only: the windows' saved symbols
 * (`markets:v1`), Vela's tickers, api calls and the perps-page link all keep
 * the venue's own spelling (`BTC-USDT-PERP`, `BTCUSDT.P`, `BTC`).
 *
 * - Our venues' `X-Q-PERP` → `XQ.P` (stock perps too: `AAPLUSDT.P`).
 * - Binance perps already read `BTCUSDT.P`; its spot pairs stay bare.
 * - Hyperliquid perps are bare coins (`BTC`, HIP-3 `xyz:AAPL`) margined in
 *   USDC, so the quote is USDC: `BTCUSDC.P`, `xyz:AAPLUSDC.P` (the dex
 *   prefix stays: `xyz:AAPL` is not the main dex's `AAPL`). Vela's own list
 *   labels them "BTC / USD Perpetual"; USDC is the margin currency the venue
 *   settles in. Its spot pairs (`PURR/USDC`, `@1`) aren't perps and stay as
 *   they are.
 */
export const HYPERLIQUID_PERP_QUOTE = 'USDC';

const OWN_PERP = /^([A-Z0-9]+)-([A-Z0-9]+)-PERP$/;

export function marketsTicker(venue: string, symbol: string): string {
  const own = OWN_PERP.exec(symbol);
  if (own) return `${own[1]}${own[2]}.P`;
  if (symbol.endsWith('.P')) return symbol;
  if (venue === 'hyperliquid' && !/[/@]/.test(symbol) && symbol !== '')
    return `${symbol}${HYPERLIQUID_PERP_QUOTE}.P`;
  return symbol;
}
