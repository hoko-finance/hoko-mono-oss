import type {
  Candle,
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
  Ticker,
} from '@hoko/schemas';
import { isOptionListed } from '@hoko/schemas';
import type {
  IndexPrice,
  PriceLimit,
  PublicMarketClient,
} from '../../core/clients';
import { ExchangeUnavailableError, RateLimitError } from '../../core/errors';
import { publicGet } from '../../core/public-rest';
import type { AdapterConfig } from '../../core/registry';
import {
  type ConnectionStatus,
  PushSubscription,
  type Subscription,
} from '../../core/subscription';
import {
  type DeribitChartData,
  type DeribitRawError,
  dec,
  deribitChartResolution,
  deribitChartWindow,
  deribitErrorRaw,
  deribitIndexName,
  deribitOptionNameToSymbol,
  mapDeribitChartData,
  refToDeribitInstrumentName,
  symbolToDeribitOptionName,
} from './map';
import { DeribitPublicWs } from './ws-public';

export {
  deribitDateToUnified,
  deribitOptionNameToSymbol,
  symbolToDeribitOptionName,
} from './map';

const DEFAULT_REST = 'https://www.deribit.com';
/**
 * History data domain: public fills of expired contracts can only be found
 * here (see getFillIndexPrice)
 */
const HISTORY_REST = 'https://history.deribit.com';
const DEFAULT_WS = 'wss://www.deribit.com/ws/api/v2';
const TEST_WS = 'wss://test.deribit.com/ws/api/v2';

/** JSON-RPC over HTTP envelope (public endpoints; GET suffices) */
interface DeribitEnvelope<T> {
  result?: T;
  error?: DeribitRawError;
}

/** Fields of interest from /public/get_instruments (kind=option) */
interface DeribitOptionInstrument {
  // Coin-margined BTC-8AUG25-100000-C (day not zero-padded) / USD-margined
  // BTC_USDC-8AUG25-100000-C
  instrument_name: string;
  base_currency: string;
  quote_currency: string;
  // BTC/ETH for coin-margined, USDC for USD-margined
  settlement_currency?: string;
  is_active: boolean;
  expiration_timestamp: number; // ms
  strike: number;
  option_type: 'call' | 'put';
  tick_size: number;
  /**
   * Price step bands: the step gets coarser when the quote is above
   * above_price (present on all options)
   */
  tick_size_steps?: { above_price: number; tick_size: number }[];
  // 1 contract = contract_size base (BTC/ETH 1, SOL/HYPE 10, XRP 1000)
  contract_size: number;
  // In base (BTC 0.1 / ETH 1); also the quantity step
  min_trade_amount: number;
}

/** Fields used from /public/get_book_summary_by_currency (kind=option) */
interface DeribitBookSummary {
  instrument_name: string;
  bid_price: number | null;
  ask_price: number | null;
  // Premium: fraction of spot for coin-margined, absolute USDC price for
  // USD-margined (both per 1 base)
  mark_price: number;
  mark_iv?: number; // percentage (55.2 = 55.2%)
  open_interest: number; // in base
  volume: number; // in base (24h)
  underlying_price?: number;
  creation_timestamp: number;
}

// ---------- Black-Scholes (r=0) ----------
// Deribit's public summary has no Greeks, so derive them from mark IV

/**
 * Standard normal CDF (Abramowitz–Stegun approximation, precision ~1e-7;
 * enough for display and band filtering)
 */
function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
  const p =
    d *
    t *
    (0.31938153 +
      t *
        (-0.356563782 +
          t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

/**
 * The two underlying prices in an option quote **serve different purposes
 * and must not be mixed** (#216).
 *
 * - `spot` (→ `OptionQuote.underlyingPrice`): the underlying's USD
 *   **index**. Consumers use it to convert coin-margined premiums to USD,
 *   compute "break-even needs x% rise", and draw the current-price line on
 *   the strike ladder; the amend dialog labels it "指数价" (Index price)
 *   outright; OKX fills in `idxPx` too.
 * - `forward` (→ input to {@link bsGreeks}): Deribit's `underlying_price`,
 *   which the docs define as "underlying price for implied volatility
 *   calculations", with `underlying_index` being "Name of the underlying
 *   future, or index_price" — the (synthetic) **futures price** for that
 *   expiry. `bsGreeks` has no rate term (Black-76), so S must be the
 *   forward; substituting the index systematically biases the delta of
 *   long-dated contracts.
 *
 * Both used to take `underlying_price ?? index`, giving the frontend the
 * forward as spot. Live comparison 2026-09-28: within a week <0.05% apart,
 * quarterly +1.3% (BTC) / +1.0% (ETH), one year +5.3% / +4.4% — the USD
 * cost of a one-year contract was overstated by ~5%, and the break-even
 * rise understated by the same amount.
 *
 * If one is missing, fall back to the other: better a slightly off basis
 * than a 0 — novice matching skips every candidate when `spot > 0` fails,
 * and greeks aren't computed at all when S=0.
 */
export function optionRefPrices(
  indexPrice: number | null | undefined,
  underlyingPrice: number | null | undefined,
): { spot: number; forward: number } {
  const idx = indexPrice != null && indexPrice > 0 ? indexPrice : undefined;
  const fwd =
    underlyingPrice != null && underlyingPrice > 0
      ? underlyingPrice
      : undefined;
  return { spot: idx ?? fwd ?? 0, forward: fwd ?? idx ?? 0 };
}

/**
 * BS Greeks: vega per 1% vol, theta per day (same basis as OKX
 * opt-summary)
 */
export function bsGreeks(
  spot: number,
  strike: number,
  ivFraction: number,
  yearsToExpiry: number,
  type: 'call' | 'put',
): { delta: string; gamma: string; vega: string; theta: string } | undefined {
  if (!(spot > 0) || !(strike > 0) || !(ivFraction > 0) || !(yearsToExpiry > 0))
    return undefined;
  const sqrtT = Math.sqrt(yearsToExpiry);
  const d1 =
    (Math.log(spot / strike) +
      ((ivFraction * ivFraction) / 2) * yearsToExpiry) /
    (ivFraction * sqrtT);
  const pdf = Math.exp((-d1 * d1) / 2) / Math.sqrt(2 * Math.PI);
  const delta = type === 'call' ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = pdf / (spot * ivFraction * sqrtT);
  const vega = (spot * pdf * sqrtT) / 100;
  const theta = -((spot * pdf * ivFraction) / (2 * sqrtT)) / 365;
  return {
    delta: dec(delta),
    gamma: dec(gamma),
    vega: dec(vega),
    theta: dec(theta),
  };
}

/**
 * ticker.{instrument}.100ms notification payload (options include
 * greeks/iv/underlying price, perps include mark price)
 */
interface DeribitTickerData {
  instrument_name: string;
  best_bid_price: number | null;
  best_bid_amount?: number;
  best_ask_price: number | null;
  best_ask_amount?: number;
  last_price: number | null;
  mark_price: number;
  mark_iv?: number;
  index_price?: number;
  underlying_price?: number;
  open_interest?: number;
  greeks?: { delta: number; gamma: number; vega: number; theta: number };
  stats?: { volume: number | null; price_change: number | null };
  /**
   * Audit T3: the order price range currently allowed for this contract
   * (rolled by Deribit along with the mark price)
   */
  min_price?: number;
  max_price?: number;
  timestamp: number;
}

/**
 * `Ticker.lastTradePrice`: the **real** last trade price, absent if none
 * (Discussion #294).
 *
 * The `last` cell is `last_price ?? mark_price` — never-traded contracts
 * (illiquid strikes, especially freshly listed expiries) have a null
 * `last_price`, so the market panel has a number to show. That fallback is
 * right for the panel and wrong for **trigger evaluation**: engine's
 * `premium_last` source promises "judge by the option's own last trade
 * price", and letting it read a mark price is a silent track switch (the
 * flip side of the audit H9 kind of incident).
 * So the real trade price gets its own cell, and `last` is untouched.
 */
function lastTradeField(t: DeribitTickerData): { lastTradePrice?: string } {
  return t.last_price != null && t.last_price > 0
    ? { lastTradePrice: dec(t.last_price) }
    : {};
}

/**
 * Deribit public market data client (REST + public WS, option path).
 * REST: getInstruments(option) / getOptionExpiries / getOptionChain /
 * getOrderBook.
 * WS (watch*): ticker/book/price_index channels (connection layer in
 * ws-public.ts).
 * TODO: spot and perp REST market data.
 */
/**
 * Rate-limit JSON-RPC codes (same definition as rest-private's
 * RATE_LIMIT_CODES)
 */
const DERIBIT_RATE_LIMIT_CODES = new Set([10028]);

export class DeribitPublicMarketClient implements PublicMarketClient {
  readonly exchange = 'deribit' as const;
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly timeoutMs: number | undefined;
  private wsConn?: DeribitPublicWs;
  /** In-memory instruments cache (metadata changes very rarely) */
  private instrumentsCache = new Map<
    string,
    { exp: number; data: InstrumentMeta[] }
  >();
  /**
   * In-flight request dedupe: concurrent calls while the cache is empty
   * share one request (get_instruments is very tightly rate-limited)
   */
  private instrumentsInflight = new Map<string, Promise<InstrumentMeta[]>>();
  private static readonly INSTRUMENTS_TTL_MS = 5 * 60_000;

  constructor(config?: AdapterConfig) {
    this.baseUrl = config?.endpoints?.rest ?? DEFAULT_REST;
    this.timeoutMs = config?.publicRestTimeoutMs;
    // The Test environment's market data is fully isolated from live: an
    // explicit ws override wins, otherwise derived from the rest domain
    this.wsUrl =
      config?.endpoints?.ws ??
      (this.baseUrl.includes('test.deribit.com') ? TEST_WS : DEFAULT_WS);
  }

  /**
   * WS connection layer built lazily: REST-only users (api) never open a WS
   * connection
   */
  private ws(): DeribitPublicWs {
    if (!this.wsConn) this.wsConn = new DeribitPublicWs(this.wsUrl);
    return this.wsConn;
  }

  private async get<T>(
    path: string,
    params: Record<string, string>,
    /**
     * Domain override (currently only for historical fills; see
     * getFillIndexPrice)
     */
    baseUrl: string = this.baseUrl,
  ): Promise<T> {
    const qs = `?${new URLSearchParams(params)}`;
    const { res, body: parsed } = await publicGet(
      'deribit',
      `${baseUrl}${path}${qs}`,
      path,
      { timeoutMs: this.timeoutMs },
    );
    if (res.status === 429) {
      throw new RateLimitError('deribit', `deribit rate limited: ${path}`);
    }
    const body = parsed as DeribitEnvelope<T> | undefined;
    /**
     * Rate limiting on Deribit is a **JSON-RPC error body**, with no promise
     * of an accompanying HTTP 429 (`articles/rate-limits.md`;
     * `10028 too_many_requests`). The private side has always judged by
     * code, while the public side used to recognize only 429 — so market
     * data rate limits were classified as ExchangeUnavailable, and upper
     * layers tripped the circuit breaker for an "exchange failure" instead of
     * backing off and retrying (audit 2026-09-09 M-D3).
     */
    if (body?.error && DERIBIT_RATE_LIMIT_CODES.has(body.error.code)) {
      throw new RateLimitError(
        'deribit',
        `deribit rate limited ${body.error.code}: ${path}`,
      );
    }
    if (!res.ok || !body || body.error || body.result === undefined) {
      // The real cause is in error.data; message is often just a generic text
      // like "Invalid params"
      const raw = body?.error
        ? deribitErrorRaw(body.error)
        : { code: String(res.status), message: `http ${res.status}` };
      throw new ExchangeUnavailableError(
        'deribit',
        `deribit api error: ${raw.code} ${raw.message}${raw.reason ? ` — ${raw.reason}` : ''}`,
        raw,
      );
    }
    return body.result;
  }

  // ---------- REST ----------

  async getInstruments(type: MarketType): Promise<InstrumentMeta[]> {
    if (type !== 'option') {
      throw new ExchangeUnavailableError(
        'deribit',
        `getInstruments(${type}): TODO`,
      );
    }
    const key = `instruments:${type}`;
    const hit = this.instrumentsCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.data;
    // Concurrent calls at the same moment share one request: this endpoint is
    // very tightly rate-limited (see below), and on cold start
    // getOptionChain / getOptionExpiries / watchOptionQuotes arrive together;
    // the result cache alone can't stop them — it's still empty then.
    const inflight = this.instrumentsInflight.get(key);
    if (inflight) return inflight;

    const task = (async () => {
      // `currency=any` fetches all margin currencies in one request
      // (coin-margined BTC/ETH + the USD-margined USDC bucket) rather than
      // fanning out three per currency: **this endpoint has its own rate limit
      // — 1 req/10s, burst 5** (see
      // references/market-data.md#public-get-instruments); three in parallel
      // plus concurrent callers would blow through the burst. The USDC bucket
      // also has underlyings not yet offered (AVAX/TRX…), filtered by schemas'
      // OPTION_SETTLES_BY_EXCHANGE; those outside the list don't appear on the
      // chain.
      const raw = await this.get<DeribitOptionInstrument[]>(
        '/api/v2/public/get_instruments',
        { currency: 'any', kind: 'option', expired: 'false' },
      );
      return raw
        .filter((r) =>
          isOptionListed(
            'deribit',
            r.base_currency,
            (r.settlement_currency ?? r.base_currency) === r.base_currency
              ? 'coin'
              : 'usd',
          ),
        )
        .map((inst): InstrumentMeta => {
          const underlying = inst.base_currency as OptionUnderlying;
          const settleCcy = inst.settlement_currency ?? inst.base_currency;
          return {
            ref: {
              exchange: 'deribit',
              marketType: 'option',
              symbol: deribitOptionNameToSymbol(inst.instrument_name),
            },
            rawSymbol: inst.instrument_name,
            base: inst.base_currency,
            quote: inst.quote_currency,
            settle: settleCcy,
            status: inst.is_active ? 'live' : 'suspended',
            tickSize: dec(inst.tick_size),
            // High-price bands have coarser steps than the base tick, and
            // all Deribit options carry them (measured 986/986). Mapping only
            // tick_size used to drop them — anyone aligning order prices with
            // tickSize would hit `-32602 must conform to tick size`. The place
            // side uses the private instMeta (see deribitTickFor in map.ts);
            // this is added so the public side tells the truth too.
            ...(inst.tick_size_steps?.length
              ? {
                  tickSizeSteps: inst.tick_size_steps.map((s) => ({
                    abovePrice: dec(s.above_price),
                    tickSize: dec(s.tick_size),
                  })),
                }
              : {}),
            lotSize: dec(inst.min_trade_amount),
            minTradeSize: dec(inst.min_trade_amount),
            contractMultiplier: dec(inst.contract_size),
            option: {
              underlying,
              settle: settleCcy === inst.base_currency ? 'coin' : 'usd',
              strike: dec(inst.strike),
              expiryTs: inst.expiration_timestamp,
              type: inst.option_type,
            },
          };
        });
    })();

    this.instrumentsInflight.set(key, task);
    try {
      const data = await task;
      this.instrumentsCache.set(key, {
        exp: Date.now() + DeribitPublicMarketClient.INSTRUMENTS_TTL_MS,
        data,
      });
      return data;
    } finally {
      // Clear it on failure too, otherwise this key would be pinned forever by
      // one failed request
      this.instrumentsInflight.delete(key);
    }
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
    const [instruments, summaries, index] = await Promise.all([
      this.getInstruments('option'),
      this.get<DeribitBookSummary[]>(
        '/api/v2/public/get_book_summary_by_currency',
        {
          // USD-margined books are all under currency=USDC; coin-margined by
          // the underlying coin
          currency: settle === 'usd' ? 'USDC' : underlying,
          kind: 'option',
        },
      ),
      this.get<{ index_price: number }>('/api/v2/public/get_index_price', {
        index_name: `${underlying.toLowerCase()}_${settle === 'usd' ? 'usdc' : 'usd'}`,
      }),
    ]);

    const summaryBy = new Map(summaries.map((s) => [s.instrument_name, s]));
    const indexPrice = index.index_price;

    const quotes: OptionQuote[] = [];
    for (const meta of instruments) {
      if (
        meta.option?.underlying !== underlying ||
        meta.option.expiryTs !== expiryTs
      )
        continue;
      if (meta.option.settle !== settle) continue;
      if (meta.status !== 'live') continue;
      const summary = summaryBy.get(meta.rawSymbol);
      if (!summary) continue;

      // Spot goes to the frontend, forward to greeks; see optionRefPrices
      // (#216)
      const { spot, forward } = optionRefPrices(
        indexPrice,
        summary.underlying_price,
      );
      // Deribit's mark_iv is a percentage; unified to a fraction.
      // When missing, **don't plug 0 into bsGreeks** — zero volatility yields
      // a step-shaped delta (0 or 1) and constant-0 gamma/vega, a
      // normal-looking fake value, far more dangerous than absence. Better to
      // give no greeks (the field is optional anyway). Measured, this branch
      // is never entered (2026-09-09: BTC 986/986, ETH 790/790, USDC
      // 3384/3384 all carry non-zero mark_iv); kept as a fallback.
      const iv = summary.mark_iv;
      const ivFraction =
        iv != null && Number.isFinite(iv) ? iv / 100 : undefined;
      const greeks =
        ivFraction !== undefined && ivFraction > 0
          ? bsGreeks(
              forward,
              Number(meta.option.strike),
              ivFraction,
              (expiryTs - Date.now()) / (365 * 86_400_000),
              meta.option.type,
            )
          : undefined;

      quotes.push({
        ref: meta.ref,
        // book summary has prices but no sizes: size isn't filled (= unknown);
        // don't use 0 as a placeholder (#215).
        // For depth read the order book (getOrderBook / watchOrderBook); live
        // sizes on the chain go via watchOptionQuotes (the ticker carries
        // best_bid/ask_amount)
        bid:
          summary.bid_price != null && summary.bid_price > 0
            ? { price: dec(summary.bid_price) }
            : undefined,
        ask:
          summary.ask_price != null && summary.ask_price > 0
            ? { price: dec(summary.ask_price) }
            : undefined,
        markPrice: dec(summary.mark_price),
        markIv: dec(ivFraction ?? 0),
        ...(greeks ? { greeks } : {}),
        openInterest: dec(summary.open_interest),
        volume24h: dec(summary.volume),
        underlyingPrice: dec(spot),
        quoteTs: summary.creation_timestamp,
        contractMultiplier: meta.contractMultiplier,
        minTradeSize: meta.minTradeSize,
        lotSize: meta.lotSize,
      });
    }

    return { exchange: 'deribit', underlying, settle, expiryTs, quotes };
  }

  /**
   * Single-contract ticker (public/ticker): shared by options/perps; `last`
   * falls back to the mark price when absent, and the real trade price goes
   * out separately as `lastTradePrice` (the `premium_last` trigger source
   * only reads that; see below).
   */
  async getTicker(ref: InstrumentRef): Promise<Ticker> {
    const t = await this.get<DeribitTickerData>('/api/v2/public/ticker', {
      instrument_name: refToDeribitInstrumentName(ref),
    });
    return {
      ref,
      last: dec(t.last_price ?? t.mark_price),
      ...lastTradeField(t),
      bid: t.best_bid_price != null ? dec(t.best_bid_price) : '0',
      ask: t.best_ask_price != null ? dec(t.best_ask_price) : '0',
      markPrice: dec(t.mark_price),
      ...(t.index_price != null ? { indexPrice: dec(t.index_price) } : {}),
      volume24h: dec(t.stats?.volume ?? 0),
      change24hPct: dec(t.stats?.price_change ?? 0),
      ts: t.timestamp,
    };
  }
  async getTickers(_type: MarketType): Promise<Ticker[]> {
    throw new ExchangeUnavailableError('deribit', 'getTickers: TODO');
  }

  /**
   * Current price limit band (audit T3): Deribit's ticker carries
   * min_price / max_price directly; no separate endpoint needed.
   *
   * **Out-of-band orders are rejected, not clamped.** The official spec says
   * of these two fields "Any buy orders you submit higher than this price,
   * will be **clamped** to this maximum" — which doesn't match measurement:
   * on Deribit Test (2026-09-09) placing at `max_price×3` returned
   * `10007 price_too_high` (with the band's upper edge in `data`), and the
   * order never landed. So there's **no need** to read back the fill price
   * after placing for "possibly silently repriced".
   * `10005 price_too_low` and `10007` both map to `PRICE_OUT_OF_RANGE` in
   * DERIBIT_ORDER_REJECT_REASONS.
   */
  async getPriceLimit(ref: InstrumentRef): Promise<PriceLimit> {
    const t = await this.get<DeribitTickerData>('/api/v2/public/ticker', {
      instrument_name: refToDeribitInstrumentName(ref),
    });
    const out: PriceLimit = {};
    if (t.max_price != null && t.max_price > 0) out.maxBuy = dec(t.max_price);
    if (t.min_price != null && t.min_price > 0) out.minSell = dec(t.min_price);
    return out;
  }

  /**
   * Underlying USD index price (public/get_index_price; same basis as
   * watchIndexPrices)
   */
  /**
   * Delivery price of an expired option (epic #1997):
   * `public/get_delivery_prices` (`market-data.md#public-get-delivery-prices`),
   * one delivery price per day for an index, newest first (`count` ≤ 1000).
   * Deribit options expire at 08:00 UTC, so the expiry's UTC date names the
   * record. Coin-margined options settle on `btc_usd` / `eth_usd`
   * (`deribitIndexName`); USDC-settled ones (`BTC_USDC-…`) on `btc_usdc`.
   * Measured 2026-12-05: btc_usd 2026-12-05 → 44857.87.
   */
  async getOptionDeliveryPrice(
    ref: InstrumentRef,
    expiryTs: number,
  ): Promise<string | undefined> {
    const head = ref.symbol.split('-')[0] ?? '';
    const [base = '', linear] = head.split('_');
    const indexName = linear
      ? `${base}_${linear}`.toLowerCase()
      : deribitIndexName(base);
    const date = new Date(expiryTs).toISOString().slice(0, 10);
    const days = Math.floor((Date.now() - expiryTs) / 86_400_000);
    const res = await this.get<{
      data: { date: string; delivery_price: number }[];
    }>('/api/v2/public/get_delivery_prices', {
      index_name: indexName,
      count: String(Math.min(1000, Math.max(2, days + 3))),
    });
    const hit = res.data.find((d) => d.date === date);
    return hit && hit.delivery_price > 0 ? dec(hit.delivery_price) : undefined;
  }

  async getIndexPrice(underlying: OptionUnderlying): Promise<string> {
    const index = await this.get<{ index_price: number }>(
      '/api/v2/public/get_index_price',
      { index_name: deribitIndexName(underlying) },
    );
    if (!(index.index_price > 0)) {
      throw new ExchangeUnavailableError(
        'deribit',
        `index price not found: ${underlying}`,
      );
    }
    return dec(index.index_price);
  }
  /**
   * Index price at the moment of a historical fill (#775): **exact value**.
   *
   * `public/get_last_trades_by_instrument_and_time` (`market-data.md`)
   * returns all public trades of the contract, each with `trade_id` and
   * `index_price` (Index Price at the moment of trade) — this account's
   * fills are among them, so fetching by trade_id gives the same number the
   * private endpoint would have given then. The time window is 2 seconds
   * either side of the fill: public trades and private reports share a
   * timestamp source, and the window only leaves room for millisecond
   * rounding; option trades are sparse, so the 1000-row cap is enough.
   *
   * **Fills of expired contracts can't be found on the main domain**
   * (measured 2026-09-30: the main domain returns an empty list for expired
   * contracts and old time windows, without error); they need the history
   * data domain `history.deribit.com`, same method, same fields (measured to
   * return `trade_id` + `index_price`, including the expired
   * `BTC-12SEP26-83000-C`). This repo's docs mirror doesn't cover that
   * domain; measurement prevails.
   * **The Test environment has no history domain**: old fills of Test
   * accounts can't be backfilled, and undefined is returned honestly.
   */
  async getFillIndexPrice(args: {
    symbol: string;
    fillId: string;
    ts: number;
  }): Promise<string | undefined> {
    const params = {
      instrument_name: symbolToDeribitOptionName(args.symbol),
      start_timestamp: String(args.ts - 2_000),
      end_timestamp: String(args.ts + 2_000),
      count: '1000',
      sorting: 'asc',
    };
    const path = '/api/v2/public/get_last_trades_by_instrument_and_time';
    const bases = [this.baseUrl];
    if (this.baseUrl === DEFAULT_REST) bases.push(HISTORY_REST);
    for (const base of bases) {
      const res = await this.get<{
        trades: { trade_id: string; index_price?: number }[];
      }>(path, params, base);
      const hit = res.trades.find((t) => t.trade_id === args.fillId);
      if (hit && Number(hit.index_price) > 0) {
        return dec(hit.index_price as number);
      }
    }
    return undefined;
  }

  async getOrderBook(ref: InstrumentRef, depth = 20): Promise<OrderBook> {
    if (ref.marketType !== 'option') {
      throw new ExchangeUnavailableError(
        'deribit',
        `getOrderBook(${ref.marketType}): TODO`,
      );
    }
    // Option book amount is base quantity (not contracts), same basis as the
    // unified model; no conversion needed
    const raw = await this.get<{
      bids: [number, number][];
      asks: [number, number][];
      timestamp: number;
    }>('/api/v2/public/get_order_book', {
      instrument_name: symbolToDeribitOptionName(ref.symbol),
      depth: String(depth),
    });
    const level = ([px, sz]: [number, number]): [string, string] => [
      dec(px),
      dec(sz),
    ];
    return {
      ref,
      bids: raw.bids.map(level),
      asks: raw.asks.map(level),
      ts: raw.timestamp,
    };
  }
  async getFundingRate(_ref: InstrumentRef): Promise<FundingRate> {
    throw new ExchangeUnavailableError('deribit', 'getFundingRate: TODO');
  }

  /**
   * Trade-price candles via `/public/get_tradingview_chart_data` (#1369, used
   * by the pro options chart). Only trade price: Deribit keeps no mark-price
   * candles (`get_mark_price_history` holds ~5 minutes of points, and only
   * for the options in the vol index — measured 2026-11-04), so there's no
   * `getReferenceCandles` here. Windowing, 4H grouping and the strictly-less
   * `before` are in map.ts (`deribitChartWindow` / `mapDeribitChartData`).
   */
  async getCandles(
    ref: InstrumentRef,
    interval: ChartInterval,
    limit = 300,
    opts?: { before?: number },
  ): Promise<Candle[]> {
    const before = opts?.before;
    const n = Math.min(300, Math.max(1, limit));
    const { start, end } = deribitChartWindow(interval, n, before, Date.now());
    const raw = await this.get<DeribitChartData>(
      '/api/v2/public/get_tradingview_chart_data',
      {
        instrument_name: refToDeribitInstrumentName(ref),
        resolution: deribitChartResolution(interval).resolution,
        start_timestamp: String(start),
        end_timestamp: String(end),
      },
    );
    // The aligned start can reach one candle further back than asked for
    return mapDeribitChartData(raw, interval, before).slice(-n);
  }

  // ---------- WebSocket ----------

  /**
   * Ticker stream: ticker.{instrument}.100ms. Shared by options and perps;
   * last falls back to the mark price when absent (illiquid strikes may go
   * long without trades), consumed directly by the premium trigger source
   * and chase orders; the `premium_last` source reads the separate
   * `lastTradePrice` cell (see lastTradeField).
   */
  watchTickers(refs: InstrumentRef[]): Subscription<Ticker> {
    const sub = new PushSubscription<Ticker>();
    const cleanups = refs.map((ref) =>
      this.ws().subscribe(
        `ticker.${refToDeribitInstrumentName(ref)}.100ms`,
        (data) => {
          const t = data as DeribitTickerData;
          sub.push({
            ref,
            last: dec(t.last_price ?? t.mark_price),
            ...lastTradeField(t),
            bid: t.best_bid_price != null ? dec(t.best_bid_price) : '0',
            ask: t.best_ask_price != null ? dec(t.best_ask_price) : '0',
            markPrice: dec(t.mark_price),
            ...(t.index_price != null
              ? { indexPrice: dec(t.index_price) }
              : {}),
            volume24h: dec(t.stats?.volume ?? 0),
            change24hPct: dec(t.stats?.price_change ?? 0),
            ts: t.timestamp,
          });
        },
      ),
    );
    sub.onUnsubscribe = () => {
      for (const fn of cleanups) fn();
    };
    return sub;
  }

  /**
   * Order book stream: book.{instrument}.none.{depth}.100ms (grouped
   * snapshots; depth snapped to 1/10/20)
   */
  watchOrderBook(ref: InstrumentRef, depth = 10): Subscription<OrderBook> {
    const sub = new PushSubscription<OrderBook>();
    const allowed = depth <= 1 ? 1 : depth <= 10 ? 10 : 20;
    const cleanup = this.ws().subscribe(
      `book.${refToDeribitInstrumentName(ref)}.none.${allowed}.100ms`,
      (data) => {
        const book = data as {
          bids: [number, number][];
          asks: [number, number][];
          timestamp: number;
        };
        const level = ([px, sz]: [number, number]): [string, string] => [
          dec(px),
          dec(sz),
        ];
        sub.push({
          ref,
          bids: book.bids.map(level),
          asks: book.asks.map(level),
          ts: book.timestamp,
        });
      },
    );
    sub.onUnsubscribe = cleanup;
    return sub;
  }

  /**
   * Live option chain quotes: subscribes the ticker channel for every
   * contract of the expiry (Deribit option tickers carry
   * greeks/mark_iv/open interest/underlying price, so a single channel makes
   * a complete OptionQuote).
   * Both margin families (coin/usd) are merged into the same stream;
   * consumers distinguish by ref.symbol.
   * The contract list comes from REST metadata (5min cache); newly listed
   * contracts are subscribed within one cache cycle at the latest.
   */
  watchOptionQuotes(
    underlying: OptionUnderlying,
    expiryTs: number,
  ): Subscription<OptionQuote> {
    const sub = new PushSubscription<OptionQuote>();
    const cleanups: (() => void)[] = [];
    const subscribed = new Set<string>();
    let closed = false;

    const subscribeInstruments = async (): Promise<void> => {
      const instruments = await this.getInstruments('option');
      if (closed) return;
      for (const meta of instruments) {
        if (
          meta.option?.underlying !== underlying ||
          meta.option.expiryTs !== expiryTs ||
          meta.status !== 'live' ||
          subscribed.has(meta.rawSymbol)
        ) {
          continue;
        }
        subscribed.add(meta.rawSymbol);
        cleanups.push(
          this.ws().subscribe(`ticker.${meta.rawSymbol}.100ms`, (data) => {
            const t = data as DeribitTickerData;
            // greeks come straight from the ticker; only spot (index) is taken
            // here; see optionRefPrices (#216)
            const { spot } = optionRefPrices(t.index_price, t.underlying_price);
            sub.push({
              ref: meta.ref,
              bid:
                t.best_bid_price != null && t.best_bid_price > 0
                  ? {
                      price: dec(t.best_bid_price),
                      // No size means not filled, same as getOptionChain
                      // (#215)
                      ...(t.best_bid_amount != null
                        ? { size: dec(t.best_bid_amount) }
                        : {}),
                    }
                  : undefined,
              ask:
                t.best_ask_price != null && t.best_ask_price > 0
                  ? {
                      price: dec(t.best_ask_price),
                      // No size means not filled, same as getOptionChain
                      // (#215)
                      ...(t.best_ask_amount != null
                        ? { size: dec(t.best_ask_amount) }
                        : {}),
                    }
                  : undefined,
              markPrice: dec(t.mark_price),
              // Percentage → fraction, same basis as the REST chain
              markIv: dec((t.mark_iv ?? 0) / 100),
              greeks: t.greeks
                ? {
                    delta: dec(t.greeks.delta),
                    gamma: dec(t.greeks.gamma),
                    vega: dec(t.greeks.vega),
                    theta: dec(t.greeks.theta),
                  }
                : undefined,
              openInterest: dec(t.open_interest ?? 0),
              volume24h: dec(t.stats?.volume ?? 0),
              underlyingPrice: dec(spot),
              quoteTs: t.timestamp,
              contractMultiplier: meta.contractMultiplier,
              minTradeSize: meta.minTradeSize,
              lotSize: meta.lotSize,
            });
          }),
        );
      }
    };

    void subscribeInstruments().catch((e) => {
      console.warn(
        `[deribit-ws] watchOptionQuotes setup failed ${underlying}@${expiryTs}: ${e instanceof Error ? e.message : e}`,
      );
    });
    // Subscribe newly listed contracts (strike grid expansion); whole-expiry
    // delisting is handled by consumers unsubscribing
    const timer = setInterval(() => {
      void subscribeInstruments().catch(() => {});
    }, 60_000);
    sub.onUnsubscribe = () => {
      closed = true;
      clearInterval(timer);
      for (const fn of cleanups) fn();
    };
    return sub;
  }

  /**
   * Index price stream: deribit_price_index.{index} (same index name table
   * as getIndexPrice)
   */
  watchIndexPrices(underlyings: OptionUnderlying[]): Subscription<IndexPrice> {
    const sub = new PushSubscription<IndexPrice>();
    const cleanups = underlyings.map((underlying) =>
      this.ws().subscribe(
        `deribit_price_index.${deribitIndexName(underlying)}`,
        (data) => {
          const p = data as { price: number; timestamp: number };
          if (!(p.price > 0)) return;
          sub.push({
            underlying,
            price: dec(p.price),
            ts: p.timestamp,
          });
        },
      ),
    );
    sub.onUnsubscribe = () => {
      for (const fn of cleanups) fn();
    };
    return sub;
  }

  watchStatus(): Subscription<ConnectionStatus> {
    const sub = new PushSubscription<ConnectionStatus>();
    const off = this.ws().onStatus((s) => sub.push(s));
    sub.onUnsubscribe = off;
    return sub;
  }

  async close(): Promise<void> {
    this.wsConn?.close();
    this.wsConn = undefined;
    this.instrumentsCache.clear();
    this.instrumentsInflight.clear();
  }
}
