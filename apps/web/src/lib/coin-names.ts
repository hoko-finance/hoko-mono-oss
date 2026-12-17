/**
 * Readable names for coins/underlyings (`BTC` → `Bitcoin`), and "is this
 * underlying a traditional-finance instrument".
 *
 * **Why a hand-maintained table**: neither exchange's public instrument list
 * gives names — OKX's `/public/instruments` has no name field at all, Bitget
 * only has `baseCoin`; OKX's only endpoint with `name`, `/asset/currencies`,
 * is an account endpoint requiring an API key, and it only covers coins that
 * can be deposited/withdrawn, not tokenized underlyings like NVDA/XAU.
 * External market sites (CoinGecko etc.) don't cover that half either. In
 * other words: there's no upstream to plug into — either maintain by hand or
 * don't show.
 *
 * **Not found → not shown** (returns undefined, the caller omits the whole
 * segment), no guessing: labeling SPCX with a guessed company name in a
 * trading UI is far worse than leaving it blank. So the table holds only
 * entries we're sure of; missing rows degrade to "turnover only", with no
 * functional impact.
 *
 * The option pro edition's UNDERLYINGS also has a name (that table also
 * carries settles and is its own config); the two are independent for now —
 * merge them once US stock options actually land and entries start to
 * overlap.
 *
 * **The second purpose of splitting into two tables**: the tokenized
 * stocks/precious metals table is the **fallback** for the "TradFi
 * underlying" check (`isTradFiBase`), which the perp order panel uses to
 * offer an extra "手" (lot) quantity unit. The primary check is the
 * exchange's own category field (OKX `instCategory` →
 * `InstrumentMeta.assetClass`, see isTradFiUnderlying in lib/perp-qty-unit)
 * — OKX's USDT perps alone include 160 stocks and 8 commodities, more than a
 * hand-maintained table can keep up with; this table only fills in where the
 * upstream gives no category (Bitget's instrument list lacks that field).
 * Unknown underlyings are treated as crypto, which is the safe side: just
 * one fewer unit option, and the quantity definition can't go wrong.
 */

/** Crypto assets */
const CRYPTO_NAMES: Record<string, string> = {
  AAVE: 'Aave',
  ADA: 'Cardano',
  ALGO: 'Algorand',
  APT: 'Aptos',
  ARB: 'Arbitrum',
  ATOM: 'Cosmos',
  AVAX: 'Avalanche',
  BCH: 'Bitcoin Cash',
  BICO: 'Biconomy',
  BNB: 'BNB',
  BONK: 'Bonk',
  BTC: 'Bitcoin',
  CRV: 'Curve DAO',
  DOGE: 'Dogecoin',
  DOT: 'Polkadot',
  ENA: 'Ethena',
  ENS: 'Ethereum Name Service',
  ETC: 'Ethereum Classic',
  ETH: 'Ethereum',
  FIL: 'Filecoin',
  FLOKI: 'Floki',
  GRT: 'The Graph',
  HBAR: 'Hedera',
  HYPE: 'Hyperliquid',
  ICP: 'Internet Computer',
  INJ: 'Injective',
  JUP: 'Jupiter',
  LDO: 'Lido DAO',
  LINK: 'Chainlink',
  LTC: 'Litecoin',
  NEAR: 'NEAR Protocol',
  ONDO: 'Ondo',
  ONG: 'Ontology Gas',
  OP: 'Optimism',
  ORDI: 'ORDI',
  PENGU: 'Pudgy Penguins',
  PEPE: 'Pepe',
  POL: 'Polygon',
  PUMP: 'Pump.fun',
  PYTH: 'Pyth Network',
  RENDER: 'Render',
  SAND: 'The Sandbox',
  SEI: 'Sei',
  SHIB: 'Shiba Inu',
  SOL: 'Solana',
  STX: 'Stacks',
  SUI: 'Sui',
  TAO: 'Bittensor',
  TIA: 'Celestia',
  TON: 'Toncoin',
  TRUMP: 'Official Trump',
  TRX: 'TRON',
  UNI: 'Uniswap',
  VIRTUAL: 'Virtuals Protocol',
  WIF: 'dogwifhat',
  WLD: 'Worldcoin',
  XLM: 'Stellar',
  XMR: 'Monero',
  XRP: 'XRP',
  ZEC: 'Zcash',
};

/**
 * Tokenized stocks / precious metals / commodities / indices (the "non-coin"
 * instruments among each exchange's perps) = TradFi underlyings
 */
const TRADFI_NAMES: Record<string, string> = {
  AAPL: 'Apple',
  AMD: 'Advanced Micro Devices',
  AMZN: 'Amazon',
  ANT: 'Anthropic',
  COIN: 'Coinbase',
  CRCL: 'Circle',
  GOOGL: 'Alphabet',
  META: 'Meta',
  MSFT: 'Microsoft',
  MSTR: 'Strategy',
  MU: 'Micron',
  NVDA: 'NVIDIA',
  // Same company, two markets: SKHY the Nasdaq ADR, SKHYNIX the Seoul share
  SKHY: 'SK Hynix (ADR)',
  SKHYNIX: 'SK Hynix',
  SNDK: 'SanDisk',
  TSLA: 'Tesla',
  // US ETFs (#1948): Nasdaq-100 and its 3× long / short, the 3× semiconductor
  // pair
  QQQ: 'Invesco QQQ',
  SOXL: 'Direxion Semi Bull 3X',
  SOXS: 'Direxion Semi Bear 3X',
  SQQQ: 'ProShares UltraPro Short QQQ',
  TQQQ: 'ProShares UltraPro QQQ',
  // Commodities and indices (OKX's instCategory=4 batch, plus one index it
  // doesn't categorize itself)
  BZ: 'Brent Crude',
  CL: 'WTI Crude',
  JP225: 'Nikkei 225',
  NG: 'Natural Gas',
  XAG: 'Silver',
  XAU: 'Gold',
  XCU: 'Copper',
  XPD: 'Palladium',
  XPT: 'Platinum',
};

const COIN_NAMES: Record<string, string> = { ...CRYPTO_NAMES, ...TRADFI_NAMES };

/**
 * The hand-listed TradFi bases. lib/trading-sessions' test checks every one
 * has a session spec, so adding a base here forces deciding its hours.
 */
export const TRADFI_BASES: readonly string[] = Object.keys(TRADFI_NAMES);

/**
 * Readable name; undefined when not in the table (the caller omits that
 * segment — don't fall back to the base itself)
 */
export function coinName(base: string): string | undefined {
  return COIN_NAMES[base.toUpperCase()];
}

/**
 * Whether the underlying is TradFi (tokenized stocks, precious metals).
 * Unknown ones are always treated as crypto — see the file header: a miss
 * only loses one unit option, while a false positive would give a coin a
 * "手" (lot) unit it doesn't have.
 */
export function isTradFiBase(base: string): boolean {
  return TRADFI_NAMES[base.toUpperCase()] !== undefined;
}
