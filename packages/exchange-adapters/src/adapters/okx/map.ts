import type {
  Candle,
  ChartInterval,
  FundingRate,
  InstrumentMeta,
  InstrumentRef,
  MarketType,
  OptionSettle,
  OptionUnderlying,
  OrderBook,
  Ticker,
} from '@hoko/schemas';
import { formatDecimal, PRICE_DP } from '@hoko/schemas';

/**
 * OKX field mapping: pure functions, no IO.
 * OKX native IDs: option BTC-USD-260327-70000-C (coin-margined) /
 *                 BTC-USD_UM-260327-70000-C (USD-margined)
 *                 perp BTC-USDT-SWAP / spot BTC-USDT
 * Unified symbol: option BTC-27MAR26-70000-C (coin-margined) /
 *                 BTC_USD-27MAR26-70000-C (USD-margined)
 *                 perp BTC-USDT-PERP / spot BTC-USDT
 */

const MONTHS = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
] as const;

/** OKX date segment YYMMDD (260327) → unified date segment DDMMMYY (27MAR26) */
export function okxDateToUnified(yymmdd: string): string {
  const yy = yymmdd.slice(0, 2);
  const mm = Number(yymmdd.slice(2, 4));
  const dd = yymmdd.slice(4, 6);
  const mon = MONTHS[mm - 1];
  if (!mon) throw new Error(`invalid okx date segment: ${yymmdd}`);
  return `${dd}${mon}${yy}`;
}

/** Unified date segment DDMMMYY (27MAR26) → OKX date segment YYMMDD (260327) */
export function unifiedDateToOkx(ddmmmyy: string): string {
  const dd = ddmmmyy.slice(0, 2);
  const mon = ddmmmyy.slice(2, 5) as (typeof MONTHS)[number];
  const yy = ddmmmyy.slice(5, 7);
  const mm = MONTHS.indexOf(mon) + 1;
  if (mm === 0) throw new Error(`invalid unified date segment: ${ddmmmyy}`);
  return `${yy}${String(mm).padStart(2, '0')}${dd}`;
}

/**
 * OKX option instId → unified symbol.
 * Coin-margined BTC-USD-260327-70000-C  → BTC-27MAR26-70000-C
 * USD-margined BTC-USD_UM-260327-70000-C → BTC_USD-27MAR26-70000-C
 * The two families share underlying, expiry and strike and differ only in
 * margin currency — only a first segment carrying _USD keeps unified
 * symbols from colliding (same convention as Deribit's BTC_USDC: an
 * underscore in the first segment = linear / USD-margined).
 */
export function okxOptionInstIdToSymbol(instId: string): string {
  const [base, quote, date, strike, cp] = instId.split('-');
  if (!base || !quote || !date || !strike || !cp) {
    throw new Error(`invalid okx option instId: ${instId}`);
  }
  const head = quote.endsWith('_UM') ? `${base}_USD` : base;
  return `${head}-${okxDateToUnified(date)}-${strike}-${cp}`;
}

/**
 * Unified option symbol → OKX instId (first segment {BASE}_USD → USD-margined
 * _UM family, otherwise coin-margined)
 */
export function symbolToOkxOptionInstId(symbol: string): string {
  const [head, date, strike, cp] = symbol.split('-');
  if (!head || !date || !strike || !cp)
    throw new Error(`invalid option symbol: ${symbol}`);
  const [base, linear] = head.split('_');
  return `${base}-USD${linear ? '_UM' : ''}-${unifiedDateToOkx(date)}-${strike}-${cp}`;
}

/** Unified ref → OKX instId */
export function refToOkxInstId(ref: InstrumentRef): string {
  switch (ref.marketType) {
    case 'option':
      return symbolToOkxOptionInstId(ref.symbol);
    case 'perp':
      return ref.symbol.replace(/-PERP$/, '-SWAP');
    case 'spot':
      return ref.symbol;
  }
}

/**
 * Perp → its **index** instId. The index is the spot pair without the
 * contract suffix (`BTC-USDT-PERP` → `BTC-USDT`); subscribing `index-tickers`
 * with the contract instId returns 60018 "channel has no such instrument".
 *
 * Note this is not the same number as the options' `{UND}-USD` index: that
 * is the **underlying's USD index** (getIndexPrice / watchIndexPrices),
 * whereas a USDT perp's index is USDT-quoted; the two differ by a stablecoin
 * premium.
 */
export function perpIndexInstId(symbol: string): string {
  return symbol.replace(/-PERP$/, '');
}

/** OKX instId → unified ref */
export function okxInstIdToRef(
  instId: string,
  marketType: InstrumentRef['marketType'],
): InstrumentRef {
  const symbol =
    marketType === 'option'
      ? okxOptionInstIdToSymbol(instId)
      : marketType === 'perp'
        ? instId.replace(/-SWAP$/, '-PERP')
        : instId;
  return { exchange: 'okx', marketType, symbol };
}

/**
 * Option underlying + margin currency → OKX instFamily.
 * Coin-margined (inverse, settleCcy=BTC/ETH): BTC-USD; USD-margined (linear,
 * settleCcy=USD): BTC-USD_UM.
 * Note families like BTC-USDC / BTC-USDT don't exist for OKX options;
 * passing one gets rejected upstream with 51000.
 */
export function underlyingToInstFamily(
  underlying: OptionUnderlying,
  settle: OptionSettle = 'coin',
): string {
  return settle === 'usd' ? `${underlying}-USD_UM` : `${underlying}-USD`;
}

// ---------- REST response → unified model ----------

interface OkxInstrumentRaw {
  instId: string;
  instFamily?: string;
  baseCcy?: string; // spot
  quoteCcy?: string; // spot
  settleCcy?: string;
  ctVal?: string; // contract value
  ctValCcy?: string;
  // Contract multiplier: 1 contract = ctVal × ctMult base (0.01 for options,
  // 1 for swap)
  ctMult?: string;
  ctType?: string; // linear | inverse (swap)
  lever?: string;
  expTime?: string;
  stk?: string;
  optType?: string; // C | P
  uly?: string;
  tickSz: string;
  lotSz: string;
  minSz: string;
  state: string;
  /**
   * Underlying asset class: 1 crypto / 3 stocks / 4 commodities / 5 FX /
   * 6 bonds; "" when unavailable
   */
  instCategory?: string;
}

/**
 * OKX instrument state → unified tri-state (the `state` of
 * `GET /api/v5/public/instruments` in the docs, currently 7 values; see
 * .claude/skills/okx-api/references/public-data-rest.md).
 *
 * Everything except `live` maps to `suspended`, **not** `delisted`:
 * delisted means "this contract is gone", whereas preopen (generated by
 * rotation, before opening), rebase (rebasing), post_only (accepts only
 * post-only orders; existing orders can be amended or canceled) and settling
 * are all **temporary** states — the contract is still there and recovers
 * shortly. They used to be lumped into one value with real delistings, so
 * each round's newly listed option/futures contracts were recorded as
 * "delisted" during preopen.
 *
 * Callers all filter on `status === 'live'` (rest.ts's option chain and perp
 * contract table), so suspended and delisted have the same visibility; the
 * difference is only semantic correctness and whether "temporarily not
 * tradable" might get its own notice later.
 */
const OKX_INSTRUMENT_STATE: Record<string, InstrumentMeta['status']> = {
  live: 'live',
  suspend: 'suspended',
  rebase: 'suspended',
  post_only: 'suspended',
  preopen: 'suspended',
  test: 'suspended',
  settling: 'suspended',
};

function mapState(state: string): InstrumentMeta['status'] {
  // Unknown states fail closed to delisted: better to lose one contract than
  // put a contract of unknown tradability into the order panel
  return OKX_INSTRUMENT_STATE[state] ?? 'delisted';
}

/**
 * instCategory → unified asset class.
 *
 * Unrecognized values (including the "" the OKX docs specify, measured on
 * not-yet-open preopen contracts) all return undefined; **no fallback to
 * crypto**: a wrong class is worse than an unknown one — label a stock perp
 * as crypto and the order panel gives units on the coin basis.
 */
function mapAssetClass(instCategory: string | undefined) {
  switch (instCategory) {
    case '1':
      return 'crypto' as const;
    case '3':
      return 'equity' as const;
    case '4':
      return 'commodity' as const;
    case '5':
      return 'fx' as const;
    case '6':
      return 'bond' as const;
    default:
      return undefined;
  }
}

/**
 * Option price tick bands (one row of
 * `GET /api/v5/public/instrument-tick-bands`), given per instFamily. The
 * `tickSz` of `instruments` is only the **smallest** band in this table;
 * aligning the order price of a high-priced option with it gets rejected by
 * 51006 (stated explicitly in the docs' `tickSz` row).
 */
export interface OkxTickBandRaw {
  minPx: string;
  maxPx: string;
  tickSz: string;
}

/**
 * Band tables already warned about, deduped by signature.
 *
 * mapOptionInstrument is called **per contract** (thousands of contracts in
 * one instFamily share one band table); without dedupe one malformed table
 * could spew thousands of identical warns and bury the one that matters.
 * Process-wide and grow-only — the key is the table's own shape, so its range
 * is bounded by the exchange's number of families.
 */
const warnedTickBands = new Set<string>();

/**
 * Test-only: clears the warning dedupe table.
 *
 * Dedupe is **process-wide**, so "did this table warn" carries cross-file
 * execution order — if the same malformed table appeared once in another
 * test first, this one gets nothing (red in the full run, green alone).
 * Tests that assert on warnings should call this in beforeEach.
 */
export function __resetTickBandWarnings(): void {
  warnedTickBands.clear();
}

/**
 * The **preconditions** for translating a range table into an abovePrice
 * table: bands sorted by minPx ascending (this function sorts them itself),
 * tickSz monotonically coarser, each range's upper bound exactly the next
 * band's lower bound, and the lowest band starting at 0. When all hold, the
 * two representations agree — see the priceTickSz comment.
 *
 * Of the four, only violating the last one **actually changes the answer**:
 * the range table says nothing below the lowest band's minPx, while the
 * range-hit reading (`px < maxPx`, first match) effectively counts that
 * segment into the lowest band. Translating to an abovePrice table loses that
 * segment, falling back to the base tick — **finer**, exactly the side that
 * brings 51006 back. So this one isn't just a warning: tickBandsToSteps
 * clamps the lowest band's lower bound to 0, restoring that segment to agree
 * with the range reading. Violating the other three only picks a coarser
 * band (the safe side).
 *
 * All only warn, never throw: bands are **auxiliary** information for more
 * accurate rounding, and one malformed table shouldn't take down the whole
 * family's contract table (without bands everything falls back to the base
 * tick — the existing fail-open path). But it must make noise — quietly
 * giving a different answer is exactly what #180 set out to prevent.
 */
function warnIfNotEquivalent(sorted: OkxTickBandRaw[]): void {
  const problems: string[] = [];
  const lowest = sorted[0];
  // Lowest band not starting at 0: the caller already clamped the lower
  // bound; we speak up because "filling in the lower bound" is our
  // interpretation, not what upstream said
  if (lowest && Number(lowest.minPx) > 0) {
    problems.push(`最低档不从 0 起: [${lowest.minPx}, ..)（已补下界到 0）`);
  }
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (!prev || !cur) continue;
    if (Number(cur.tickSz) < Number(prev.tickSz)) {
      problems.push(`tickSz 非单调: ${prev.tickSz} → ${cur.tickSz}`);
    }
    // Upper bound is exactly the next band's lower bound; compare numerically,
    // not as strings ('0.005' vs '0.0050' are the same number)
    if (Number(prev.maxPx) !== Number(cur.minPx)) {
      problems.push(`区间不连续: [.., ${prev.maxPx}) 接 [${cur.minPx}, ..)`);
    }
  }
  if (!problems.length) return;
  const sig = JSON.stringify(sorted);
  if (warnedTickBands.has(sig)) return;
  warnedTickBands.add(sig);
  console.warn(
    `[okx:tickBands] 梯度表不满足「升序 + 单调变粗 + 区间首尾相接 + 最低档从 0 起」，` +
      `分档判定可能与交易所不一致：${problems.join('；')}｜表=${sig}`,
  );
}

/**
 * OKX's `[minPx, maxPx)` range table → the unified model's `tickSizeSteps`
 * (from `abovePrice`, taking the coarsest matching band). The two
 * representations are equivalent on real data; the four preconditions and
 * their guards are in warnIfNotEquivalent.
 *
 * Keeps only bands "coarser than the base tick": both live BTC-USD_UM bands
 * are 5 (= base tick), which maps to an identity step — pure noise. Pure
 * function (apart from that warn), exported for unit tests.
 */
export function tickBandsToSteps(
  bands: OkxTickBandRaw[] | undefined,
  baseTick: string,
): { abovePrice: string; tickSize: string }[] | undefined {
  if (!bands?.length) return undefined;
  const base = Number(baseTick);
  const sorted = [...bands].sort((a, b) => Number(a.minPx) - Number(b.minPx));
  warnIfNotEquivalent(sorted);
  const steps = sorted
    // Clamp the lowest band's lower bound to 0 (reason in
    // warnIfNotEquivalent). Clamped **before** filter: what's being restored
    // is the lowest band's domain, not the domain of "the first one left
    // after filtering"
    .map((b, i) => (i === 0 && Number(b.minPx) > 0 ? { ...b, minPx: '0' } : b))
    .filter((b) => Number(b.tickSz) > 0 && !(Number(b.tickSz) <= base))
    .map((b) => ({ abovePrice: b.minPx, tickSize: b.tickSz }));
  return steps.length ? steps : undefined;
}

/**
 * The family segment of an instId (`BTC-USD_UM-260917-70000-C` →
 * `BTC-USD_UM`): price tick bands and delisted contracts' multipliers are
 * both given along this dimension.
 */
export function okxInstFamily(instId: string): string {
  return instId.split('-').slice(0, 2).join('-');
}

export function mapOptionInstrument(
  raw: OkxInstrumentRaw,
  tickBands?: OkxTickBandRaw[],
): InstrumentMeta {
  const ref = okxInstIdToRef(raw.instId, 'option');
  const [base] = raw.instId.split('-');
  // OKX option: 1 contract = ctVal × ctMult base (BTC coin-margined ctVal=1,
  // ctMult=0.01 → 0.01 BTC)
  const multiplier = mulDecimal(raw.ctVal ?? '1', raw.ctMult ?? '1');
  // OKX option lotSz/minSz are in contracts; convert to base quantity
  const lotBase = mulDecimal(raw.lotSz, multiplier);
  const minBase = mulDecimal(raw.minSz, multiplier);
  // ctType is the authoritative margin-currency check: inverse =
  // coin-margined (settleCcy is the underlying coin), linear = USD-margined
  // (settleCcy USD)
  const settle: OptionSettle = raw.ctType === 'linear' ? 'usd' : 'coin';
  const tickSizeSteps = tickBandsToSteps(tickBands, raw.tickSz);
  return {
    ref,
    rawSymbol: raw.instId,
    base: base ?? '',
    quote: 'USD',
    settle: raw.settleCcy ?? base ?? '',
    status: mapState(raw.state),
    assetClass: mapAssetClass(raw.instCategory),
    tickSize: raw.tickSz,
    ...(tickSizeSteps ? { tickSizeSteps } : {}),
    lotSize: lotBase,
    minTradeSize: minBase,
    contractMultiplier: multiplier,
    option: {
      underlying: (base ?? 'BTC') as OptionUnderlying,
      settle,
      strike: raw.stk ?? '0',
      expiryTs: Number(raw.expTime ?? 0),
      type: raw.optType === 'P' ? 'put' : 'call',
    },
  };
}

export function mapSwapInstrument(raw: OkxInstrumentRaw): InstrumentMeta {
  const ref = okxInstIdToRef(raw.instId, 'perp');
  const [base, quote] = raw.instId.split('-');
  const ctVal = raw.ctVal ?? '1';
  return {
    ref,
    rawSymbol: raw.instId,
    base: base ?? '',
    quote: quote ?? '',
    settle: raw.settleCcy ?? quote ?? '',
    status: mapState(raw.state),
    assetClass: mapAssetClass(raw.instCategory),
    tickSize: raw.tickSz,
    lotSize: mulDecimal(raw.lotSz, ctVal),
    minTradeSize: mulDecimal(raw.minSz, ctVal),
    contractMultiplier: ctVal,
    perp: {
      inverse: raw.ctType === 'inverse',
      maxLeverage: Number(raw.lever ?? 0),
    },
  };
}

interface OkxTickerRaw {
  instId: string;
  last: string;
  bidPx: string;
  askPx: string;
  vol24h: string; // contracts (derivatives) / base (spot)
  volCcy24h: string; // derivatives → base quantity; spot → quote
  open24h: string;
  high24h?: string;
  low24h?: string;
  ts: string;
}

/**
 * What the ticker endpoint can't provide: index price and open interest are
 * separate endpoints, and so is mark price (see rest's getTicker). WS
 * tickers frames lack them too, so all are optional — a missing item stays
 * missing, never faked with 0.
 */
export interface OkxTickerExtra {
  markPrice?: string;
  indexPrice?: string;
  /**
   * The index price frame's own ts (index-tickers and tickers are two
   * channels with different cadence)
   */
  indexTs?: string;
  /** In base (OKX's oiCcy; oi is in contracts, oiUsd in USD) */
  openInterest?: string;
}

export function mapTicker(
  raw: OkxTickerRaw,
  ref: InstrumentRef,
  extra?: string | OkxTickerExtra,
): Ticker {
  // The third parameter has historically been the mark price (the two WS call
  // sites still pass it that way); the string form is kept
  const ext: OkxTickerExtra =
    typeof extra === 'string' ? { markPrice: extra } : (extra ?? {});
  const last = Number(raw.last);
  const open = Number(raw.open24h);
  const changePct = open > 0 ? (((last - open) / open) * 100).toFixed(2) : '0';
  return {
    ref,
    last: raw.last,
    /**
     * Real last trade price (the `premium_last` trigger source reads only
     * this): OKX returns an empty string for never-traded contracts, and the
     * base frame of a `mark-price` backfill frame sets `last` to `'0'` — both
     * kinds of "no trade price" must be expressed as **absent**, never left
     * as a 0 the consumer would take for a price.
     */
    ...(last > 0 ? { lastTradePrice: raw.last } : {}),
    bid: raw.bidPx || '0',
    ask: raw.askPx || '0',
    markPrice: ext.markPrice,
    ...(ext.indexPrice ? { indexPrice: ext.indexPrice } : {}),
    ...(ext.indexPrice && Number(ext.indexTs) > 0
      ? { indexTs: Number(ext.indexTs) }
      : {}),
    ...(raw.open24h ? { open24h: raw.open24h } : {}),
    ...(raw.high24h ? { high24h: raw.high24h } : {}),
    ...(raw.low24h ? { low24h: raw.low24h } : {}),
    volume24h: raw.volCcy24h || raw.vol24h || '0',
    // Turnover (in quote) isn't provided by OKX's ticker, so it's not set —
    // the display side approximates it as "volume × last price" (see
    // schemas' turnover24h)
    ...(ext.openInterest ? { openInterest: ext.openInterest } : {}),
    change24hPct: changePct,
    ts: Number(raw.ts),
  };
}

interface OkxBooksRaw {
  asks: [string, string, string, string][];
  bids: [string, string, string, string][];
  ts: string;
}

/**
 * Book level sizes are in contracts (derivatives) → converted to base
 * quantity
 */
export function mapOrderBook(
  raw: OkxBooksRaw,
  ref: InstrumentRef,
  ctVal: string,
): OrderBook {
  const level = ([px, sz]: [string, string, string, string]): [
    string,
    string,
  ] => [px, mulDecimal(sz, ctVal)];
  return {
    ref,
    bids: raw.bids.map(level),
    asks: raw.asks.map(level),
    ts: Number(raw.ts),
  };
}

interface OkxFundingRaw {
  instId: string;
  fundingRate: string;
  fundingTime: string; // next settlement time (ms)
  nextFundingTime?: string;
  /**
   * With settState=processing, the rate being used for this round's
   * settlement; with settled, the rate of the previous settlement. Both are
   * "most recent settlement" basis (official docs public/funding-rate)
   */
  settFundingRate?: string;
}

export function mapFundingRate(
  raw: OkxFundingRaw,
  ref: InstrumentRef,
): FundingRate {
  const cur = Number(raw.fundingTime);
  const next = Number(raw.nextFundingTime ?? 0);
  const intervalHours = next > cur ? Math.round((next - cur) / 3_600_000) : 8;
  return {
    ref,
    rate: raw.fundingRate,
    nextFundingTs: cur,
    intervalHours,
    // Empty string = none (newly listed contract not yet settled); don't treat
    // as 0
    ...(raw.settFundingRate ? { lastSettledRate: raw.settFundingRate } : {}),
  };
}

/**
 * OKX candle interval literals. Unified interval → OKX bar: minutes as
 * lowercase m, hours as uppercase H, daily D (OKX is case-sensitive; `1h` is
 * rejected). Daily uses the default tier, not `1Dutc` (day boundary at 8:00
 * Hong Kong time) — the chart is only for reading trends, the day boundary
 * doesn't affect reading, and switching to the utc tier would mismatch the
 * candles shown in the exchange's app.
 */
const OKX_BAR: Partial<Record<ChartInterval, string>> = {
  '1m': '1m',
  '3m': '3m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1H': '1H',
  '2H': '2H',
  '4H': '4H',
  // 6H and up: the default (UTC+8 open) tier, same reason as 1D above
  '6H': '6H',
  '12H': '12H',
  '1D': '1D',
  '2D': '2D',
  '3D': '3D',
  '1W': '1W',
  '1M': '1M',
  '3M': '3M',
};

/**
 * Unified interval → OKX bar; `undefined` for ones OKX has no bar for
 * (10m, 3H are Deribit-only). Which endpoint serves which is narrower still
 * (mark-price candles lack 2D / 3D) — that's gated upstream by schemas'
 * `optionCandleIntervals`, and OKX itself rejects the rest
 */
export function candleIntervalToOkxBar(
  interval: ChartInterval,
): string | undefined {
  return OKX_BAR[interval];
}

/**
 * One row of GET /api/v5/market/candles:
 * [ts, o, h, l, c, vol(contracts), volCcy(base), volCcyQuote, confirm]
 */
export type OkxCandleRaw = string[];

/**
 * OKX candle row → unified Candle. The unified model's `volume` is always
 * **in base**.
 *
 * The two columns' meaning **differs by market**, so neither column alone
 * works (official definition):
 * - Derivatives (SWAP/FUTURES/OPTION): `vol` is in **contracts** (the
 *   contract↔base ratio varies per contract; BTC-USDT-SWAP is 0.01), only
 *   `volCcy` is base; using vol draws volume two orders of magnitude too
 *   small.
 * - Spot/margin: the opposite — `vol` is base, `volCcy` is **quote-
 *   denominated** (column 8, volCcyQuote, is also quote). Taking volCcy here
 *   like derivatives would draw a BTC spot bar's volume as "turnover (USDT)",
 *   five orders of magnitude larger than the real base volume.
 *
 * Hence the split by marketType. The caller (rest.getCandles) already knows
 * ref.marketType; the default is the derivatives basis (the only existing
 * caller is the perp chart).
 */
export function mapOkxCandle(
  raw: OkxCandleRaw,
  marketType: MarketType = 'perp',
): Candle | null {
  const [ts, open, high, low, close, vol, volCcy] = raw;
  if (!ts || !open || !high || !low || !close) return null;
  // Spot/margin base volume is in the vol column; derivatives in volCcy
  const baseVolume = marketType === 'spot' ? (vol ?? volCcy) : (volCcy ?? vol);
  return {
    ts: Number(ts),
    open,
    high,
    low,
    close,
    volume: baseVolume ?? '0',
  };
}

/**
 * Mark / index price candle row (`/market/{mark-price,index}-candles` and
 * the history variants, WS `{mark-price,index}-candle*`) → unified Candle
 * (#1054). The row is `[ts, o, h, l, c, confirm]` with **no volume column**:
 * column 6 is whether the candle is complete, so mapping it with
 * mapOkxCandle would take confirm's "0"/"1" as volume (derivatives fall back
 * to vol when the volCcy column is missing). Mark / index price have no
 * volume by nature; volume is always '0'.
 */
export function mapOkxReferenceCandle(raw: OkxCandleRaw): Candle | null {
  const [ts, open, high, low, close] = raw;
  if (!ts || !open || !high || !low || !close) return null;
  return { ts: Number(ts), open, high, low, close, volume: '0' };
}

/**
 * Decimal string multiplication (contracts ↔ base quantity: `sz × ctVal`).
 *
 * This used to be `toFixed(12)` with trailing zeros stripped, commented as
 * "trims float tails", but it trimmed none: `8.03 × 1000` printed as
 * `8029.999999999999`, `16.1 × 1000` as `16100.000000000002` (#399) —
 * every order quantity of contracts with ctVal 10 / 100 / 1000 (DOGE and
 * the like) carried a tail, synced all the way into orders.quantity /
 * filled_quantity.
 *
 * The exact product of two decimal strings has at most "sum of both sides'
 * decimal places" decimals; running formatDecimal at that many places (then
 * capping at 15 significant digits) comes out clean.
 */
export function mulDecimal(a: string, b: string): string {
  const r = Number(a) * Number(b);
  if (!Number.isFinite(r)) return '0';
  const dp = (s: string) => {
    const i = s.indexOf('.');
    // Exponential form ('1e-5') can't be counted; fall back to the price
    // precision cap
    return /e/i.test(s) ? PRICE_DP : i < 0 ? 0 : s.length - i - 1;
  };
  return formatDecimal(r, Math.min(dp(a.trim()) + dp(b.trim()), 20));
}
