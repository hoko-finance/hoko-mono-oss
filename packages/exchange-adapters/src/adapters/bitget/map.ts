import type {
  Candle,
  CandleInterval,
  FundingRate,
  InstrumentMeta,
  InstrumentRef,
  OrderBook,
  Ticker,
} from '@hoko/schemas';

/**
 * Bitget field mapping: pure functions, no IO.
 * Bitget native symbol: perp BTCUSDT (no separator), but USDC perps are
 * BTCPERP (#2194, see USDC_PERP_SUFFIX); category distinguishes product type
 * and margin currency (USDT-FUTURES / USDC-FUTURES / COIN-FUTURES).
 * Unified symbol: perp BTC-USDT-PERP.
 *
 * Only the USDT-margined linear family (USDT/USDC) is wired so far:
 * coin-margined (COIN-FUTURES) symbols look like BTCUSD, with no settlement
 * currency encoded in the quote, so the mapping would be distorted; extend
 * the check here before wiring it.
 */

/** Unified perp symbol → Bitget category (USDT-margined / USDC-margined) */
export function perpSymbolToBitgetCategory(symbol: string): string {
  const quote = symbol.split('-')[1] ?? '';
  return `${quote}-FUTURES`;
}

/**
 * Bitget names its USDC-margined perpetuals `BASE` + `PERP` (BTCPERP,
 * ETHPERP), not `BASE` + `USDC` the way USDT ones are `BASE` + `USDT`
 * (#2194). Measured 2026-12-10 on `/api/v3/market/instruments?category=
 * USDC-FUTURES`: all 50 instruments are exactly `baseCoin + 'PERP'`, and
 * `BTCUSDC` answers 25100 "does not exist". The docs mirror never spells the
 * rule out, which is how the naive `BASE+QUOTE` mapping survived.
 */
const USDC_PERP_SUFFIX = 'PERP';

/**
 * Unified perp symbol → Bitget symbol: BTC-USDT-PERP → BTCUSDT,
 * BTC-USDC-PERP → BTCPERP (see USDC_PERP_SUFFIX)
 */
export function perpSymbolToBitget(symbol: string): string {
  const [base, quote] = symbol.split('-');
  if (!base || !quote) throw new Error(`invalid perp symbol: ${symbol}`);
  return quote === 'USDC' ? `${base}${USDC_PERP_SUFFIX}` : `${base}${quote}`;
}

/**
 * Bitget symbol (BTCUSDT) → unified perp symbol. The quote is derived from
 * category (USDT-FUTURES → USDT): the symbol itself has no separator, so
 * instruments whose base contains digits, like 1000SATSUSDT, come out right
 * only by stripping the suffix.
 */
/**
 * Normalize category to uppercase.
 *
 * The official docs write category in **lowercase** on the strategy-order
 * endpoints (`usdt-futures`; see the two list endpoints and history's
 * response table in `references/trade-strategy.md`), uppercase everywhere
 * else; in testing it currently comes back uppercase. But every `-FUTURES`
 * check below is case-sensitive, and should upstream flip to lowercase, the
 * symptom is **silent emptying** — the plan-order and position protection
 * leg lists go entirely empty, the panel shows "this position has no
 * stop-loss", the user places another, and the same position ends up with
 * two. So normalize to uppercase at the boundary rather than bet on
 * upstream's casing.
 */
export function normalizeBitgetCategory(
  category: string | null | undefined,
): string {
  return (category ?? 'USDT-FUTURES').toUpperCase();
}

export function bitgetSymbolToPerp(symbol: string, category: string): string {
  const quote = normalizeBitgetCategory(category).split('-')[0] ?? 'USDT';
  // USDC perps end in PERP, not USDC (#2194). Before this, BTCPERP under
  // USDC-FUTURES came out as the nonsense BTCPERP-USDC-PERP — e.g. a USDC
  // position the user opened in Bitget's own app, arriving on the private
  // position push. A `…USDC` name is still stripped as before, should one
  // ever show up
  const suffix =
    quote === 'USDC' && symbol.endsWith(USDC_PERP_SUFFIX)
      ? USDC_PERP_SUFFIX
      : quote;
  const base = symbol.endsWith(suffix)
    ? symbol.slice(0, -suffix.length)
    : symbol;
  if (!base) throw new Error(`invalid bitget symbol: ${symbol} (${category})`);
  return `${base}-${quote}-PERP`;
}

export function bitgetPerpRef(symbol: string, category: string): InstrumentRef {
  return {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: bitgetSymbolToPerp(symbol, category),
  };
}

// ---------- REST responses → unified model ----------

/**
 * Fields of interest from GET /api/v3/market/instruments
 * (category=USDT-FUTURES)
 */
export interface BitgetInstrumentRaw {
  symbol: string;
  /** Price decimal places (fallback source when priceMultiplier is missing) */
  pricePrecision?: string | null;
  /** Price step (order prices must be integer multiples of it) */
  priceMultiplier?: string | null;
  quantityPrecision?: string | null;
  /** Size step (in base) */
  quantityMultiplier?: string | null;
  /** Minimum order size (in base) */
  minOrderQty?: string | null;
  maxLeverage?: string | null;
  /**
   * Price band for limits: how far past the reference price a buy / sell
   * limit may go (fraction, e.g. "0.05")
   */
  buyLimitPriceRatio?: string | null;
  sellLimitPriceRatio?: string | null;
  /** perpetual | delivery */
  type?: string | null;
  /** online | offline | limit_open | ... */
  status?: string | null;
}

/** Decimal places → step (pricePrecision=2 → 0.01); invalid input → '0' */
function precisionToStep(precision: string | null | undefined): string {
  const p = Number(precision);
  if (!Number.isInteger(p) || p < 0 || p > 12) return '0';
  return p === 0 ? '1' : `0.${'0'.repeat(p - 1)}1`;
}

/**
 * Step field: prefer the explicit multiplier, fall back to deriving from
 * precision
 */
function stepOf(
  multiplier: string | null | undefined,
  precision: string | null | undefined,
): string {
  return multiplier && Number(multiplier) > 0
    ? multiplier
    : precisionToStep(precision);
}

function mapBitgetStatus(
  status: string | null | undefined,
): InstrumentMeta['status'] {
  if (status === 'online') return 'live';
  if (status === 'offline') return 'delisted';
  // limit_open / gray / maintain etc. are all treated as suspended
  // (fail-closed)
  return 'suspended';
}

/**
 * Perp instrument metadata. Delivery (futures) contracts return null and are
 * dropped by the caller
 */
export function mapBitgetInstrument(
  raw: BitgetInstrumentRaw,
  category: string,
): InstrumentMeta | null {
  if (raw.type && raw.type !== 'perpetual') return null;
  const ref = bitgetPerpRef(raw.symbol, category);
  const [base, quote] = ref.symbol.split('-');
  const band = priceBandOf(raw);
  return {
    ref,
    rawSymbol: raw.symbol,
    base: base ?? '',
    quote: quote ?? '',
    settle: quote ?? '',
    status: mapBitgetStatus(raw.status),
    tickSize: stepOf(raw.priceMultiplier, raw.pricePrecision),
    lotSize: stepOf(raw.quantityMultiplier, raw.quantityPrecision),
    minTradeSize: raw.minOrderQty ?? '0',
    // Bitget contract quantities are in base (not contracts); multiplier is
    // always 1
    contractMultiplier: '1',
    perp: {
      inverse: false,
      maxLeverage: Number(raw.maxLeverage ?? 0) || 0,
      ...(band ? { priceBand: band } : {}),
    },
  };
}

/**
 * Both ratios or neither: half a band would let the other side through
 * unchecked while looking checked
 */
function priceBandOf(
  raw: BitgetInstrumentRaw,
): { buy: number; sell: number } | undefined {
  const buy = Number(raw.buyLimitPriceRatio);
  const sell = Number(raw.sellLimitPriceRatio);
  return buy > 0 && sell > 0 && sell < 1 ? { buy, sell } : undefined;
}

/**
 * Instrument ratio band → absolute price band (#1497).
 *
 * `market-data.md#get-instruments`: `buyLimitPriceRatio` caps a buy at
 * `ref × (1 + buy)`, `sellLimitPriceRatio` floors a sell at
 * `ref × (1 − sell)`, where ref is the "market price" (市场价格). Bitget's
 * own vocabulary uses that name for the last price as opposed to the mark
 * (`tpTriggerBy: market | mark`), but which one the order check uses is not
 * stated and not measured, so this takes the **tighter** edge of the two:
 * the result holds under either reading, and clamping to it only ever
 * gives up a sliver more concession. Out-of-band orders are rejected with
 * 25205 / 25206 (`error-codes-rest.md`). A plan order's band is measured
 * against its trigger price instead (schemas `perp.priceBand`); this is for
 * plain limit orders.
 *
 * No usable reference price = no band (callers treat empty as unconstrained).
 */
export function bitgetPriceLimitOf(
  band: { buy: number; sell: number },
  refs: ReadonlyArray<string | undefined>,
): { maxBuy?: string; minSell?: string } {
  const px = refs.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (px.length === 0) return {};
  return {
    maxBuy: bandEdgeStr(Math.min(...px) * (1 + band.buy)),
    minSell: bandEdgeStr(Math.max(...px) * (1 - band.sell)),
  };
}

/**
 * 12 significant digits, never scientific notation (the decimal schema
 * rejects it; low-priced perps sit far below 1). Dropping float noise here
 * matters because the caller rounds to tick afterwards: `105000.00000001`
 * floored would lose a whole tick of the band.
 */
function bandEdgeStr(n: number): string {
  return Number(n.toPrecision(12))
    .toFixed(12)
    .replace(/0+$/, '')
    .replace(/\.$/, '');
}

/** Fields of interest from GET /api/v3/market/tickers */
export interface BitgetTickerRaw {
  symbol: string;
  lastPrice?: string | null;
  bid1Price?: string | null;
  ask1Price?: string | null;
  openPrice24h?: string | null;
  highPrice24h?: string | null;
  lowPrice24h?: string | null;
  /** 24h volume (in base) */
  volume24h?: string | null;
  /** 24h turnover (in quote, given directly by upstream) */
  turnover24h?: string | null;
  /** Open interest (in base) */
  openInterest?: string | null;
  markPrice?: string | null;
  indexPrice?: string | null;
  fundingRate?: string | null;
  ts?: string | null;
}

export function mapBitgetTicker(
  raw: BitgetTickerRaw,
  ref: InstrumentRef,
): Ticker {
  const last = Number(raw.lastPrice);
  const open = Number(raw.openPrice24h);
  const changePct =
    open > 0 && Number.isFinite(last)
      ? (((last - open) / open) * 100).toFixed(2)
      : '0';
  const ts = Number(raw.ts) || Date.now();
  return {
    ref,
    last: raw.lastPrice || '0',
    bid: raw.bid1Price || '0',
    ask: raw.ask1Price || '0',
    ...(raw.markPrice ? { markPrice: raw.markPrice } : {}),
    ...(raw.indexPrice ? { indexPrice: raw.indexPrice } : {}),
    // The index price arrives **in the same frame** as the last price (the
    // ticker channel pushes the full set at once), so the index time is this
    // frame's time. On OKX it is merged in from another channel with
    // different timing, which is why this field is needed.
    ...(raw.indexPrice ? { indexTs: ts } : {}),
    ...(raw.openPrice24h ? { open24h: raw.openPrice24h } : {}),
    ...(raw.highPrice24h ? { high24h: raw.highPrice24h } : {}),
    ...(raw.lowPrice24h ? { low24h: raw.lowPrice24h } : {}),
    volume24h: raw.volume24h || '0',
    // Bitget's ticker gives turnover and open interest directly (OKX needs
    // separate endpoints for both); unset when empty/missing: 0 would read as
    // "no trades today"
    ...(raw.turnover24h ? { turnover24h: raw.turnover24h } : {}),
    ...(raw.openInterest ? { openInterest: raw.openInterest } : {}),
    change24hPct: changePct,
    ts,
  };
}

/**
 * GET /api/v3/market/orderbook: a = asks (ascending), b = bids (descending),
 * elements [price, size]
 */
export interface BitgetOrderBookRaw {
  a?: [string | number, string | number][] | null;
  b?: [string | number, string | number][] | null;
  ts?: string | null;
}

export function mapBitgetOrderBook(
  raw: BitgetOrderBookRaw,
  ref: InstrumentRef,
): OrderBook {
  const level = (l: [string | number, string | number]): [string, string] => [
    String(l[0]),
    String(l[1]),
  ];
  return {
    ref,
    bids: (raw.b ?? []).map(level),
    asks: (raw.a ?? []).map(level),
    ts: Number(raw.ts) || Date.now(),
  };
}

/**
 * Funding rate: the rate comes from the ticker (fundingRate), next settlement
 * time and interval from GET /api/v3/market/current-fund-rate (fields
 * nextUpdate / fundingRateInterval). When that object is unavailable,
 * nextFundingTs reports 0 and the interval falls back to 8h (the UI just
 * degrades to not showing the countdown).
 */
export interface BitgetFundingTimeRaw {
  symbol?: string | null;
  /** Next settlement time (ms timestamp) */
  nextUpdate?: string | null;
  /** Settlement interval (hours, e.g. 1/2/4/8) */
  fundingRateInterval?: string | null;
}

export function mapBitgetFundingRate(
  rate: string,
  time: BitgetFundingTimeRaw | undefined,
  ref: InstrumentRef,
): FundingRate {
  const next = Number(time?.nextUpdate ?? 0);
  const interval = Number(time?.fundingRateInterval ?? 8);
  return {
    ref,
    rate: rate || '0',
    nextFundingTs: Number.isFinite(next) && next > 0 ? next : 0,
    intervalHours: Number.isFinite(interval) && interval > 0 ? interval : 8,
  };
}

/**
 * Unified interval → Bitget v3 `interval`. The spelling happens to match
 * OKX's (lowercase m for minutes, uppercase H for hours, 1D daily), but an
 * explicit table is still kept: if either exchange changes its basis, the
 * other isn't dragged along.
 */
const BITGET_INTERVAL: Record<CandleInterval, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1H': '1H',
  '4H': '4H',
  '1D': '1D',
};

export function candleIntervalToBitget(interval: CandleInterval): string {
  return BITGET_INTERVAL[interval];
}

/**
 * One row of GET /api/v3/market/candles:
 * [ts, o, h, l, c, vol(base), turnover(quote)]
 */
export type BitgetCandleRaw = string[];

/**
 * Bitget candle row → unified Candle (volume already in base, no contract
 * conversion)
 */
export function mapBitgetCandle(raw: BitgetCandleRaw): Candle | null {
  const [ts, open, high, low, close, volume] = raw;
  if (!ts || !open || !high || !low || !close) return null;
  return { ts: Number(ts), open, high, low, close, volume: volume ?? '0' };
}

/**
 * WS `kline` push row → unified Candle (#601). **Shaped differently** from
 * the REST one: REST is an array, WS an object `{start, open, high, low,
 * close, volume, turnover}` (official docs websocket-public, "K线"
 * (candlestick) section); volume likewise in base.
 */
export function mapBitgetWsCandle(row: Record<string, unknown>): Candle | null {
  const s = (k: string) =>
    typeof row[k] === 'string' ? (row[k] as string) : '';
  const ts = Number(s('start'));
  const open = s('open');
  const high = s('high');
  const low = s('low');
  const close = s('close');
  if (!Number.isFinite(ts) || ts <= 0 || !open || !high || !low || !close) {
    return null;
  }
  return { ts, open, high, low, close, volume: s('volume') || '0' };
}

// ---------- WebSocket ----------

/**
 * Unified perp symbol → WS subscription `instType`.
 *
 * ⚠️ **Different literals from REST's category; not interchangeable**: REST
 * v3 uses uppercase `USDT-FUTURES`, WS lowercase `usdt-futures`. Mixing them
 * doesn't error in your face — WS returns
 * `{"event":"error","code":30001,"msg":"... doesn't exist"}` and then quietly
 * pushes nothing.
 */
export function perpSymbolToBitgetInstType(symbol: string): string {
  return perpSymbolToBitgetCategory(symbol).toLowerCase();
}

/**
 * One frame of the `books` channel (`books1`/`books5` are pure snapshots of
 * the same shape, without maxdepth). a = asks (ascending), b = bids
 * (descending), elements [price, size]; **size "0" means delete that
 * level**.
 */
export interface BitgetBookFrame {
  a?: [string, string][] | null;
  b?: [string, string][] | null;
  /** This frame's sequence number */
  seq?: number | string | null;
  /** Previous frame's sequence number; always 0 for snapshots */
  pseq?: number | string | null;
  ts?: string | number | null;
}

/**
 * Local book: `books` is "a first frame with a full 1000-level snapshot +
 * subsequent deltas", so getting N levels requires maintaining the full
 * state ourselves — after a level is deleted, the next level that fills in
 * exists only in the local book.
 *
 * Levels are keyed by **the exchange's verbatim price string**: the price
 * string in a delete frame matches the one at insertion exactly (keys of
 * one book are generated by the exchange itself), whereas converting to a
 * number and back can rewrite the format ("2446.060" → "2446.06") and fail
 * to match.
 */
export interface BitgetBookState {
  bids: Map<string, string>;
  asks: Map<string, string>;
  /**
   * Sequence number of the latest applied frame; undefined = no snapshot
   * yet.
   *
   * **bigint rather than number**: Bitget's `seq` is 19 decimal digits
   * (e.g. `1304314508780744705`), above `Number.MAX_SAFE_INTEGER`. Converted
   * to double, adjacent sequence numbers round to the same value, making
   * the `pseq !== seq` break check meaningless (it only misses, never
   * misfires — but missing is its only purpose).
   */
  seq?: bigint;
  /**
   * Just took a snapshot, no delta yet: the first delta is checked by range
   * (see applyBitgetBookFrame)
   */
  fresh?: boolean;
  ts: number;
}

export function createBitgetBookState(): BitgetBookState {
  return { bids: new Map(), asks: new Map(), ts: 0 };
}

/** 19-digit sequence string → bigint; invalid values return undefined */
function seqOf(v: string | number | undefined | null): bigint | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  try {
    return BigInt(typeof v === 'number' ? Math.trunc(v) : v.trim());
  } catch {
    return undefined;
  }
}

/**
 * Apply one frame. The return value is the caller's branch:
 * - `applied`: state advanced; a new book can be emitted;
 * - `gap`: sequence chain broken (pseq doesn't match the local seq, or a
 *   delta arrived before the snapshot) — the local book can no longer be
 *   trusted, and the caller must unsubscribe and resubscribe for a fresh
 *   snapshot. **Just ignoring this frame won't do**: the missed deltas may
 *   contain deletes, and every subsequent emit would carry a level that no
 *   longer exists — and it happens to sit near the best price.
 */
export function applyBitgetBookFrame(
  state: BitgetBookState,
  action: string | undefined,
  frame: BitgetBookFrame,
): 'applied' | 'gap' {
  const seq = seqOf(frame.seq);
  if (seq === undefined) return 'gap';

  if (action === 'snapshot') {
    state.bids.clear();
    state.asks.clear();
    state.fresh = true;
  } else {
    const prev = state.seq;
    if (prev === undefined) return 'gap'; // Delta arrived before the snapshot
    const pseq = seqOf(frame.pseq);
    if (pseq === undefined) return 'gap';
    /**
     * **The first delta after a snapshot is checked by range; only after that
     * is it strict equality** (audit 2026-09-09 M-B5).
     *
     * The docs (`websocket-public.md`, depth channels) give two different
     * rules:
     * - "the seq of the previous update message always equals the pseq of
     *   the next one" — equality between deltas;
     * - "for the first update after receiving the snapshot, the snapshot's
     *   seq falls within the update's `[pseq, seq]` range" — a **range**
     *   between the snapshot and the first delta.
     *
     * Both used to be checked by equality, so `pseq < snapSeq <= seq`, which
     * the docs explicitly allow, was judged a break → unsubscribe and
     * resubscribe → each round eating into the "240/hour/connection"
     * subscription quota, looping until the book went silent.
     */
    const ok = state.fresh ? pseq <= prev && prev <= seq : pseq === prev;
    if (!ok) return 'gap';
    state.fresh = false;
  }

  applySide(state.bids, frame.b);
  applySide(state.asks, frame.a);
  state.seq = seq;
  state.ts = Number(frame.ts) || Date.now();
  return 'applied';
}

function applySide(
  side: Map<string, string>,
  levels: [string, string][] | null | undefined,
): void {
  for (const [price, size] of levels ?? []) {
    if (price === undefined || size === undefined) continue;
    // Size 0 is a delete (not "a level with 0 resting")
    if (Number(size) === 0) side.delete(price);
    else side.set(price, size);
  }
}

/**
 * Local book → the top depth levels of a unified OrderBook (bids descending,
 * asks ascending, sorted numerically, not as strings)
 */
export function bitgetBookTop(
  state: BitgetBookState,
  ref: InstrumentRef,
  depth: number,
): OrderBook {
  return {
    ref,
    bids: sortedTop(state.bids, depth, (x, y) => y - x),
    asks: sortedTop(state.asks, depth, (x, y) => x - y),
    ts: state.ts || Date.now(),
  };
}

function sortedTop(
  side: Map<string, string>,
  depth: number,
  cmp: (a: number, b: number) => number,
): [string, string][] {
  return [...side.entries()]
    .sort(([a], [b]) => cmp(Number(a), Number(b)))
    .slice(0, depth);
}
