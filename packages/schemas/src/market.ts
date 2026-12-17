import { z } from 'zod';
import { decimal, timestampMs } from './common';
import {
  type ExchangeId,
  exchangeId,
  instrumentRef,
  optionSettle,
  optionUnderlying,
} from './exchange';

/**
 * Market snapshot. Everything except last/bid/ask/volume24h/change24hPct is
 * optional: these fields differ by exchange (OKX's ticker lacks turnover,
 * index price and open interest, needing two other endpoints), and WS ticker
 * frames carry only some of them — marking them required would force
 * adapters to pass off 0 as "none", while 0 in market data is an assertion
 * ("open interest is zero"). If unavailable, omit it; the display shows —.
 */
export const ticker = z.object({
  ref: instrumentRef,
  last: decimal,
  bid: decimal,
  ask: decimal,
  markPrice: decimal.optional(),
  /**
   * The **real** last trade price — **omitted** when upstream can't provide
   * one (the contract has never traded).
   *
   * Why not use `last` directly: that field already has fallbacks in the
   * adapter, and using it as "last trade price" would silently switch tracks.
   * - Deribit: `last = last_price ?? mark_price` (`last_price` is null for
   *   never-traded contracts), so a leg judged by "option last price" would
   *   actually be judged by mark price;
   * - OKX: mark-price frames are sent as backfill when there's no tickers base
   *   frame, with `last` set to `'0'`, and consumers take "markPrice first" —
   *   within one push stream `last` is sometimes the trade price and sometimes
   *   a placeholder.
   *
   * Both fallbacks are right for the market panel (there's a number to show)
   * and wrong for **trigger decisions**. So this field was added solely for
   * engine's `premium_last` trigger source (Discussion #294), with `last`
   * left as is for other consumers. Omitted means "no trade price available":
   * the reader skips this round, without fallback.
   *
   * Note it **isn't guaranteed fresh**: "no new push" means "value still
   * current" for bid/ask, but only "no new trade" for the trade price — on
   * illiquid strikes this may be a trade from hours ago. Choosing this source
   * means choosing this cost (spelled out in the dropdown's ⓘ), which is why
   * both the default and the recommendation are mark price.
   */
  lastTradePrice: decimal.optional(),
  indexPrice: decimal.optional(),
  /**
   * The index price's **own** update time. `ts` doesn't vouch for it: OKX's
   * index price comes from the separate `index-tickers` channel (pushed every
   * 100ms on change, once a minute otherwise); once merged with
   * `tickers`/`mark-price` into one Ticker, the object stays "fresh" as long
   * as the latter two keep pushing, while its indexPrice may be a minute old.
   * Whoever uses the index price for trigger decisions (engine's index source)
   * gates freshness on this field.
   *
   * Upstreams that carry the index price in the same frame (Bitget's ticker
   * channel) set it equal to `ts`.
   */
  indexTs: timestampMs.optional(),
  /**
   * 24h open price: the only source of the change **amount** (deriving it
   * from pct would amplify upstream rounding)
   */
  open24h: decimal.optional(),
  high24h: decimal.optional(),
  low24h: decimal.optional(),
  /** 24h volume (in base) */
  volume24h: decimal,
  /**
   * 24h turnover (in quote). Only present when upstream **gives it directly**
   * (Bitget does, OKX doesn't): "volume × last price" is an approximation
   * (a day's trades span many prices), and using that approximation is the
   * display side's choice; it shouldn't masquerade as upstream data here.
   */
  turnover24h: decimal.optional(),
  /**
   * Contract open interest (in base; converting to quote is the display
   * side's job, multiplying by mark price)
   */
  openInterest: decimal.optional(),
  change24hPct: decimal,
  ts: timestampMs,
});
export type Ticker = z.infer<typeof ticker>;

const priceLevel = z.tuple([decimal, decimal]); // [price, size]

export const orderBook = z.object({
  ref: instrumentRef,
  bids: z.array(priceLevel),
  asks: z.array(priceLevel),
  ts: timestampMs,
});
export type OrderBook = z.infer<typeof orderBook>;

export const fundingRate = z.object({
  ref: instrumentRef,
  /**
   * Rate for the next settlement (a **predicted value** on OKX, may change at
   * settlement). Positive = longs pay shorts
   */
  rate: decimal,
  nextFundingTs: timestampMs,
  intervalHours: z.number(),
  /**
   * The rate actually used at the last settlement (OKX `settFundingRate`).
   * Comparing with rate shows whether it "turned negative / positive" (the
   * funding rate rule of today's opportunities, #220). Exchanges without it
   * leave it empty
   */
  lastSettledRate: decimal.optional(),
});
export type FundingRate = z.infer<typeof fundingRate>;

/**
 * Candle intervals. Only the ones **all exchanges have**: each exchange
 * writes its bar parameter differently (OKX `1H`, Bitget `1H`, Deribit in
 * minutes), mapped in each adapter, and only this set of literals is
 * exposed — otherwise the frontend would build interval strings per
 * exchange branch.
 */
export const candleInterval = z.enum(['1m', '5m', '15m', '1H', '4H', '1D']);
export type CandleInterval = z.infer<typeof candleInterval>;

/**
 * Duration (ms) of one candle per interval. Only for fixed-length intervals
 * — all six current ones are; when weekly/monthly (months vary in length) are
 * added this table no longer holds, so don't just stuff an approximation in.
 */
export const candleIntervalMs: Record<CandleInterval, number> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1H': 60 * 60_000,
  '4H': 4 * 60 * 60_000,
  '1D': 24 * 60 * 60_000,
};

export function isCandleInterval(x: string): x is CandleInterval {
  return (candleInterval.options as readonly string[]).includes(x);
}

/**
 * Every interval an exchange endpoint can be asked for directly — a superset
 * of `candleInterval`. The perp side (routes, WS fanout, the basic chart's
 * derived intervals) stays on the six; the option chart requests whatever
 * its exchange documents (`optionCandleIntervals`) instead of deriving,
 * because OKX and Deribit serve these natively for options.
 *
 * Canonical spelling matches the web chart's (`lib/vela/timeframes.ts`):
 * `m` minute, `H` hour, `D` day, `W` week, `M` month.
 */
export const chartInterval = z.enum([
  '1m',
  '3m',
  '5m',
  '10m',
  '15m',
  '30m',
  '1H',
  '2H',
  '3H',
  '4H',
  '6H',
  '12H',
  '1D',
  '2D',
  '3D',
  '1W',
  '1M',
  '3M',
]);
export type ChartInterval = z.infer<typeof chartInterval>;
export function isChartInterval(x: string): x is ChartInterval {
  return (chartInterval.options as readonly string[]).includes(x);
}

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
/**
 * Interval → duration (ms). Months are **approximate** (31 / 92 days): used
 * for span estimates and cache freshness bounds, never to compute an open
 * time — exchanges' month bars follow the calendar
 */
export const chartIntervalMs: Record<ChartInterval, number> = {
  '1m': MIN_MS,
  '3m': 3 * MIN_MS,
  '5m': 5 * MIN_MS,
  '10m': 10 * MIN_MS,
  '15m': 15 * MIN_MS,
  '30m': 30 * MIN_MS,
  '1H': 60 * MIN_MS,
  '2H': 120 * MIN_MS,
  '3H': 180 * MIN_MS,
  '4H': 240 * MIN_MS,
  '6H': 360 * MIN_MS,
  '12H': 720 * MIN_MS,
  '1D': DAY_MS,
  '2D': 2 * DAY_MS,
  '3D': 3 * DAY_MS,
  '1W': 7 * DAY_MS,
  '1M': 31 * DAY_MS,
  '3M': 92 * DAY_MS,
};

/**
 * One candle. ts is **the candle's open time** (same basis across
 * exchanges), which the chart positions by; volume is in base (contracts →
 * base conversion is done in the adapter).
 */
export const candle = z.object({
  ts: timestampMs,
  open: decimal,
  high: decimal,
  low: decimal,
  close: decimal,
  volume: decimal,
});
export type Candle = z.infer<typeof candle>;

/**
 * RTH daily bars of a TradFi perp (#1927): `GET /perps/candles/rth-daily`.
 * Each bar sits at its regular session's first open; the last one (no
 * `before`) may be today's open session. `backfilling` = the api is still
 * building older days from 15m history: the bars are the contiguous stretch
 * back from the newest day it has, ask again later; `genesis` = nothing older
 * exists at the exchange (the chart's "no more history").
 */
export const rthDailyCandles = z.object({
  bars: z.array(candle),
  backfilling: z.boolean(),
  genesis: z.boolean(),
});
export type RthDailyCandles = z.infer<typeof rthDailyCandles>;

/**
 * Candle price basis (#1054): `last` = trade price (default, each exchange's
 * regular candles), `mark` = mark price, `index` = index price. Mark / index
 * candles help when watching TP/SL triggers (trigger sources can be either
 * of these prices).
 */
export const candlePriceType = z.enum(['last', 'mark', 'index']);
export type CandlePriceType = z.infer<typeof candlePriceType>;
/**
 * The two besides trade price (what the adapter's getReferenceCandles
 * fetches)
 */
export type ReferenceCandleType = Exclude<CandlePriceType, 'last'>;

/**
 * Exchanges with mark / index candles (probed 2026-10-16, conclusions in PR
 * #1071 / #1072: both exchanges have both, on the same basis). api rejects
 * unsupported requests by it and web decides which dropdown options appear
 * by it — one table for both; whether the adapter implements
 * `getReferenceCandles` is aligned with this table by exchange-adapters'
 * tests. Deribit's contract candles aren't wired yet (getCandles: TODO).
 */
export const REFERENCE_CANDLE_EXCHANGES = [
  'okx',
  'bitget',
] as const satisfies readonly ExchangeId[];
export function supportsCandlePriceType(
  exchange: ExchangeId,
  type: CandlePriceType,
): boolean {
  return (
    type === 'last' ||
    (REFERENCE_CANDLE_EXCHANGES as readonly ExchangeId[]).includes(exchange)
  );
}

/**
 * Price basis of an **option contract's own** candles (#1369, the pro options
 * "K 线" tab). No `index`: an option's index is the underlying's, which is a
 * different chart, not this contract's price.
 */
export const optionCandlePriceType = z.enum(['last', 'mark']);
export type OptionCandlePriceType = z.infer<typeof optionCandlePriceType>;

/**
 * Exchanges with option **mark-price** candles (measured 2026-11-04, #1369):
 * OKX has `mark-price-candles` for option instIds. Deribit doesn't —
 * `get_mark_price_history` keeps only ~5 minutes of points and only for the
 * options in its vol index — so Deribit options chart trade price only. api
 * rejects by this table and web lists the dropdown from it; the adapters'
 * tests align it with `getReferenceCandles`.
 */
export const OPTION_MARK_CANDLE_EXCHANGES = [
  'okx',
] as const satisfies readonly ExchangeId[];
export function supportsOptionCandlePriceType(
  exchange: ExchangeId,
  type: OptionCandlePriceType,
): boolean {
  return (
    type === 'last' ||
    (OPTION_MARK_CANDLE_EXCHANGES as readonly ExchangeId[]).includes(exchange)
  );
}

/**
 * Option candle intervals per exchange and price basis, as each API
 * documents them (there is no endpoint that lists them; checked 2026-11-05
 * against the mirrored docs):
 *
 * - OKX `market/candles` `bar`: 1m 3m 5m 15m 30m 1H 2H 4H, and 6H 12H 1D 2D
 *   3D 1W 1M 3M opening at UTC+8 (the default tier, like our 1D).
 *   `market/mark-price-candles` has the same list **without 2D / 3D**, and
 *   the mark list also drops **3M**: paging further back (`before`) goes to
 *   `market/history-mark-price-candles`, whose `bar` stops at 1M (no 3M) —
 *   a 3M mark request with `before` passed the api's 400 gate and came back
 *   as an upstream 502. (The web chart leaves 3M out for a reason of its
 *   own, see option-timeframe-picker; this list is the api's gate.) The
 *   trade-price paging endpoint (`market/history-candles`) has 3M, so
 *   `last` keeps it.
 * - Deribit `get_tradingview_chart_data` `resolution`: 1 3 5 10 15 30 60 120
 *   180 360 720 1D — no 4H and nothing above a day. 4H stays as the adapter
 *   already serves it (1H merged four to one, see deribit/map.ts); no mark
 *   candles at all (`OPTION_MARK_CANDLE_EXCHANGES`).
 *
 * The api rejects anything outside this table (400) and the web picker lists
 * from it, so a stale stored interval can't reach an exchange that doesn't
 * have it. Exchanges not listed fall back to the six shared intervals.
 */
const OKX_OPTION_LAST = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1H',
  '2H',
  '4H',
  '6H',
  '12H',
  '1D',
  '2D',
  '3D',
  '1W',
  '1M',
  '3M',
] as const satisfies readonly ChartInterval[];
export const OPTION_CANDLE_INTERVALS: Partial<
  Record<
    ExchangeId,
    Partial<Record<OptionCandlePriceType, readonly ChartInterval[]>>
  >
> = {
  okx: {
    last: OKX_OPTION_LAST,
    mark: OKX_OPTION_LAST.filter((i) => i !== '2D' && i !== '3D' && i !== '3M'),
  },
  deribit: {
    last: [
      '1m',
      '3m',
      '5m',
      '10m',
      '15m',
      '30m',
      '1H',
      '2H',
      '3H',
      '4H',
      '6H',
      '12H',
      '1D',
    ],
  },
};

export function optionCandleIntervals(
  exchange: ExchangeId,
  type: OptionCandlePriceType,
): readonly ChartInterval[] {
  return OPTION_CANDLE_INTERVALS[exchange]?.[type] ?? candleInterval.options;
}

/**
 * Option quote: direct input of the simple-mode matching pipeline (liquidity
 * filter → delta screening)
 */
/**
 * One quote level. size (in base) is **optional**: some sources give price
 * without size (Deribit's REST chain `get_book_summary_by_currency` has no
 * best_bid/ask_amount). Missing means "unknown", and 0 must not be used as a
 * placeholder — when it was required Deribit could only fill '0', and pro
 * mode once misreported "将部分成交" (Will partially fill) on every order
 * because of it (#215, see askTopLots in options-pro.tsx). For depth, read
 * the order book.
 */
const quoteLevel = z.object({ price: decimal, size: decimal.optional() });

export const optionQuote = z.object({
  ref: instrumentRef,
  bid: quoteLevel.optional(),
  ask: quoteLevel.optional(),
  markPrice: decimal,
  markIv: decimal,
  greeks: z
    .object({ delta: decimal, gamma: decimal, vega: decimal, theta: decimal })
    .optional(),
  openInterest: decimal,
  volume24h: decimal,
  underlyingPrice: decimal,
  // Quote timestamp. Simple-mode matching does **not** filter freshness by it
  // (illiquid strikes' timestamps go long without updating and would wrongly
  // kill the whole chain; see the header comment of api lib/option-match.ts);
  // pro mode uses it to drop pushes older than the cache
  quoteTs: timestampMs,
  // —— Contract economics (budget feasibility: how many can be bought, the
  // minimum to buy) ——
  contractMultiplier: decimal.optional(), // base/contract (OKX 0.01, Deribit 1)
  minTradeSize: decimal.optional(), // minimum order size (in base)
  lotSize: decimal.optional(), // quantity step (in base)
});
export type OptionQuote = z.infer<typeof optionQuote>;

export const optionChain = z.object({
  exchange: exchangeId,
  underlying: optionUnderlying,
  /**
   * The quote basis is determined by settlement; check this field before
   * converting premium:
   * coin → the quote is "a fraction of the spot price"; × spot × contract
   *        multiplier gives USD per contract;
   * usd  → the quote is already USD; just × contract multiplier.
   */
  settle: optionSettle,
  expiryTs: timestampMs,
  quotes: z.array(optionQuote), // all strikes at this expiry (calls and puts)
});
export type OptionChain = z.infer<typeof optionChain>;
