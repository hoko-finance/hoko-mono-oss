import {
  ExchangeUnavailableError,
  marketEnvTag as envTag,
  getAdapter,
  marketEnvFor,
  type PublicMarketClient,
  publicEnvConfig,
} from '@hoko/exchange-adapters';
import {
  type Candle,
  type CandleInterval,
  type CandlePriceType,
  type ChartInterval,
  chartIntervalMs,
  type ExchangeId,
  type InstrumentRef,
  type OptionCandlePriceType,
  type OptionSettle,
  type OptionUnderlying,
} from '@hoko/schemas';

/**
 * Public market client singletons (one per "exchange × market environment").
 * The first path has api connecting to the adapter directly; market data
 * later moves to engine (WS + Redis pub/sub fanout), and this switches to
 * reading Redis.
 */
const clients = new Map<string, PublicMarketClient>();

/**
 * simulated decides which public market data to read: executable pricing for
 * demo trading accounts (order book for placing/closing) must read the demo
 * environment; reading the live book would price against counterparties
 * that don't exist. Which exchanges have separate environments and how to
 * switch is decided in one place, adapters' core/market-env (shared by api /
 * engine / fanout channel names).
 */
export function getPublicClient(
  exchange: ExchangeId,
  opts?: { simulated?: boolean },
): PublicMarketClient {
  const env = marketEnvFor(exchange, opts?.simulated);
  const key = `${exchange}${envTag(env)}`;
  let client = clients.get(key);
  if (!client) {
    client = getAdapter(exchange).createPublicClient(
      publicEnvConfig(exchange, env),
    );
    clients.set(key, client);
  }
  return client;
}

/**
 * Environment bucket suffix for market cache keys. Demo trading and live are
 * two data sets; without bucketing, demo quotes would be fed to live users
 * and vice versa. Same source as getPublicClient's decision; the two must not
 * each have their own.
 */
export function marketEnvTag(
  exchange: ExchangeId,
  simulated?: boolean,
): string {
  return envTag(marketEnvFor(exchange, simulated));
}

/**
 * Option chain cache key: shared by GET /chain, simple-mode matching and the
 * pro-mode order's on-chain validation, so polling and order placement
 * converge on the same exchange request. Environment bucketing as above.
 */
export function optionChainCacheKey(
  exchange: ExchangeId,
  simulated: boolean,
  underlying: OptionUnderlying,
  settle: OptionSettle,
  expiryTs: number,
): string {
  const tag = marketEnvTag(exchange, simulated);
  return `opt:chain:${exchange}${tag}:${underlying}:${settle}:${expiryTs}`;
}

/**
 * In-process TTL cache: converges frontend polling into low-frequency
 * exchange requests (rate-limit protection).
 * Entries are capped (audit M-2): keys are built from request params
 * (symbol/expiryTs), an unbounded space; uncapped, anonymous requests could
 * blow it up to OOM. On insert at the cap, expired entries are purged first;
 * if still over, the oldest by write order is evicted one by one (rewriting
 * an existing key moves it to the tail, so write order approximates LRU).
 * TODO: switch to Redis for multi-instance deployment (key convention
 * md:{exchange}:{...}).
 */
const store = new Map<string, { exp: number; value: unknown }>();
const MAX_ENTRIES = 2_000;

function evictForInsert(now: number): void {
  if (store.size < MAX_ENTRIES) return;
  for (const [k, v] of store) {
    if (v.exp <= now) store.delete(k);
  }
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/**
 * In-flight request ledger (single-flight): a miss on a given key hits
 * upstream only once; the rest await the same Promise. **Without it a TTL
 * cache is effectively disabled under high concurrency** — in the few
 * hundred ms between cache expiry and the upstream response every request
 * judges a miss, so upstream call volume ∝ concurrent users rather than ∝
 * symbols: 1000 people viewing one contract, each polling every 2s
 * (≈500 req/s), means every 1.5s TTL expiry sends a hundred-plus requests to
 * the exchange at once, ~4000/min, when the cache is supposed to guarantee
 * 40/min. The exchange's public API rate limit would kill this path first.
 *
 * Failures neither write the cache nor stay in the ledger (cleared in
 * `finally`); the next request retries normally. The cost is that merged
 * waiters share one failure (previously each hit separately and someone
 * might have succeeded by luck) — on market endpoints that's a good trade: a
 * few requests wait one extra 500ms round in exchange for not getting
 * blacklisted upstream.
 */
const inflight = new Map<string, Promise<unknown>>();

export async function cached<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const hit = store.get(key);
  if (hit && hit.exp > Date.now()) return hit.value as T;
  const pending = inflight.get(key);
  if (pending !== undefined) return (await pending) as T;
  const task = fn()
    .then((value) => {
      const now = Date.now();
      // Delete and reinsert so the Map iteration order (= insertion order)
      // reflects write recency; hot keys don't get evicted by mistake
      if (store.delete(key) === false) evictForInsert(now);
      store.set(key, { exp: now + ttlMs, value });
      return value;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, task);
  return await task;
}

/**
 * Cache key for /perps/candles. Both count and cursor go into the key:
 * different counts / start points are different result sets, and sharing one
 * would hand someone asking for 300 candles 100, or the first page to someone
 * paging to the second. Mark / index price (#1054) each get their own
 * `:mark` / `:index` segment — the three prices for the same contract and
 * interval are three data sets, and sharing one would draw one price as
 * another; the trade price key stays as is (no `:last`), so going live
 * doesn't invalidate every first-page cache site-wide at once.
 */
export function candlesCacheKey(args: {
  exchange: ExchangeId;
  simulated: boolean;
  symbol: string;
  interval: ChartInterval;
  count: number;
  before: number | undefined;
  priceType: CandlePriceType;
  /**
   * Option contract candles (#1369) get their own `opt:` namespace: the
   * symbol shapes don't overlap today, but a shared key space would make
   * that an accident waiting to happen. Perps keep the old `perp:` keys.
   */
  marketType?: 'perp' | 'option';
}): string {
  const { exchange, simulated, symbol, interval, count, before } = args;
  const ns = args.marketType === 'option' ? 'opt' : 'perp';
  const kind = args.priceType === 'last' ? '' : `:${args.priceType}`;
  return `${ns}:candles${kind}:${exchange}${marketEnvTag(exchange, simulated)}:${symbol}:${interval}:${count}:${before ?? 'head'}`;
}

/**
 * Fetch candles by price basis. Mark / index price exist only on exchanges
 * whose adapter implements `getReferenceCandles` (list in schemas'
 * `REFERENCE_CANDLE_EXCHANGES`; the route returns 400 by that list first);
 * reaching here without it means the list and implementation drifted, so
 * throw upstream-unavailable (502), **no fallback to trade price** — a chart
 * labeled "标记价" (Mark price) actually drawing trade price is worse than an
 * error.
 */
export function fetchPerpCandles(
  client: PublicMarketClient,
  ref: { exchange: ExchangeId; symbol: string },
  interval: CandleInterval,
  count: number,
  before: number | undefined,
  priceType: CandlePriceType,
): Promise<Candle[]> {
  return fetchCandlesByType(
    client,
    { ...ref, marketType: 'perp' },
    interval,
    count,
    before,
    priceType,
  );
}

/**
 * An option contract's own candles (#1369): same split as perps — trade price
 * through `getCandles`, mark price through `getReferenceCandles`. The route
 * has already rejected `mark` for exchanges outside
 * `OPTION_MARK_CANDLE_EXCHANGES` (OKX only, so: Deribit); reaching here without the method
 * is drift and fails as 502, never silently falls back to trade price.
 */
export function fetchOptionCandles(
  client: PublicMarketClient,
  ref: { exchange: ExchangeId; symbol: string },
  interval: ChartInterval,
  count: number,
  before: number | undefined,
  priceType: OptionCandlePriceType,
): Promise<Candle[]> {
  return fetchCandlesByType(
    client,
    { ...ref, marketType: 'option' },
    interval,
    count,
    before,
    priceType,
  );
}

function fetchCandlesByType(
  client: PublicMarketClient,
  ref: InstrumentRef,
  interval: ChartInterval,
  count: number,
  before: number | undefined,
  priceType: CandlePriceType,
): Promise<Candle[]> {
  const opts = before === undefined ? undefined : { before };
  if (priceType === 'last') {
    return client.getCandles(ref, interval, count, opts);
  }
  if (!client.getReferenceCandles) {
    return Promise.reject(
      new ExchangeUnavailableError(ref.exchange, 'getReferenceCandles: 未接入'),
    );
  }
  return client.getReferenceCandles(priceType, ref, interval, count, opts);
}

/**
 * Cache duration for /perps/candles.
 *
 * Without cursor (the latest segment) 3s: the last candle keeps moving, a
 * longer cache makes the chart "freeze", and simultaneous subscribers still
 * converge into one upstream request.
 *
 * With cursor (paging history): candles with "open < before" are all closed
 * as long as before is no later than the **current candle's** open —
 * content never changes, cache 10 minutes. This matters: history endpoints
 * have tighter rate limits than the latest segment (OKX 20 per 2s; Bitget
 * measured 429 at 8–10 per second, with only 100 candles per page), and the
 * whole site shares one egress IP; users on the same contract and interval
 * get the same earliest candle on first screen, and the cursor sequences from
 * dragging left are mostly identical, so hit rate is high. A before inside
 * the current candle (hand-crafted request) gets 3s, otherwise that unclosed
 * candle would be frozen for 10 minutes.
 */
export function candlesCacheTtlMs(
  interval: ChartInterval,
  before: number | undefined,
  now: number,
): number {
  if (before === undefined) return 3_000;
  const step = chartIntervalMs[interval];
  // Take a **guaranteed no later than** lower bound for "the current candle's
  // open": align to UTC, then step back one candle. Without stepping back,
  // for OKX daily candles (open at UTC+8 16:00) between UTC 0:00 and 16:00
  // the UTC-aligned estimate is later than the real open, and the
  // still-moving candle gets frozen for 10 minutes.
  // The real open r satisfies r ≤ now < r + step, so
  // floor(now/step)·step − step ≤ now − step < r
  const safeOpen = Math.floor(now / step) * step - step;
  return before <= safeOpen ? 600_000 : 3_000;
}
