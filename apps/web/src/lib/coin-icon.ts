/**
 * Coin icons (#964; the one before the symbol name on the basic chart's
 * status line).
 *
 * The repo has no coin icon source and exchange APIs don't provide one. We
 * use a pinned version of `cryptocurrency-icons` (CC0-1.0, fine for the
 * public edition, no attribution required) via jsDelivr: one SVG fetched on
 * demand, not in the build output or PWA precache; jsDelivr sends
 * `Access-Control-Allow-Origin: *`, so Vela's screenshot export doesn't taint
 * the canvas when drawing it.
 *
 * The package hasn't been updated since 2021, so newer coins (HYPE etc.) are
 * missing. With no URL the caller **hides the whole cell** rather than
 * showing an initial-letter placeholder (Vela does by default; see
 * perp-vela-chart's styles).
 *
 * **Allowlist, not "whatever the ticker resolves to"**: the package is keyed
 * by ticker alone, and tickers get reused. Bitget's ANT-USDT-PERP showed
 * Aragon's logo (the package's `ant`), a different, long-delisted token; the
 * package's `ong` is SoMee.Social, not Ontology Gas. A wrong logo next to a
 * contract name in a trading UI is worse than none (same rule as
 * coin-names.ts: not sure → not shown). So only tickers checked one by one
 * against the package's manifest.json (symbol → name) as the same coin get an
 * icon; everything else gets none. To add one, check the manifest entry first.
 */
const COIN_ICON_BASE =
  'https://cdn.jsdelivr.net/npm/cryptocurrency-icons@0.18.1/svg/color';

/** Checked against cryptocurrency-icons@0.18.1 manifest.json, 2026-12-02 */
const VERIFIED_ICONS: ReadonlySet<string> = new Set([
  'aave',
  'ada',
  'algo',
  'atom',
  'avax',
  'bch',
  'bnb',
  'btc',
  'crv',
  'doge',
  'dot',
  'etc',
  'eth',
  'fil',
  'grt',
  'icp',
  'link',
  'ltc',
  'sand',
  'sol',
  'stx',
  'trx',
  'uni',
  'xlm',
  'xmr',
  'xrp',
  'zec',
]);

export function coinIconUrl(base: string): string | undefined {
  const b = base.trim().toLowerCase();
  // The set holds only plain alphanumerics, so membership also keeps
  // arbitrary strings out of the URL
  if (!VERIFIED_ICONS.has(b)) return undefined;
  return `${COIN_ICON_BASE}/${b}.svg`;
}

/** Contract symbol → coin: `BTC-USDT-PERP` → `BTC` */
export function perpBaseOf(symbol: string): string {
  return symbol.split('-')[0] ?? symbol;
}
