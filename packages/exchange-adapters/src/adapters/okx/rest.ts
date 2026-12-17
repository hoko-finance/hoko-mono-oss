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
  candleIntervalToOkxBar,
  mapFundingRate,
  mapOkxCandle,
  mapOkxReferenceCandle,
  mapOptionInstrument,
  mapOrderBook,
  mapSwapInstrument,
  mapTicker,
  mulDecimal,
  type OkxCandleRaw,
  type OkxTickBandRaw,
  okxInstFamily,
  okxInstIdToRef,
  perpIndexInstId,
  refToOkxInstId,
  symbolToOkxOptionInstId,
  underlyingToInstFamily,
} from './map';
import { OkxPublicWs } from './ws-public';

const DEFAULT_REST = 'https://www.okx.com';
const DEFAULT_WS = 'wss://ws.okx.com:8443/ws/v5/public';
/**
 * Per-page cap for the four mark / index price candle endpoints
 * (public-data-rest.md: max 100)
 */
const OKX_REFERENCE_CANDLES_MAX_LIMIT = 100;

interface OkxEnvelope<T> {
  code: string;
  msg: string;
  data: T[];
}

/**
 * OKX public market data client (REST + public WS).
 * REST: first link is a short-TTL cache on the api side + frontend polling;
 * WS (watch*): the instance held by engine fans out via Redis pub/sub
 * (connection layer in ws-public.ts).
 *
 * Demo Trading is a separate environment, not a copy of live market data:
 * REST uses the same domain with an `x-simulated-trading: 1` header, the
 * public WS switches to the wspap domain, and the contract table and order
 * books are their own (overrides come in via core/market-env's
 * publicEnvConfig; this class just sends requests per the config).
 */

/**
 * watchTickers merge state: three channels push independently and are
 * stitched into one Ticker
 */
interface TickerMergeState {
  markPx?: string | undefined;
  idxPx?: string | undefined;
  idxTs?: string | undefined;
}

/**
 * The index pair (mapTicker's extra shape). A price always carries its time
 * — index-tickers and tickers/mark-price are three channels with different
 * cadence, and after merging, the Ticker's `ts` only reflects the latest push
 * from **any** channel, vouching nothing for the index price. Consumers can
 * only gate freshness on indexTs.
 *
 * All three merge points share this one function: the `tickers` branch used
 * to stitch it on its own, and once the rules diverged the difference was
 * "whether the index price carries its time" — which is exactly what decides
 * whether engine trusts a stale index price to trigger a close.
 */
function indexExtra(state: TickerMergeState): {
  indexPrice?: string;
  indexTs?: string;
} {
  if (!state.idxPx) return {};
  return {
    indexPrice: state.idxPx,
    ...(Number(state.idxTs) > 0 ? { indexTs: state.idxTs } : {}),
  };
}

/** Same as above, in the `Ticker` shape (indexTs in milliseconds) */
function indexFields(state: TickerMergeState): {
  indexPrice?: string;
  indexTs?: number;
} {
  const e = indexExtra(state);
  return {
    ...(e.indexPrice ? { indexPrice: e.indexPrice } : {}),
    ...(e.indexTs ? { indexTs: Number(e.indexTs) } : {}),
  };
}

export class OkxPublicMarketClient implements PublicMarketClient {
  readonly exchange = 'okx' as const;
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number | undefined;
  private wsConn?: OkxPublicWs;
  /** The business connection for candle channels (#601), also lazily built */
  private businessConn?: OkxPublicWs;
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

  /**
   * WS connection layer built lazily: REST-only users (api) never open a WS
   * connection
   */
  private ws(): OkxPublicWs {
    if (!this.wsConn) this.wsConn = new OkxPublicWs(this.wsUrl);
    return this.wsConn;
  }

  /**
   * The business connection: **candle channels are not on `/ws/v5/public`**
   * but on `/ws/v5/business` (URL Path of the official docs' "WS / K线频道"
   * (candle channel); subscribing on the wrong connection just returns 60018
   * and then pushes nothing). The URL is derived from the public one, so demo
   * (the wspap domain) comes out right too, with no extra endpoint to
   * register in core/market-env. The protocol (subscribe / heartbeat /
   * reconnect) is the same as public, so the same connection class is reused.
   */
  private businessWs(): OkxPublicWs {
    if (!this.businessConn) {
      this.businessConn = new OkxPublicWs(
        this.wsUrl.replace(/\/ws\/v5\/public$/, '/ws/v5/business'),
        { name: 'okx-business' },
      );
    }
    return this.businessConn;
  }

  private async get<T>(
    path: string,
    params?: Record<string, string>,
  ): Promise<T[]> {
    const qs = params ? `?${new URLSearchParams(params)}` : '';
    const { res, body: parsed } = await publicGet(
      'okx',
      `${this.baseUrl}${path}${qs}`,
      path,
      { headers: this.headers, timeoutMs: this.timeoutMs },
    );
    if (res.status === 429) {
      throw new RateLimitError('okx', `okx rate limited: ${path}`);
    }
    if (!res.ok) {
      throw new ExchangeUnavailableError(
        'okx',
        `okx http ${res.status}: ${path}`,
      );
    }
    const body = parsed as OkxEnvelope<T> | undefined;
    if (!body) {
      throw new ExchangeUnavailableError(
        'okx',
        `okx http ${res.status} non-json body: ${path}`,
      );
    }
    if (body.code !== '0') {
      throw new ExchangeUnavailableError('okx', `okx api error: ${body.msg}`, {
        code: body.code,
        message: body.msg,
      });
    }
    return body.data;
  }

  // ---------- REST ----------

  async getInstruments(type: MarketType): Promise<InstrumentMeta[]> {
    const key = `instruments:${type}`;
    const hit = this.instrumentsCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.data;

    let data: InstrumentMeta[];
    if (type === 'option') {
      // Coin-margined (inverse) and USD-margined (_UM linear) are two
      // independent contract families; fetch all at once, then filter by
      // option.settle
      const families = ['BTC-USD', 'BTC-USD_UM', 'ETH-USD', 'ETH-USD_UM'];
      const [bands, ...raws] = await Promise.all([
        this.optionTickBands(),
        ...families.map((f) =>
          this.get<Parameters<typeof mapOptionInstrument>[0]>(
            '/api/v5/public/instruments',
            {
              instType: 'OPTION',
              instFamily: f,
            },
          ),
        ),
      ]);
      data = raws
        .flat()
        .map((r) => mapOptionInstrument(r, bands.get(okxInstFamily(r.instId))));
    } else if (type === 'perp') {
      const raw = await this.get<Parameters<typeof mapSwapInstrument>[0]>(
        '/api/v5/public/instruments',
        { instType: 'SWAP' },
      );
      data = raw.map(mapSwapInstrument);
    } else {
      throw new ExchangeUnavailableError(
        'okx',
        'spot instruments: TODO（现货 P2）',
      );
    }
    this.instrumentsCache.set(key, {
      exp: Date.now() + OkxPublicMarketClient.INSTRUMENTS_TTL_MS,
      data,
    });
    return data;
  }

  /**
   * The full option price tick band table (all instFamilies in one call).
   *
   * Added to `InstrumentMeta.tickSizeSteps` **so the api side can align
   * option order prices too**: the `tickSz` of `instruments` is only the
   * family's smallest band (BTC-USD measured 0.0001, while the real step for
   * premiums ≥0.005 is 0.0005), and rounding by it gets a 51006 back.
   * Previously only the private client queried this table itself
   * (rest-private's optionTickBands); the public side told half the truth,
   * and local alignment before amend/place was impossible.
   *
   * **Returns an empty table on failure, doesn't throw**: bands are auxiliary
   * information, and failing the whole contract table over them would treat
   * an add-on as the backbone (same basis as the private side).
   */
  private async optionTickBands(): Promise<Map<string, OkxTickBandRaw[]>> {
    try {
      const rows = await this.get<{
        instFamily?: string;
        tickBand?: OkxTickBandRaw[];
      }>('/api/v5/public/instrument-tick-bands', { instType: 'OPTION' });
      return new Map(
        rows
          .filter((r) => r.instFamily && r.tickBand?.length)
          .map((r) => [r.instFamily as string, r.tickBand as OkxTickBandRaw[]]),
      );
    } catch (e) {
      console.warn(
        `[okx] option tick bands unavailable: ${e instanceof Error ? e.message : e}`,
      );
      return new Map();
    }
  }

  async getTicker(ref: InstrumentRef): Promise<Ticker> {
    const instId = refToOkxInstId(ref);
    const tickerP = this.get<Parameters<typeof mapTicker>[0]>(
      '/api/v5/market/ticker',
      { instId },
    );
    // Only derivatives have a mark price
    const markP =
      ref.marketType === 'spot'
        ? Promise.resolve<{ markPx: string }[]>([])
        : this.get<{ markPx: string }>('/api/v5/public/mark-price', {
            instType: ref.marketType === 'perp' ? 'SWAP' : 'OPTION',
            instId,
          });
    // Index price and open interest: two endpoints specific to perps.
    // **Failure to fetch is not a failure** — they only feed two cells on the
    // market bar, and turning the whole snapshot (book included) into a 502
    // for one number would treat an add-on as the backbone
    const oiP =
      ref.marketType === 'perp'
        ? this.get<{ oiCcy: string }>('/api/v5/public/open-interest', {
            instType: 'SWAP',
            instId,
          }).catch(() => [])
        : Promise.resolve<{ oiCcy: string }[]>([]);
    const idxP =
      ref.marketType === 'perp'
        ? this.get<{ idxPx: string; ts: string }>(
            '/api/v5/market/index-tickers',
            { instId: perpIndexInstId(ref.symbol) },
          ).catch(() => [])
        : Promise.resolve<{ idxPx: string; ts: string }[]>([]);
    const [[ticker], [mark], [oi], [idx]] = await Promise.all([
      tickerP,
      markP,
      oiP,
      idxP,
    ]);
    if (!ticker)
      throw new ExchangeUnavailableError('okx', `ticker not found: ${instId}`);
    return mapTicker(ticker, ref, {
      markPrice: mark?.markPx,
      indexPrice: idx?.idxPx,
      ...(idx?.ts ? { indexTs: idx.ts } : {}),
      openInterest: oi?.oiCcy,
    });
  }

  async getTickers(type: MarketType): Promise<Ticker[]> {
    if (type !== 'perp') {
      throw new ExchangeUnavailableError('okx', `getTickers(${type}): TODO`);
    }
    const raw = await this.get<
      Parameters<typeof mapTicker>[0] & { instId: string }
    >('/api/v5/market/tickers', { instType: 'SWAP' });
    return raw.map((t) => mapTicker(t, okxInstIdToRef(t.instId, 'perp')));
  }

  async getOrderBook(ref: InstrumentRef, depth = 20): Promise<OrderBook> {
    const instId = refToOkxInstId(ref);
    const [raw] = await this.get<Parameters<typeof mapOrderBook>[0]>(
      '/api/v5/market/books',
      {
        instId,
        // `sz` caps at 400 (market-data.md: "深度档位数量，最大值可传400"
        // (book depth; max 400)). Exceeding it gives a bare parameter error;
        // clamping is cheaper than making callers guess the cap (audit L-O11)
        sz: String(Math.max(1, Math.min(400, Math.floor(depth)))),
      },
    );
    if (!raw)
      throw new ExchangeUnavailableError(
        'okx',
        `order book not found: ${instId}`,
      );
    const ctVal =
      ref.marketType === 'spot' ? '1' : await this.contractMultiplier(ref);
    return mapOrderBook(raw, ref, ctVal);
  }

  /**
   * Candles. OKX returns **newest first**, 300 per page max.
   * The unclosed candle (confirm='0') is returned too — it's "the current
   * candle" and must move with the price on the chart.
   *
   * Without a cursor, `/market/candles` (rate limit 40/2s, twice the history
   * endpoint's); with `before`, paging history uses
   * `/market/history-candles`: the former **only reaches the latest 1440
   * candles** (measured 2026-09-27: 15m going back 1500 candles returns 0
   * rows without error — silent truncation), so paging with it would quietly
   * hit "no earlier data" around page five. `after` was measured to
   * **exclude** that ts (after=a candle's ts returns from the one before it),
   * exactly the endpoint's strictly-less-than contract, so no extra filter is
   * needed; both endpoints also work on demo (x-simulated-trading header).
   */
  async getCandles(
    ref: InstrumentRef,
    interval: ChartInterval,
    limit = 300,
    opts?: { before?: number },
  ): Promise<Candle[]> {
    const instId = refToOkxInstId(ref);
    const before = opts?.before;
    const raw = await this.get<OkxCandleRaw>(
      before === undefined
        ? '/api/v5/market/candles'
        : '/api/v5/market/history-candles',
      {
        instId,
        bar: okxBarOrThrow(interval),
        limit: String(Math.min(300, Math.max(1, limit))),
        ...(before === undefined ? {} : { after: String(before) }),
      },
    );
    // Delivered ascending (endpoint contract): upstream is descending, reversed
    // here so callers don't check direction.
    // marketType is required: spot and derivatives keep base volume in
    // **different columns** (see mapOkxCandle)
    return raw.flatMap((r) => mapOkxCandle(r, ref.marketType) ?? []).reverse();
  }

  /**
   * Mark / index price candles (#1054). Same split as getCandles: the recent
   * range uses `/market/{mark-price,index}-candles` (docs: each granularity
   * only reaches the latest 1440 candles; measured 2026-10-16: 15m going back
   * 1500 returns 0 rows without error, same as the trade-price one), paging
   * history uses `/market/history-{mark-price,index}-candles`. `after` was
   * likewise measured to **exclude** that ts.
   *
   * The index price is fetched by **the contract's index** instId
   * (`BTC-USDT-PERP` → `BTC-USDT`, same perpIndexInstId as index-tickers):
   * there's no index under the contract instId; and don't use the options'
   * `{UND}-USD` either — a USDT perp's index is USDT-quoted.
   *
   * Pages are capped at the documented **100**: passing 300 was measured to
   * return 300 rows, but the docs say max 100, and undocumented behavior can
   * be withdrawn any time; a short page is continued by the caller (only an
   * empty array means the end). All four endpoints also work on demo
   * (x-simulated-trading header), with values slightly different from live,
   * but demo history is shallower (1D measured empty before 2021).
   */
  async getReferenceCandles(
    type: ReferenceCandleType,
    ref: InstrumentRef,
    interval: ChartInterval,
    limit = 100,
    opts?: { before?: number },
  ): Promise<Candle[]> {
    const before = opts?.before;
    const kind = type === 'mark' ? 'mark-price' : 'index';
    const raw = await this.get<OkxCandleRaw>(
      before === undefined
        ? `/api/v5/market/${kind}-candles`
        : `/api/v5/market/history-${kind}-candles`,
      {
        instId:
          type === 'mark' ? refToOkxInstId(ref) : perpIndexInstId(ref.symbol),
        bar: okxBarOrThrow(interval),
        limit: String(
          Math.min(OKX_REFERENCE_CANDLES_MAX_LIMIT, Math.max(1, limit)),
        ),
        ...(before === undefined ? {} : { after: String(before) }),
      },
    );
    return raw.flatMap((r) => mapOkxReferenceCandle(r) ?? []).reverse();
  }

  async getFundingRate(ref: InstrumentRef): Promise<FundingRate> {
    const instId = refToOkxInstId(ref);
    const [raw] = await this.get<Parameters<typeof mapFundingRate>[0]>(
      '/api/v5/public/funding-rate',
      { instId },
    );
    if (!raw)
      throw new ExchangeUnavailableError(
        'okx',
        `funding rate not found: ${instId}`,
      );
    return mapFundingRate(raw, ref);
  }

  /**
   * Current price limit band (audit T3): `/api/v5/public/price-limit`.
   * `enabled=false` is the exchange saying outright "no band right now"
   * (e.g. call auction / temporarily lifted), which differs from "couldn't
   * get data" — the former just returns an empty object, the latter throws
   * from this.get.
   */
  async getPriceLimit(ref: InstrumentRef): Promise<PriceLimit> {
    const instId = refToOkxInstId(ref);
    const [row] = await this.get<{
      buyLmt?: string;
      sellLmt?: string;
      enabled?: boolean;
    }>('/api/v5/public/price-limit', { instId });
    if (!row || row.enabled === false) return {};
    const out: PriceLimit = {};
    if (Number(row.buyLmt) > 0) out.maxBuy = row.buyLmt as string;
    if (Number(row.sellLmt) > 0) out.minSell = row.sellLmt as string;
    return out;
  }

  /**
   * Delivery price of an expired option (epic #1997):
   * `GET /api/v5/public/delivery-exercise-history`
   * (`public-data-rest.md#public-data-rest-api-get-delivery-exercise-history`).
   * One row per delivery time, newest first, each listing every instrument
   * delivered then with `px` = the underlying's delivery price (the same for
   * every strike of that expiry; measured 2026-12-05: BTC-USD-261205
   * `px` 44859.20…, `exercised` / `expired_otm` alike). `after` returns rows
   * older than it, so `expiry + 1h` puts the expiry's row first; the
   * instrument is then looked up by its own `insId` — a row of another
   * expiry never answers.
   */
  async getOptionDeliveryPrice(
    ref: InstrumentRef,
    expiryTs: number,
  ): Promise<string | undefined> {
    const instId = refToOkxInstId(ref);
    // BTC-USD-261205-39000-C → BTC-USD (BTC-USD_UM-… → BTC-USD_UM)
    const instFamily = instId.split('-').slice(0, 2).join('-');
    const rows = await this.get<{
      ts: string;
      details: { insId: string; px: string; type: string }[];
    }>('/api/v5/public/delivery-exercise-history', {
      instType: 'OPTION',
      instFamily,
      after: String(expiryTs + 3_600_000),
      limit: '3',
    });
    for (const row of rows) {
      const hit = row.details.find((d) => d.insId === instId);
      if (hit && Number(hit.px) > 0) return hit.px;
    }
    return undefined;
  }

  /**
   * Underlying USD index price (index-tickers {UND}-USD; same basis as the
   * option chain's idxPx)
   */
  async getIndexPrice(underlying: OptionUnderlying): Promise<string> {
    const [row] = await this.get<{ idxPx: string }>(
      '/api/v5/market/index-tickers',
      { instId: `${underlying}-USD` },
    );
    if (!row?.idxPx) {
      throw new ExchangeUnavailableError(
        'okx',
        `index price not found: ${underlying}-USD`,
      );
    }
    return row.idxPx;
  }

  /**
   * Index price at the moment of a historical fill (#775): **minute-level
   * approximation**.
   *
   * OKX has no public endpoint for index-by-fill (the private `/trade/fills`
   * `fillIdxPx` only covers the last 3 months and needs credentials). This
   * takes the 1m candle **close** for the fill's minute from
   * `GET /api/v5/market/history-index-candles` (`public-data-rest.md`):
   * `after` is the start of the next minute, returning candles "earlier than
   * it", so the first one is the fill's minute. The index's movement within
   * a minute is small relative to option PnL, but it is **not** the exact
   * value at the fill — callers need to know that.
   *
   * The underlying is the first segment of the symbol
   * (`BTC-11SEP26-77000-C` → `BTC-USD`), the same index as getIndexPrice.
   */
  async getFillIndexPrice(args: {
    symbol: string;
    fillId: string;
    ts: number;
  }): Promise<string | undefined> {
    const underlying = args.symbol.split('-')[0];
    if (!underlying) return undefined;
    const minute = Math.floor(args.ts / 60_000) * 60_000;
    // Returned as arrays: [ts, o, h, l, c, confirm]
    const rows = await this.get<string[]>(
      '/api/v5/market/history-index-candles',
      {
        instId: `${underlying}-USD`,
        bar: '1m',
        after: String(minute + 60_000),
        limit: '1',
      },
    );
    const row = rows[0];
    if (!row || Number(row[0]) !== minute) return undefined;
    const close = row[4];
    return close && Number(close) > 0 ? close : undefined;
  }

  async getOptionExpiries(
    underlying: OptionUnderlying,
    settle: OptionSettle = 'coin',
  ): Promise<number[]> {
    const instruments = await this.getInstruments('option');
    const set = new Set<number>();
    for (const meta of instruments) {
      if (
        meta.option?.underlying === underlying &&
        meta.option.settle === settle &&
        meta.status === 'live'
      ) {
        set.add(meta.option.expiryTs);
      }
    }
    return [...set].sort((a, b) => a - b);
  }

  async getOptionChain(
    underlying: OptionUnderlying,
    expiryTs: number,
    settle: OptionSettle = 'coin',
  ): Promise<OptionChain> {
    const family = underlyingToInstFamily(underlying, settle);
    // Index uses uly (BTC-USD): the _UM family name itself isn't a valid index
    // instId
    const indexInstId = underlyingToInstFamily(underlying, 'coin');
    const [instruments, tickers, summaries, marks, ois, indexes] =
      await Promise.all([
        this.getInstruments('option'),
        this.get<{
          instId: string;
          bidPx: string;
          bidSz: string;
          askPx: string;
          askSz: string;
          vol24h: string;
          volCcy24h: string;
          ts: string;
        }>('/api/v5/market/tickers', {
          instType: 'OPTION',
          instFamily: family,
        }),
        this.get<{
          instId: string;
          markVol: string;
          deltaBS: string;
          gammaBS: string;
          vegaBS: string;
          thetaBS: string;
        }>('/api/v5/public/opt-summary', { instFamily: family }),
        this.get<{ instId: string; markPx: string }>(
          '/api/v5/public/mark-price',
          {
            instType: 'OPTION',
            instFamily: family,
          },
        ),
        this.get<{ instId: string; oiCcy: string }>(
          '/api/v5/public/open-interest',
          {
            instType: 'OPTION',
            instFamily: family,
          },
        ),
        this.get<{ idxPx: string }>('/api/v5/market/index-tickers', {
          instId: indexInstId,
        }),
      ]);

    const tickerBy = new Map(tickers.map((t) => [t.instId, t]));
    const summaryBy = new Map(summaries.map((s) => [s.instId, s]));
    const markBy = new Map(marks.map((m) => [m.instId, m]));
    const oiBy = new Map(ois.map((o) => [o.instId, o]));
    const underlyingPrice = indexes[0]?.idxPx ?? '0';

    const quotes: OptionQuote[] = [];
    for (const meta of instruments) {
      if (
        meta.option?.underlying !== underlying ||
        meta.option.expiryTs !== expiryTs
      )
        continue;
      if (meta.option.settle !== settle) continue;
      if (meta.status !== 'live') continue;
      const instId = meta.rawSymbol;
      const ticker = tickerBy.get(instId);
      const summary = summaryBy.get(instId);
      const mark = markBy.get(instId);
      // Skip contracts with no quote / no mark price
      if (!ticker || !mark) continue;

      quotes.push({
        ref: meta.ref,
        bid:
          ticker.bidPx && Number(ticker.bidPx) > 0
            ? {
                price: ticker.bidPx,
                size: mulDecimal(ticker.bidSz, meta.contractMultiplier),
              }
            : undefined,
        ask:
          ticker.askPx && Number(ticker.askPx) > 0
            ? {
                price: ticker.askPx,
                size: mulDecimal(ticker.askSz, meta.contractMultiplier),
              }
            : undefined,
        markPrice: mark.markPx,
        markIv: summary?.markVol ?? '0',
        greeks: summary
          ? {
              delta: summary.deltaBS,
              gamma: summary.gammaBS,
              vega: summary.vegaBS,
              theta: summary.thetaBS,
            }
          : undefined,
        openInterest: oiBy.get(instId)?.oiCcy ?? '0',
        volume24h: ticker.volCcy24h ?? '0',
        underlyingPrice,
        quoteTs: Number(ticker.ts),
        contractMultiplier: meta.contractMultiplier,
        minTradeSize: meta.minTradeSize,
        lotSize: meta.lotSize,
      });
    }

    return { exchange: 'okx', underlying, settle, expiryTs, quotes };
  }

  /**
   * Contract multiplier (contracts → base conversion), via the instruments
   * cache
   */
  private async contractMultiplier(ref: InstrumentRef): Promise<string> {
    const instruments = await this.getInstruments(ref.marketType);
    return (
      instruments.find((m) => m.ref.symbol === ref.symbol)
        ?.contractMultiplier ?? '1'
    );
  }

  // ---------- WebSocket ----------

  /**
   * Ticker stream: tickers channel (last/bid/ask/volume); derivatives add the
   * mark-price channel, merging the latest mark price into pushes (the
   * tickers channel itself has no markPx). Applies to option refs too — the
   * premium trigger source (audit H9: consumers take mark, last only as
   * fallback) and chase orders (ask) both feed on this data.
   *
   * Perps add an index-tickers feed too: engine's `index` trigger source only
   * reads `indexPrice` from this stream (REST getTicker always had it, the WS
   * side used to be empty, so platform monitoring legs on the index source
   * read no price every round — the panel showed "监控中" (Monitoring) while
   * there was actually zero protection). The index instId is the spot pair
   * **without the contract suffix** (see perpIndexInstId); subscribing with
   * `-SWAP` is rejected.
   *
   * Index frames merge along with their own `indexTs`: this channel "pushes
   * within 100ms on change, once a minute otherwise", much slower than
   * tickers/mark-price, and after merging the Ticker's `ts` only reflects the
   * latest push from **any** channel — consumers can only gate index price
   * freshness on indexTs (see the field comment in schemas/market.ts).
   *
   * Note the tickers channel only pushes on trades/book changes: illiquid
   * strikes can stay silent for a long time, while mark-price pushes
   * continuously — when the mark price updates, whether or not tickers has
   * pushed yet, a frame is re-emitted on top of the latest ticker frame (with
   * no base frame, last/bid/ask are 0 and consumers take values on a
   * "markPrice first" basis), so TP/SL monitoring never starves.
   */
  watchTickers(refs: InstrumentRef[]): Subscription<Ticker> {
    const sub = new PushSubscription<Ticker>();
    const cleanups: (() => void)[] = [];
    for (const ref of refs) {
      const instId = refToOkxInstId(ref);
      const state: TickerMergeState & { lastTicker?: Ticker } = {};
      if (ref.marketType !== 'spot') {
        cleanups.push(
          this.ws().subscribe({ channel: 'mark-price', instId }, (rows) => {
            const row = rows.at(-1);
            if (!row?.markPx) return;
            state.markPx = row.markPx;
            const base: Ticker = state.lastTicker ?? {
              ref,
              last: '0',
              bid: '0',
              ask: '0',
              volume24h: '0',
              change24hPct: '0',
              ts: Number(row.ts) || Date.now(),
            };
            const merged: Ticker = {
              ...base,
              markPrice: row.markPx,
              ...indexFields(state),
              ts: Math.max(base.ts, Number(row.ts) || 0),
            };
            state.lastTicker = merged;
            sub.push(merged);
          }),
        );
      }
      if (ref.marketType === 'perp') {
        cleanups.push(
          this.ws().subscribe(
            { channel: 'index-tickers', instId: perpIndexInstId(ref.symbol) },
            (rows) => {
              const row = rows.at(-1);
              if (!row?.idxPx) return;
              state.idxPx = row.idxPx;
              state.idxTs = row.ts;
              // Base frame same as the mark-price branch: when the index
              // arrives first (or tickers stays silent for long), this frame
              // must still go out, otherwise index-source legs wait for the
              // next trade before evaluating
              const base: Ticker = state.lastTicker ?? {
                ref,
                last: '0',
                bid: '0',
                ask: '0',
                volume24h: '0',
                change24hPct: '0',
                ts: Number(row.ts) || Date.now(),
              };
              const merged: Ticker = {
                ...base,
                ...(state.markPx ? { markPrice: state.markPx } : {}),
                ...indexFields(state),
                ts: Math.max(base.ts, Number(row.ts) || 0),
              };
              state.lastTicker = merged;
              sub.push(merged);
            },
          ),
        );
      }
      cleanups.push(
        this.ws().subscribe({ channel: 'tickers', instId }, (rows) => {
          for (const row of rows) {
            const t = mapTicker(
              row as unknown as Parameters<typeof mapTicker>[0],
              ref,
              {
                ...(state.markPx ? { markPrice: state.markPx } : {}),
                ...indexExtra(state),
              },
            );
            state.lastTicker = t;
            sub.push(t);
          }
        }),
      );
    }
    sub.onUnsubscribe = () => {
      for (const fn of cleanups) fn();
    };
    return sub;
  }

  /**
   * Candle stream (#601): the `candle{bar}` channel, at most one push per
   * second, the current candle updating with trades. Pushed rows have the
   * same shape as REST (`[ts,o,h,l,c,vol,volCcy,volCcyQuote,confirm]` string
   * arrays), so REST's mapOkxCandle is used directly — the base-volume column
   * choice is defined in one place (see its comment).
   */
  watchCandles(
    ref: InstrumentRef,
    interval: CandleInterval,
  ): Subscription<Candle> {
    const sub = new PushSubscription<Candle>();
    const instId = refToOkxInstId(ref);
    const cleanup = this.businessWs().subscribe(
      { channel: `candle${okxBarOrThrow(interval)}`, instId },
      (rows) => {
        // The connection layer is typed for object rows; candles push array
        // rows, so convert back faithfully here
        for (const row of rows as unknown as OkxCandleRaw[]) {
          const c = mapOkxCandle(row, ref.marketType);
          if (c) sub.push(c);
        }
      },
    );
    sub.onUnsubscribe = cleanup;
    return sub;
  }

  /**
   * Order book stream: books5 (5-level full snapshot, pushed on change);
   * level sizes converted to base quantity
   */
  watchOrderBook(ref: InstrumentRef, _depth?: number): Subscription<OrderBook> {
    const sub = new PushSubscription<OrderBook>();
    const instId = refToOkxInstId(ref);
    let cleanup: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      // Contracts → base conversion needs the contract multiplier (via the
      // instruments cache; network request only the first time)
      const ctVal =
        ref.marketType === 'spot' ? '1' : await this.contractMultiplier(ref);
      if (cancelled) return;
      cleanup = this.ws().subscribe({ channel: 'books5', instId }, (rows) => {
        for (const row of rows) {
          sub.push(
            mapOrderBook(
              row as unknown as Parameters<typeof mapOrderBook>[0],
              ref,
              ctVal,
            ),
          );
        }
      });
    })().catch((e) => {
      console.warn(
        `[okx-ws] watchOrderBook setup failed ${instId}: ${e instanceof Error ? e.message : e}`,
      );
      sub.unsubscribe();
    });
    sub.onUnsubscribe = () => {
      cancelled = true;
      cleanup?.();
    };
    return sub;
  }

  /**
   * Live option chain quotes: REST chain snapshot (slow-moving fields like
   * mark price / open interest / multiplier, refreshed every 15s) overlaid
   * with a live WS layer — per-contract tickers (book; emitted on push),
   * per-family opt-summary (greeks/markIv; updated but not emitted, carried
   * out with the next book push), and the index price likewise.
   * Both margin families (coin/usd) are merged into the same stream;
   * consumers distinguish by ref.symbol.
   */
  watchOptionQuotes(
    underlying: OptionUnderlying,
    expiryTs: number,
  ): Subscription<OptionQuote> {
    const sub = new PushSubscription<OptionQuote>();
    const quotes = new Map<string, OptionQuote>(); // instId → merged state
    const cleanups: (() => void)[] = [];
    const tickerSubscribed = new Set<string>();
    let closed = false;

    const applySnapshot = async (): Promise<void> => {
      for (const settle of ['coin', 'usd'] as const) {
        let chain: OptionChain;
        try {
          chain = await this.getOptionChain(underlying, expiryTs, settle);
        } catch (e) {
          // The USD-margined family may not exist at all; a failed snapshot
          // isn't fatal, the WS layer keeps emitting old values
          console.warn(
            `[okx-ws] option chain snapshot failed ${underlying}/${settle}: ${e instanceof Error ? e.message : e}`,
          );
          continue;
        }
        if (closed) return;
        for (const q of chain.quotes) {
          const instId = symbolToOkxOptionInstId(q.ref.symbol);
          const prev = quotes.get(instId);
          // Keep the WS layer when the WS book is newer than the snapshot (the
          // snapshot is five parallel REST calls and may lag)
          const merged =
            prev && prev.quoteTs > q.quoteTs
              ? { ...q, bid: prev.bid, ask: prev.ask, quoteTs: prev.quoteTs }
              : { ...q };
          quotes.set(instId, merged);
          if (!tickerSubscribed.has(instId)) {
            tickerSubscribed.add(instId);
            cleanups.push(
              this.ws().subscribe({ channel: 'tickers', instId }, (rows) => {
                const cur = quotes.get(instId);
                const row = rows.at(-1);
                if (!cur || !row) return;
                const mult = cur.contractMultiplier ?? '1';
                cur.bid =
                  row.bidPx && Number(row.bidPx) > 0
                    ? {
                        price: row.bidPx,
                        size: mulDecimal(row.bidSz ?? '0', mult),
                      }
                    : undefined;
                cur.ask =
                  row.askPx && Number(row.askPx) > 0
                    ? {
                        price: row.askPx,
                        size: mulDecimal(row.askSz ?? '0', mult),
                      }
                    : undefined;
                if (row.volCcy24h) cur.volume24h = row.volCcy24h;
                cur.quoteTs = Number(row.ts) || cur.quoteTs;
                sub.push({ ...cur });
              }),
            );
          }
        }
      }
    };

    // Live greeks/markIv layer: opt-summary pushes a whole family at once;
    // only contracts of this expiry are updated. Not emitted per contract
    // (one push covers the whole family, emitting would fan out into hundreds)
    // — carried out with the next book push
    for (const settle of ['coin', 'usd'] as const) {
      cleanups.push(
        this.ws().subscribe(
          {
            channel: 'opt-summary',
            instFamily: underlyingToInstFamily(underlying, settle),
          },
          (rows) => {
            for (const row of rows) {
              const cur = row.instId ? quotes.get(row.instId) : undefined;
              if (!cur) continue;
              if (row.markVol) cur.markIv = row.markVol;
              if (row.deltaBS) {
                cur.greeks = {
                  delta: row.deltaBS,
                  gamma: row.gammaBS ?? '0',
                  vega: row.vegaBS ?? '0',
                  theta: row.thetaBS ?? '0',
                };
              }
            }
          },
        ),
      );
    }
    // Index price (both families use the coin family's index, same basis as
    // the REST chain's idxPx): updated, not emitted
    cleanups.push(
      this.ws().subscribe(
        {
          channel: 'index-tickers',
          instId: underlyingToInstFamily(underlying, 'coin'),
        },
        (rows) => {
          const px = rows.at(-1)?.idxPx;
          if (!px) return;
          for (const q of quotes.values()) q.underlyingPrice = px;
        },
      ),
    );

    void applySnapshot();
    const timer = setInterval(() => void applySnapshot(), 15_000);
    sub.onUnsubscribe = () => {
      closed = true;
      clearInterval(timer);
      for (const fn of cleanups) fn();
    };
    return sub;
  }

  /**
   * Index price stream: index-tickers {UND}-USD (same basis as the option
   * chain REST's idxPx)
   */
  watchIndexPrices(underlyings: OptionUnderlying[]): Subscription<IndexPrice> {
    const sub = new PushSubscription<IndexPrice>();
    const cleanups = underlyings.map((underlying) =>
      this.ws().subscribe(
        { channel: 'index-tickers', instId: `${underlying}-USD` },
        (rows) => {
          for (const row of rows) {
            if (!row.idxPx) continue;
            sub.push({
              underlying,
              price: row.idxPx,
              ts: Number(row.ts) || Date.now(),
            });
          }
        },
      ),
    );
    sub.onUnsubscribe = () => {
      for (const fn of cleanups) fn();
    };
    return sub;
  }

  /**
   * Status of the public connection (data source for the circuit breaker
   * flag); **excludes** the business connection, see below
   */
  watchStatus(): Subscription<ConnectionStatus> {
    const sub = new PushSubscription<ConnectionStatus>();
    const off = this.ws().onStatus((s) => sub.push(s));
    sub.onUnsubscribe = off;
    return sub;
  }

  /**
   * Status of the business connection (candles), reported separately from
   * {@link watchStatus} (#632).
   *
   * Not merged into watchStatus: that stream feeds the order entry's circuit
   * breaker flag, and stalled candles have frontend REST polling as a
   * fallback, so they shouldn't pause opening positions. But nobody watching
   * is not OK either — previously when the business connection dropped,
   * failed to reconnect or got kicked by 4004, the status went nowhere, and
   * candle pushes for all contracts silently stopped, showing only as "the
   * last candle updates slowly". engine publisher subscribes to this stream
   * for ALERT + counters.
   *
   * Subscribing doesn't open a connection: the pool opens one on the first
   * candle subscription; until then it pushes the pool's initial
   * `connecting` (no connection to vouch), which consumers shouldn't treat as
   * an anomaly.
   */
  watchCandleStatus(): Subscription<ConnectionStatus> {
    const sub = new PushSubscription<ConnectionStatus>();
    const off = this.businessWs().onStatus((s) => sub.push(s));
    sub.onUnsubscribe = off;
    return sub;
  }

  async close(): Promise<void> {
    this.wsConn?.close();
    this.wsConn = undefined;
    this.businessConn?.close();
    this.businessConn = undefined;
    this.instrumentsCache.clear();
  }
}

/** An interval OKX has no bar for is a caller bug, not an upstream outage */
function okxBarOrThrow(interval: ChartInterval): string {
  const bar = candleIntervalToOkxBar(interval);
  if (bar === undefined)
    throw new UnsupportedError(
      'okx',
      'candles',
      `okx has no candle bar for ${interval}`,
    );
  return bar;
}
