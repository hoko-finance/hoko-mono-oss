import type {
  Candle,
  CandleInterval,
  ChartInterval,
  FundingRate,
  InstrumentMeta,
  InstrumentRef,
  MarketType,
  OptionChain,
  OptionQuote,
  OptionSettle,
  OptionUnderlying,
  OrderBook,
  ReferenceCandleType,
  Ticker,
} from '@hoko/schemas';
import { candleIntervalMs, isCandleInterval } from '@hoko/schemas';
import type {
  IndexPrice,
  PriceLimit,
  PublicMarketClient,
} from '../../core/clients';
import {
  ExchangeUnavailableError,
  RateLimitError,
  UnsupportedError,
} from '../../core/errors';
import { publicGet } from '../../core/public-rest';
import type { AdapterConfig } from '../../core/registry';
import {
  type ConnectionStatus,
  PushSubscription,
  type Subscription,
} from '../../core/subscription';
import {
  applyBitgetBookFrame,
  type BitgetBookFrame,
  type BitgetCandleRaw,
  type BitgetFundingTimeRaw,
  type BitgetInstrumentRaw,
  type BitgetOrderBookRaw,
  type BitgetTickerRaw,
  bitgetBookTop,
  bitgetPerpRef,
  bitgetPriceLimitOf,
  candleIntervalToBitget,
  createBitgetBookState,
  mapBitgetCandle,
  mapBitgetFundingRate,
  mapBitgetInstrument,
  mapBitgetOrderBook,
  mapBitgetTicker,
  mapBitgetWsCandle,
  perpSymbolToBitget,
  perpSymbolToBitgetCategory,
  perpSymbolToBitgetInstType,
} from './map';
import { BitgetPublicWs, type BitgetWsArg } from './ws-public';

const DEFAULT_REST = 'https://api.bitget.com';
const DEFAULT_WS = 'wss://ws.bitget.com/v3/ws/public';
/**
 * Per-page cap of `/api/v3/market/candles` (official docs: default 1000,
 * max 1000)
 */
const BITGET_CANDLES_MAX_LIMIT = 1000;
/**
 * Per-page cap of `/api/v3/market/history-candles` (official docs: default
 * 100, max 100)
 */
const BITGET_HISTORY_CANDLES_MAX_LIMIT = 100;
/**
 * `type` for the two candle endpoints (market-data.md): last price, mark
 * price and index price are used
 */
type BitgetCandleType = 'market' | ReferenceCandleType;

interface BitgetEnvelope<T> {
  code: string; // "00000" = success
  msg: string;
  data: T;
}

/**
 * Bitget public market-data client (v3 /api/v3/market/* + v3 public WS).
 * REST serves the perp page's first screen and fallback polling (short-TTL
 * cache on the api side); WS serves engine's market-data fanout and the
 * in-process price-bus (ticker / book / connection status); protocol details
 * in ws-public.ts.
 *
 * Currently covers only USDT-margined perps (USDT-FUTURES): spot / option /
 * coin-margined calls all throw ExchangeUnavailableError rather than
 * silently returning empty — empty would be read upstream as "this exchange
 * has no such instruments".
 */
export class BitgetPublicMarketClient implements PublicMarketClient {
  readonly exchange = 'bitget' as const;
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number | undefined;
  private wsConn?: BitgetPublicWs;
  /** In-memory instruments cache (metadata changes very rarely) */
  private instrumentsCache = new Map<
    string,
    { exp: number; data: InstrumentMeta[] }
  >();
  private static readonly INSTRUMENTS_TTL_MS = 5 * 60_000;

  constructor(config?: AdapterConfig) {
    this.baseUrl = config?.endpoints?.rest ?? DEFAULT_REST;
    this.wsUrl = config?.endpoints?.ws ?? DEFAULT_WS;
    this.headers = config?.headers ?? {};
    this.timeoutMs = config?.publicRestTimeoutMs;
  }

  private async get<T>(
    path: string,
    params?: Record<string, string>,
  ): Promise<T> {
    const qs = params ? `?${new URLSearchParams(params)}` : '';
    const { res, body: parsed } = await publicGet(
      'bitget',
      `${this.baseUrl}${path}${qs}`,
      path,
      { headers: this.headers, timeoutMs: this.timeoutMs },
    );
    if (res.status === 429) {
      throw new RateLimitError('bitget', `bitget rate limited: ${path}`);
    }
    const body = (parsed ?? null) as BitgetEnvelope<T> | null;
    if (body?.code !== '00000') {
      throw new ExchangeUnavailableError(
        'bitget',
        body
          ? `bitget api error ${body.code}: ${body.msg}`
          : `bitget http ${res.status}: ${path}`,
        body ? { code: body.code, message: body.msg } : undefined,
      );
    }
    return body.data;
  }

  /**
   * Some v3 GETs return {list:[...]}, some a bare array — accept both shapes
   */
  private static rows<T>(data: unknown): T[] {
    if (Array.isArray(data)) return data as T[];
    const list = (data as { list?: T[] } | null)?.list;
    return Array.isArray(list) ? list : [];
  }

  // ---------- REST ----------

  async getInstruments(type: MarketType): Promise<InstrumentMeta[]> {
    if (type !== 'perp') {
      throw new ExchangeUnavailableError(
        'bitget',
        `bitget getInstruments(${type}): 未接入（当前仅 USDT 本位永续）`,
      );
    }
    const category = 'USDT-FUTURES';
    const key = `instruments:${category}`;
    const hit = this.instrumentsCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.data;

    const raw = await this.get<unknown>('/api/v3/market/instruments', {
      category,
    });
    const data = BitgetPublicMarketClient.rows<BitgetInstrumentRaw>(
      raw,
    ).flatMap((r) => mapBitgetInstrument(r, category) ?? []);
    this.instrumentsCache.set(key, {
      exp: Date.now() + BitgetPublicMarketClient.INSTRUMENTS_TTL_MS,
      data,
    });
    return data;
  }

  async getTicker(ref: InstrumentRef): Promise<Ticker> {
    const category = perpSymbolToBitgetCategory(ref.symbol);
    const raw = await this.get<unknown>('/api/v3/market/tickers', {
      category,
      symbol: perpSymbolToBitget(ref.symbol),
    });
    const row = BitgetPublicMarketClient.rows<BitgetTickerRaw>(raw)[0];
    if (!row) {
      throw new ExchangeUnavailableError(
        'bitget',
        `bitget ticker not found: ${ref.symbol}`,
      );
    }
    return mapBitgetTicker(row, ref);
  }

  /**
   * Current price band for plain limit orders (#1497): there is no band
   * endpoint, so it is the instrument ratios (5 min cache) applied to the
   * live ticker — see bitgetPriceLimitOf for the reference-price choice.
   * Non-perp / no ratios on the instrument = empty (no band); a failed read
   * throws like the other clients, and callers fall back to "unchanged".
   */
  async getPriceLimit(ref: InstrumentRef): Promise<PriceLimit> {
    if (ref.marketType !== 'perp') return {};
    const [list, ticker] = await Promise.all([
      this.getInstruments('perp'),
      this.getTicker(ref),
    ]);
    const band = list.find((i) => i.ref.symbol === ref.symbol)?.perp?.priceBand;
    if (!band) return {};
    return bitgetPriceLimitOf(band, [ticker.last, ticker.markPrice]);
  }

  async getTickers(type: MarketType): Promise<Ticker[]> {
    if (type !== 'perp') {
      throw new ExchangeUnavailableError(
        'bitget',
        `getTickers(${type}): 未接入`,
      );
    }
    const category = 'USDT-FUTURES';
    const raw = await this.get<unknown>('/api/v3/market/tickers', { category });
    return BitgetPublicMarketClient.rows<BitgetTickerRaw>(raw).map((t) =>
      mapBitgetTicker(t, bitgetPerpRef(t.symbol, category)),
    );
  }

  async getOrderBook(ref: InstrumentRef, depth = 20): Promise<OrderBook> {
    const raw = await this.get<BitgetOrderBookRaw>('/api/v3/market/orderbook', {
      category: perpSymbolToBitgetCategory(ref.symbol),
      symbol: perpSymbolToBitget(ref.symbol),
      limit: String(depth),
    });
    return mapBitgetOrderBook(raw, ref);
  }

  /**
   * Candles (GET /api/v3/market/candles; type defaults to market = last
   * price).
   *
   * Per-page cap is **1000** (official
   * `references/market-data.md#get-kline-candlestick`: limit default 1000,
   * max 1000; this used to cap at 100, based on an old self-contradicting
   * version of the docs, needlessly losing 10x depth). Note the one capped at
   * 100 is **another** endpoint, `/market/history-candles`, used only when
   * paging history with `before` (see historyCandles). The default is still
   * 100: the chart's first screen only shows the recent stretch; callers ask
   * explicitly for more. Upstream doesn't guarantee direction, so sort once
   * by ts ascending here.
   */
  getCandles(
    ref: InstrumentRef,
    interval: ChartInterval,
    limit = 100,
    opts?: { before?: number },
  ): Promise<Candle[]> {
    return this.candles(
      'market',
      ref,
      bitgetInterval(interval),
      limit,
      opts?.before,
    );
  }

  /**
   * Mark-price / index-price candles (#1054): the same two endpoints with
   * `type=mark` / `type=index`; paging, bounds and the 90-day window are the
   * same as for last price (live and demo tested 2026-10-16: history's
   * endTime is likewise cut by close time, and the last candle fetched via
   * `before - 1 + one candle` is identical to the same candle in the recent
   * stretch; 1D going back 400 days still gives 90 candles). Both volume
   * columns are always "0". The docs' line "only market is supported; others
   * silently fall back to market" refers to Reality stocks (rtoken); for
   * perps, testing shows mark, index and last prices are each their own
   * series (index's last candle = the ticker's indexPrice). Demo trading's
   * index price has very long decimals (`82218.917572815533981`), delivered
   * as is; display truncates by the instrument's tick.
   */
  getReferenceCandles(
    type: ReferenceCandleType,
    ref: InstrumentRef,
    interval: ChartInterval,
    limit = 100,
    opts?: { before?: number },
  ): Promise<Candle[]> {
    return this.candles(
      type,
      ref,
      bitgetInterval(interval),
      limit,
      opts?.before,
    );
  }

  /**
   * `type` is sent only for non-last prices: the last-price request is
   * byte-identical to before #1054 (the default is market)
   */
  private async candles(
    type: BitgetCandleType,
    ref: InstrumentRef,
    interval: CandleInterval,
    limit: number,
    before: number | undefined,
  ): Promise<Candle[]> {
    if (before !== undefined) {
      return this.historyCandles(type, ref, interval, limit, before);
    }
    const raw = await this.get<unknown>('/api/v3/market/candles', {
      category: perpSymbolToBitgetCategory(ref.symbol),
      symbol: perpSymbolToBitget(ref.symbol),
      interval: candleIntervalToBitget(interval),
      ...(type === 'market' ? {} : { type }),
      limit: String(Math.min(BITGET_CANDLES_MAX_LIMIT, Math.max(1, limit))),
    });
    return BitgetPublicMarketClient.rows<BitgetCandleRaw>(raw)
      .flatMap((r) => mapBitgetCandle(r) ?? [])
      .sort((a, b) => a.ts - b.ts);
  }

  /**
   * Page history: `/api/v3/market/history-candles`, returning only candles
   * with open time < `before`.
   *
   * Why not `/market/candles` with endTime: it only reaches the recent
   * stretch (tested 2026-09-27: 3000 candles back on 15m returns 0 rows, no
   * error), so paging would silently hit "the end". The history endpoint was
   * tested to go back over a year, and works on demo trading (paptrading
   * header) too.
   *
   * **endTime's bound semantics differ from `/market/candles`** (tested,
   * undocumented): candles is "open time ≤ endTime", history is "**close**
   * time ≤ endTime" — with endTime at a candle's open ts, that candle itself
   * isn't returned, nor with it +7 minutes (15m). So to get every candle with
   * "open < before", endTime must be `before - 1 + one interval`, then
   * filtered again by ts strictly less (the docs also say endTime crossing an
   * interval boundary may return one extra; it's filtered out).
   *
   * **A single shot; no looping here to fill limit**: the per-page cap is
   * 100, and each request is clipped to a **90-day** window back from endTime
   * (tested on both endpoints: daily returns only 90 no matter how large
   * limit is), so fewer than limit may come back — a normal page, not the
   * end; **only an empty array is the end**. No looping because of rate
   * limits: the docs say 20/second/IP, testing shows 429 starting at 8–10
   * consecutive requests/second, and the whole site shares one egress IP;
   * firing three or four shots serially in one request amplifies one user's
   * left-drag into a burst. Paging cadence is left to the caller (one page
   * per chart left-drag), spreading upstream load along with user actions.
   */
  private async historyCandles(
    type: BitgetCandleType,
    ref: InstrumentRef,
    interval: CandleInterval,
    limit: number,
    before: number,
  ): Promise<Candle[]> {
    const raw = await this.get<unknown>('/api/v3/market/history-candles', {
      category: perpSymbolToBitgetCategory(ref.symbol),
      symbol: perpSymbolToBitget(ref.symbol),
      interval: candleIntervalToBitget(interval),
      ...(type === 'market' ? {} : { type }),
      endTime: String(before - 1 + candleIntervalMs[interval]),
      limit: String(
        Math.min(BITGET_HISTORY_CANDLES_MAX_LIMIT, Math.max(1, limit)),
      ),
    });
    return BitgetPublicMarketClient.rows<BitgetCandleRaw>(raw)
      .flatMap((r) => mapBitgetCandle(r) ?? [])
      .filter((c) => c.ts < before)
      .sort((a, b) => a.ts - b.ts);
  }

  async getFundingRate(ref: InstrumentRef): Promise<FundingRate> {
    const category = perpSymbolToBitgetCategory(ref.symbol);
    const symbol = perpSymbolToBitget(ref.symbol);
    const [tickerRaw, timeRaw] = await Promise.all([
      this.get<unknown>('/api/v3/market/tickers', { category, symbol }),
      // Next settlement time / interval come from current-fund-rate
      // (nextUpdate / fundingRateInterval). Display data: failing to fetch it
      // doesn't block the rate itself (still taken from ticker.fundingRate)
      this.get<unknown>('/api/v3/market/current-fund-rate', {
        category,
        symbol,
      }).catch(() => undefined),
    ]);
    const ticker = BitgetPublicMarketClient.rows<BitgetTickerRaw>(tickerRaw)[0];
    if (!ticker) {
      throw new ExchangeUnavailableError(
        'bitget',
        `bitget funding rate not found: ${ref.symbol}`,
      );
    }
    const time =
      timeRaw === undefined
        ? undefined
        : (BitgetPublicMarketClient.rows<BitgetFundingTimeRaw>(timeRaw)[0] ??
          (timeRaw as BitgetFundingTimeRaw));
    return mapBitgetFundingRate(ticker.fundingRate || '0', time, ref);
  }

  getIndexPrice(underlying: OptionUnderlying): Promise<string> {
    throw new ExchangeUnavailableError(
      'bitget',
      `bitget getIndexPrice(${underlying}): 未接入`,
    );
  }

  getOptionExpiries(): Promise<number[]> {
    throw new ExchangeUnavailableError('bitget', 'bitget 期权未接入');
  }

  getOptionChain(
    _underlying: OptionUnderlying,
    _expiryTs: number,
    _settle?: OptionSettle,
  ): Promise<OptionChain> {
    throw new ExchangeUnavailableError('bitget', 'bitget 期权未接入');
  }

  // ---------- WebSocket ----------

  private ws(): BitgetPublicWs {
    if (!this.wsConn) this.wsConn = new BitgetPublicWs(this.wsUrl);
    return this.wsConn;
  }

  private wsArg(ref: InstrumentRef, topic: string): BitgetWsArg {
    return {
      instType: perpSymbolToBitgetInstType(ref.symbol),
      topic,
      symbol: perpSymbolToBitget(ref.symbol),
    };
  }

  /**
   * Ticker stream: one `ticker` frame carries last/bid1/ask1/mark/index/
   * funding, unlike OKX which needs an extra mark-price stream — the fields
   * REST gets from getTicker + getFundingRate in two requests all come in one
   * push here.
   *
   * Frames have **no timestamp** (`ts` is on the outer envelope): the unified
   * model requires events to carry exchange time, so it's added into raw and
   * run through the same mapBitgetTicker as REST, not local receive time.
   */
  watchTickers(refs: InstrumentRef[]): Subscription<Ticker> {
    const sub = new PushSubscription<Ticker>();
    const cleanups = refs.map((ref) =>
      this.ws().subscribe(this.wsArg(ref, 'ticker'), (msg) => {
        for (const row of msg.data ?? []) {
          const raw = { ...row, ts: String(msg.ts ?? '') } as BitgetTickerRaw;
          sub.push(mapBitgetTicker(raw, ref));
        }
      }),
    );
    sub.onUnsubscribe = () => {
      for (const fn of cleanups) fn();
    };
    return sub;
  }

  /**
   * Candle stream (#601): the `kline` channel, on the same public connection
   * as ticker. Pushes once a second when trading, once at the interval
   * boundary when not; the same candle is pushed repeatedly (newer overrides
   * older), and consumers merge by ts.
   *
   * **The first snapshot frame carries a whole stretch of history** (tested
   * 2026-09-27: about 500 for 1m, about 310 for 1D), not just the current
   * candle. Pushing it as is would pour hundreds of messages into Redis, and
   * on to every browser viewing the chart, per subscription; history comes
   * from REST anyway, so snapshots take only the latest candle, and updates
   * are all pushed as usual.
   */
  watchCandles(
    ref: InstrumentRef,
    interval: CandleInterval,
  ): Subscription<Candle> {
    const sub = new PushSubscription<Candle>();
    const cleanup = this.ws().subscribe(
      {
        ...this.wsArg(ref, 'kline'),
        interval: candleIntervalToBitget(interval),
      },
      (msg) => {
        const rows = (msg.data ?? [])
          .flatMap((row) => mapBitgetWsCandle(row) ?? [])
          .sort((a, b) => a.ts - b.ts);
        const out = msg.action === 'snapshot' ? rows.slice(-1) : rows;
        for (const c of out) sub.push(c);
      },
    );
    sub.onUnsubscribe = cleanup;
    return sub;
  }

  /**
   * Book stream: the `books` channel (a first frame with a full 1000-level
   * snapshot + subsequent deltas); a full local book is maintained and the
   * top depth levels pushed.
   *
   * Why not the ready-made `books5`: this project's perp book needs 10
   * levels per side, while Bitget's pure snapshot channels are only
   * books1/books5 (**the documented books15 doesn't actually exist**;
   * subscribing returns 30001). That's precisely where it parts ways with
   * OKX — OKX's free tiers stop at books5, so its book ended up falling back
   * to REST polling; on Bitget, maintaining a local book gets any depth.
   *
   * A broken sequence chain (`pseq` not matching the local `seq`) always
   * unsubscribes and resubscribes for a fresh snapshot rather than dropping
   * the frame and continuing: the missed deltas may contain deletes, and
   * every frame pushed after would carry a level that no longer exists.
   *
   * ⚠️ **Don't use books5 as a correctness check**: the two channels push
   * independently and their timing doesn't line up — tested 2026-08-29, over
   * 40s 48% of frames differed in the top 5 levels between the local book
   * and the concurrent books5, while a brand-new snapshot of the same books
   * stream taken on another connection matched the local book's top 20
   * levels exactly (1000/1000 levels, zero breaks). The differences come from
   * inter-channel timing, not a wrong local book.
   */
  watchOrderBook(ref: InstrumentRef, depth = 10): Subscription<OrderBook> {
    const sub = new PushSubscription<OrderBook>();
    const arg = this.wsArg(ref, 'books');
    let state = createBitgetBookState();
    let cleanup: (() => void) | undefined;
    let closed = false;

    const connect = (): void => {
      if (closed) return;
      cleanup = this.ws().subscribe(arg, (msg) => {
        for (const row of msg.data ?? []) {
          const outcome = applyBitgetBookFrame(
            state,
            msg.action,
            row as BitgetBookFrame,
          );
          if (outcome === 'gap') {
            console.warn(
              `[bitget-ws] book gap ${arg.symbol} (seq=${state.seq}), resubscribe`,
            );
            cleanup?.();
            cleanup = undefined;
            state = createBitgetBookState();
            // Resubscribing within the same tick would hit the subscription
            // not yet cleared from the refcount; defer to the next round
            setTimeout(connect, 0);
            return;
          }
          sub.push(bitgetBookTop(state, ref, depth));
        }
      });
    };
    connect();

    sub.onUnsubscribe = () => {
      closed = true;
      cleanup?.();
    };
    return sub;
  }

  watchOptionQuotes(): Subscription<OptionQuote> {
    throw new ExchangeUnavailableError('bitget', 'bitget 期权未接入');
  }

  /**
   * Underlying USD index stream: its only consumers are the underlying/spot
   * trigger sources of option conditional orders, and Bitget options aren't
   * integrated — so throw rather than substitute the perp indexPrice (that's
   * a contract index, a different basis).
   */
  watchIndexPrices(): Subscription<IndexPrice> {
    throw new ExchangeUnavailableError('bitget', 'bitget 期权未接入');
  }

  /**
   * Connection status stream (read by engine's circuit-breaker flag).
   *
   * `ensureConnected()` can't be skipped: this adapter opens connections per
   * subscription, so subscribing only to status and no topic opens not a
   * single socket, and the status stays at the constructor's `connecting`
   * forever — the circuit-breaker flag then never becomes `disconnected`,
   * looking protected while blocking nothing. (Deribit doesn't need this
   * step: it connects in the constructor.)
   */
  watchStatus(): Subscription<ConnectionStatus> {
    const sub = new PushSubscription<ConnectionStatus>();
    const ws = this.ws();
    ws.ensureConnected();
    const off = ws.onStatus((s) => sub.push(s));
    sub.onUnsubscribe = off;
    return sub;
  }

  async close(): Promise<void> {
    this.wsConn?.close();
    this.wsConn = undefined;
    this.instrumentsCache.clear();
  }
}

/**
 * Bitget serves perps only here, which stay on the six shared intervals;
 * the wider `ChartInterval` exists for option exchanges. Anything else is a
 * caller bug
 */
function bitgetInterval(interval: ChartInterval): CandleInterval {
  if (!isCandleInterval(interval))
    throw new UnsupportedError(
      'bitget',
      'candles',
      `bitget candles are wired for the six shared intervals, not ${interval}`,
    );
  return interval;
}
