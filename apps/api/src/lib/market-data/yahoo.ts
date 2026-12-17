import {
  type CandleInterval,
  candleIntervalMs,
  type MarketDataAssetClass,
} from '@hoko/schemas';
import YahooFinance from 'yahoo-finance2';
import { futuresRoot, pageWindowMs } from './massive';
import {
  type BarsRequest,
  type Candle,
  MarketDataError,
  type MarketDataQuote,
  type MarketDataSymbol,
  VENDOR_TIMEOUT_MS,
} from './types';

/**
 * Yahoo Finance as a source (#2318): every class, no key, through the
 * unofficial endpoints its own pages use — via `yahoo-finance2`, which keeps
 * the cookie + crumb handshake those endpoints want (measured 2026-12-15: a
 * bare request got 429 on the second call, the library's got through).
 *
 * What it is, and what the settings card tells the user before they switch
 * it on: no license (Yahoo's terms allow personal use only), no SLA (the
 * endpoints change and rate-limit without notice), called from the api's own
 * egress. Its answers aren't tied to any user's key, so they're cached across
 * users (service.ts) — fewer calls is the only lever on its rate limits.
 *
 * Measured with the library on 2026-12-15:
 * - Today's minute bars for ES=F / EURUSD=X / ^VIX / AAPL — intraday where
 *   Massive's free plan stops at the previous close.
 * - Minute bars reach back 30 days ("The requested range must be within the
 *   last 30 days"), 5m–30m 60 days, 60m 730 days, daily all of it.
 * - Hourly bars of US stocks and indices sit on the half hour (09:30, 10:30)
 *   from the open; futures and forex on the hour. Ours open on the hour like
 *   the other sources, so stocks' hours are built from 30m bars.
 * - Daily bars: stocks and indices stamped at the open (14:30 UTC), forex at
 *   London midnight. Ours are local midnight, like Alpaca's (the web moves
 *   them onto the session open itself, `dailyAtSessionOpen`).
 * - The newest intraday bar is stamped "now" (13:39:45), not on its interval.
 * - Unknown symbol: an Error "No data found, symbol may be delisted". No
 *   XAUUSD=X / XAGUSD=X (metals are futures there: GC=F / SI=F).
 */

const DAY = 86_400_000;

/** Our index tickers (massive.ts' INDICES) → Yahoo's */
const YAHOO_INDEX: Readonly<Record<string, string>> = {
  SPX: '^GSPC',
  NDX: '^NDX',
  COMP: '^IXIC',
  DJI: '^DJI',
  RUT: '^RUT',
  VIX: '^VIX',
};

/**
 * Forex pairs offered — a fixed list, majors first: Yahoo has no pair list
 * to ask, and every pair here answered `PAIR=X` (metals don't, see above)
 */
export const YAHOO_FX: readonly { pair: string; name: string }[] = [
  { pair: 'EURUSD', name: 'Euro / U.S. Dollar' },
  { pair: 'USDJPY', name: 'U.S. Dollar / Japanese Yen' },
  { pair: 'GBPUSD', name: 'British Pound / U.S. Dollar' },
  { pair: 'AUDUSD', name: 'Australian Dollar / U.S. Dollar' },
  { pair: 'USDCAD', name: 'U.S. Dollar / Canadian Dollar' },
  { pair: 'USDCHF', name: 'U.S. Dollar / Swiss Franc' },
  { pair: 'NZDUSD', name: 'New Zealand Dollar / U.S. Dollar' },
  { pair: 'EURJPY', name: 'Euro / Japanese Yen' },
  { pair: 'EURGBP', name: 'Euro / British Pound' },
  { pair: 'GBPJPY', name: 'British Pound / Japanese Yen' },
  { pair: 'EURCHF', name: 'Euro / Swiss Franc' },
  { pair: 'AUDJPY', name: 'Australian Dollar / Japanese Yen' },
  { pair: 'EURAUD', name: 'Euro / Australian Dollar' },
  { pair: 'USDCNH', name: 'U.S. Dollar / Chinese Yuan (offshore)' },
  { pair: 'USDHKD', name: 'U.S. Dollar / Hong Kong Dollar' },
  { pair: 'USDSGD', name: 'U.S. Dollar / Singapore Dollar' },
  { pair: 'USDKRW', name: 'U.S. Dollar / South Korean Won' },
  { pair: 'USDINR', name: 'U.S. Dollar / Indian Rupee' },
  { pair: 'USDMXN', name: 'U.S. Dollar / Mexican Peso' },
  { pair: 'USDTRY', name: 'U.S. Dollar / Turkish Lira' },
  { pair: 'USDZAR', name: 'U.S. Dollar / South African Rand' },
];

/** Our ticker → Yahoo's; null = a ticker of this class we don't offer */
export function yahooSymbol(
  cls: MarketDataAssetClass,
  ticker: string,
): string | null {
  if (cls === 'index') return YAHOO_INDEX[ticker] ?? null;
  if (cls === 'futures') {
    const root = futuresRoot(ticker);
    return root ? `${root}=F` : null;
  }
  if (cls === 'forex') {
    // Any pair, not only the listed ones: a window saved from Massive's
    // longer list (EURSEK) keeps working when the class moves to Yahoo. An
    // unknown pair is Yahoo's "No data found" → not_found. Metals aren't
    // pairs there (GC=F / SI=F)
    return /^[A-Z]{6}$/.test(ticker) && !/^X(AU|AG|PT|PD)/.test(ticker)
      ? `${ticker}=X`
      : null;
  }
  // Share classes: BRK.B is BRK-B there
  return ticker.replaceAll('.', '-');
}

// ───────────────────────────── client ─────────────────────────────

type YahooInterval = '1m' | '5m' | '15m' | '30m' | '60m' | '1d';

export interface YahooChartRow {
  date: Date;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
}

export interface YahooChart {
  meta: { exchangeTimezoneName?: string };
  quotes: YahooChartRow[];
}

export interface YahooQuoteRow {
  symbol: string;
  shortName?: string;
  longName?: string;
  regularMarketPrice?: number;
  regularMarketPreviousClose?: number;
  regularMarketTime?: Date;
}

export interface YahooSearchRow {
  symbol?: string;
  quoteType?: string;
  exchange?: string;
  shortname?: string;
  longname?: string;
}

/** What this file asks of Yahoo: the library behind it, a fake in tests */
export interface YahooClient {
  chart(
    symbol: string,
    q: {
      period1: Date;
      period2: Date;
      interval: YahooInterval;
      includePrePost: boolean;
    },
  ): Promise<YahooChart>;
  quote(symbols: string[]): Promise<YahooQuoteRow[]>;
  search(q: string): Promise<YahooSearchRow[]>;
}

/**
 * The library's notices and logs are muted: error telemetry hooks console
 * (`@hoko/telemetry`), and a survey notice or a validation dump would be
 * reported as an api error. Failures reach us as thrown errors anyway
 */
const quiet = () => {};

let shared: YahooClient | null = null;

/** One library instance per process: it holds the cookie and the crumb */
export function yahooClient(): YahooClient {
  if (shared) return shared;
  const yf = new YahooFinance({
    suppressNotices: ['yahooSurvey'],
    // Its default asks the npm registry for a newer version on errors
    versionCheck: false,
    logger: {
      info: quiet,
      warn: quiet,
      error: quiet,
      debug: quiet,
      dir: quiet,
    },
  });
  const opts = () => ({
    // Untyped results: a field Yahoo renames must not fail a whole chart on
    // the library's schema; this file reads the few it needs defensively
    validateResult: false as const,
    fetchOptions: { signal: AbortSignal.timeout(VENDOR_TIMEOUT_MS) },
  });
  shared = {
    chart: async (symbol, q) =>
      (await yf.chart(symbol, q, opts())) as unknown as YahooChart,
    quote: async (symbols) =>
      (await yf.quote(symbols, {}, opts())) as unknown as YahooQuoteRow[],
    search: async (q) =>
      (
        (await yf.search(q, { quotesCount: 20, newsCount: 0 }, opts())) as {
          quotes?: YahooSearchRow[];
        }
      ).quotes ?? [],
  };
  return shared;
}

/**
 * A library failure as ours. Its HTTP errors carry Yahoo's body as the
 * message ("Too Many Requests", "Edge: Too Many Requests"); an unknown
 * symbol is a plain Error. Nothing here is the plan's answer — there is no
 * plan — so never `plan_not_entitled`
 */
export function yahooFailure(err: unknown): MarketDataError {
  if (err instanceof MarketDataError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/too many requests|\b429\b/i.test(msg)) {
    return new MarketDataError('rate_limited', 'yahoo 429');
  }
  if (/no data found|delisted|not found/i.test(msg)) {
    return new MarketDataError('not_found', 'yahoo');
  }
  return new MarketDataError(
    'vendor_unreachable',
    err instanceof Error ? err.name : 'yahoo',
  );
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw yahooFailure(err);
  }
}

// ───────────────────────────── bars ─────────────────────────────

/** Classes trading round the clock on weekdays: their hours sit on the hour */
const ROUND_THE_CLOCK: ReadonlySet<MarketDataAssetClass> = new Set([
  'futures',
  'forex',
]);

/**
 * Which Yahoo interval builds ours, and how far back Yahoo serves it (a day
 * short of its stated limit: a start on the edge is refused outright)
 */
export function yahooPlan(
  cls: MarketDataAssetClass,
  interval: CandleInterval,
): { yahoo: YahooInterval; reachMs: number } {
  switch (interval) {
    case '1m':
      return { yahoo: '1m', reachMs: 29 * DAY };
    case '5m':
      return { yahoo: '5m', reachMs: 59 * DAY };
    case '15m':
      return { yahoo: '15m', reachMs: 59 * DAY };
    case '1H':
    case '4H':
      return ROUND_THE_CLOCK.has(cls)
        ? { yahoo: '60m', reachMs: 729 * DAY }
        : { yahoo: '30m', reachMs: 59 * DAY };
    case '1D':
      return { yahoo: '1d', reachMs: Number.POSITIVE_INFINITY };
  }
}

/** The zone's offset from UTC at `ts` (ms; New York in winter = −5h) */
export function zoneOffsetMs(timeZone: string, ts: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(ts));
  const get = (t: string) =>
    Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** Midnight of `ts`'s day in `timeZone`, as UTC ms */
export function localMidnight(timeZone: string, ts: number): number {
  const off = zoneOffsetMs(timeZone, ts);
  const day = Math.floor((ts + off) / DAY) * DAY;
  // The offset at midnight itself (a DST change can fall in between)
  return day - zoneOffsetMs(timeZone, day - off);
}

/**
 * A bar price as Yahoo means it: its chart rows are float32s widened to
 * float64 (354.05 arrives as 354.04998779296875, measured 2026-12-15), so
 * seven significant digits — float32's own — give the quoted price back
 */
export function barPrice(v: number): string {
  return String(Number(v.toPrecision(7)));
}

/**
 * Yahoo rows → our candles: rows without a price dropped (Yahoo pads
 * closed minutes with nulls), each stamped on its bucket of `bucketMs`
 * (intraday) or its local midnight (daily, `zone`), rows sharing a bucket
 * merged — how 30m / 60m become 1H / 4H, and how the newest row, stamped
 * "now", joins its interval
 */
export function toCandles(
  rows: readonly YahooChartRow[],
  bucket: { ms: number } | { zone: string },
): Candle[] {
  const out: Candle[] = [];
  for (const r of rows) {
    const { open, high, low, close } = r;
    if (open == null || high == null || low == null || close == null) continue;
    const t = r.date.getTime();
    const ts =
      'ms' in bucket
        ? Math.floor(t / bucket.ms) * bucket.ms
        : localMidnight(bucket.zone, t);
    const prev = out.at(-1);
    if (prev && prev.ts === ts) {
      prev.high = String(Math.max(Number(prev.high), Number(barPrice(high))));
      prev.low = String(Math.min(Number(prev.low), Number(barPrice(low))));
      prev.close = barPrice(close);
      prev.volume = String(Number(prev.volume) + (r.volume ?? 0));
      continue;
    }
    out.push({
      ts,
      open: barPrice(open),
      high: barPrice(high),
      low: barPrice(low),
      close: barPrice(close),
      volume: String(r.volume ?? 0),
    });
  }
  return out;
}

/** One page of bars, newest last, as the other sources answer it */
export async function yahooBars(
  cls: MarketDataAssetClass,
  req: BarsRequest,
  client: YahooClient = yahooClient(),
  now = Date.now(),
): Promise<Candle[]> {
  const symbol = yahooSymbol(cls, req.ticker);
  if (!symbol) throw new MarketDataError('not_found', req.ticker);
  const plan = yahooPlan(cls, req.interval);
  const to = req.before === undefined ? now : req.before - 1;
  // An older page than Yahoo keeps: the chart's start of history
  const earliest = now - plan.reachMs;
  if (to <= earliest) return [];
  const from = Math.max(to - pageWindowMs(req.interval, req.limit), earliest);
  const chart = await call(() =>
    client.chart(symbol, {
      period1: new Date(from),
      period2: new Date(to),
      interval: plan.yahoo,
      // Stocks' pre- and post-market, like Alpaca's SIP bars: the web cuts
      // RTH / ETH out of them itself
      includePrePost: cls === 'stock' || cls === 'etf',
    }),
  );
  const zone = chart.meta?.exchangeTimezoneName ?? 'America/New_York';
  const candles = toCandles(
    chart.quotes ?? [],
    req.interval === '1D' ? { zone } : { ms: candleIntervalMs[req.interval] },
  );
  return (
    candles
      // A bucket opening before the window is partial (1H / 4H built from
      // shorter rows, or a day the window cut into): the next page asks for
      // it whole, since it opens before this page's first bar
      .filter((c) => c.ts >= from)
      .filter((c) => req.before === undefined || c.ts < req.before)
      .slice(-req.limit)
  );
}

// ───────────────────────────── quotes ─────────────────────────────

export async function yahooQuote(
  cls: MarketDataAssetClass,
  ticker: string,
  client: YahooClient = yahooClient(),
): Promise<MarketDataQuote | null> {
  const symbol = yahooSymbol(cls, ticker);
  if (!symbol) throw new MarketDataError('not_found', ticker);
  const [row] = await call(() => client.quote([symbol]));
  if (row?.regularMarketPrice == null) return null;
  const time = row.regularMarketTime;
  return {
    ticker,
    price: String(row.regularMarketPrice),
    prevClose:
      row.regularMarketPreviousClose == null
        ? null
        : String(row.regularMarketPreviousClose),
    ts: time instanceof Date ? time.getTime() : Date.now(),
  };
}

// ───────────────────────────── symbols ─────────────────────────────

/** Yahoo's exchange codes for the US listings we show → our prefix */
const EXCHANGE_PREFIX: Readonly<Record<string, string>> = {
  NMS: 'NASDAQ',
  NGM: 'NASDAQ',
  NCM: 'NASDAQ',
  NAS: 'NASDAQ',
  NYQ: 'NYSE',
  ASE: 'AMEX',
  PCX: 'AMEX',
  BTS: 'CBOE',
};

/** Yahoo's `quoteType` of each class we search there */
const QUOTE_TYPE: Partial<Record<MarketDataAssetClass, string>> = {
  stock: 'EQUITY',
  etf: 'ETF',
};

/**
 * The forex list (futures and indices are the same fixed lists whichever
 * source serves them: massive.ts' `massiveStaticSymbols`)
 */
export function yahooForexSymbols(): MarketDataSymbol[] {
  return YAHOO_FX.map((f) => ({
    ticker: f.pair,
    description: f.name,
    type: 'forex',
  }));
}

/** US stocks or ETFs matching `q` (Yahoo's own search, US listings only) */
export async function yahooSearch(
  cls: 'stock' | 'etf',
  q: string,
  client: YahooClient = yahooClient(),
): Promise<MarketDataSymbol[]> {
  const rows = await call(() => client.search(q));
  const out: MarketDataSymbol[] = [];
  for (const r of rows) {
    const prefix = r.exchange ? EXCHANGE_PREFIX[r.exchange] : undefined;
    if (!r.symbol || r.quoteType !== QUOTE_TYPE[cls] || !prefix) continue;
    out.push({
      ticker: r.symbol.replaceAll('-', '.'),
      description: r.longname ?? r.shortname ?? r.symbol,
      type: cls,
      prefix,
    });
  }
  return out;
}

/**
 * Names of a fixed list (the empty search's leaders): one quote request for
 * all of them. A ticker Yahoo doesn't answer is left out
 */
export async function yahooNamed(
  cls: 'stock' | 'etf',
  tickers: readonly string[],
  client: YahooClient = yahooClient(),
): Promise<MarketDataSymbol[]> {
  const rows = await call(() =>
    client.quote(tickers.map((t) => t.replaceAll('.', '-'))),
  );
  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));
  return tickers.flatMap((t) => {
    const r = bySymbol.get(t.replaceAll('.', '-'));
    if (!r) return [];
    return [
      {
        ticker: t,
        description: r.longName ?? r.shortName ?? t,
        type: cls,
      },
    ];
  });
}
