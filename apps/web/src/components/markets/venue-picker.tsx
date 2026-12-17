/** What the symbol search reads off a Vela provider (its `listSymbols`) */
export interface VenueSymbolSource {
  listSymbols?(): Promise<
    readonly { ticker: string; description?: string; type?: string }[]
  >;
}

/**
 * Bases listed first when nothing is typed: the venues' own order is
 * alphabetical, which buries BTC under a hundred A-coins
 */
const LEADERS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'HYPE'];

/** `BTCUSDT.P` → `BTC`, `BTC` → `BTC`, `xyz:TSLA` → `TSLA` */
export function venueBase(ticker: string): string {
  const t1 = ticker.includes(':')
    ? (ticker.split(':').pop() ?? ticker)
    : ticker;
  return t1.replace(/\.P$/, '').replace(/(USDT|USDC|USD)$/, '') || t1;
}

/**
 * The perpetuals a Vela provider lists (`type: 'futures'` on both Binance
 * and Hyperliquid), leaders first, then the venue's order
 */
export function venuePerps(
  rows: readonly { ticker: string; description?: string; type?: string }[],
): { ticker: string; description?: string }[] {
  const perps = rows.filter((r) => r.type === 'futures');
  const rank = (r: { ticker: string }) => {
    const i = LEADERS.indexOf(venueBase(r.ticker));
    return i === -1 ? LEADERS.length : i;
  };
  return [...perps].sort((a, b) => rank(a) - rank(b));
}
