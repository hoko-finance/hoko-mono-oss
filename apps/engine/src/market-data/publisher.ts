import type { ConnectionStatus, Subscription } from '@hoko/exchange-adapters';
import {
  type Candle,
  type CandleInterval,
  candleInterval,
  type ExchangeId,
  type InstrumentRef,
  isOptionListed,
  type MarketType,
  type OptionUnderlying,
  perpSymbol,
} from '@hoko/schemas';
import { getPublicClient, type MarketEnv } from '../lib/clients';
import { incr } from '../lib/metrics';
import { publisher, redis } from '../lib/redis';
import { errMsg, sleep } from '../lib/util';
import { reconnectDelayMs } from './price-bus';

/**
 * Market-data publishing: each (exchange × market env) holds a public WS
 * singleton (connection management lives in the adapters' ws connection
 * layer, with built-in exponential backoff + jittered reconnect); market data
 * fans out via Redis pub/sub to api, which forwards it to the frontend.
 * Integrated exchanges: OKX / Deribit / Bitget (see DEMAND_EXCHANGES).
 *
 * Channel convention (kept in sync with api/src/ws/hub.ts):
 *   md:ticker:{exchange}:{env}:{symbol}
 *   md:option:{exchange}:{env}:{underlying}:{expiryTs}
 *   md:book:{exchange}:{env}:{symbol}
 *   md:candle:{exchange}:{env}:{symbol}:{interval}
 *     (#601; interval takes candleInterval's literals)
 * env ∈ live|demo: demo trading is a separate matching book (see the
 * adapters' core/market-env), so channels must be split by env, or demo
 * accounts would receive live quotes.
 *
 * Demand-driven (public REST polling retired): core perp tickers are always
 * on; for other channels the api hub registers demand when the frontend
 * subscribes by writing `md:demand:{channel without the md: prefix}` (EX 30s,
 * renewed continuously; value = subscriber count, the admission order when
 * the budget is full, #644). This process sweeps every 5s and starts/stops
 * upstream subscriptions on demand — an expired demand key unsubscribes
 * automatically, and a restart of either api or engine converges again via
 * "subscribe → renew → sweep", with no paired on/off signaling.
 *
 * Circuit-breaker marker (read by api's order entry):
 *   engine:market-status:{exchange} = {"state":...,"since":...}, EX 30s —
 *   after engine shuts down the marker expires naturally, and api treats it
 *   as "no engine online" and doesn't trip (REST path as usual).
 *   Monitoring is always on for live only: demo connections start/stop on
 *   demand, so there is no resident connection to judge liveness by, and
 *   demo orders are therefore not subject to the breaker (fail-open, same as
 *   "no engine online").
 *   A broken status stream itself is likewise fail-open (stop renewing and
 *   let the key expire); see the status feed's onDown comment in start() —
 *   "don't know the current state" is not "judge it disconnected".
 *
 * All upstream subscriptions go through `resilientPump`: an iterator ending
 * with an error or normally always alerts + rebuilds with backoff (same
 * lesson as price-bus's Feed).
 *
 * Option chain fanout starts on demand (ensureOptionQuotes, refcounted):
 * public connections O(exchanges), subscriptions O(expiries hit); never the
 * whole chain.
 */

/**
 * Core perp tickers with always-on fanout (workbench market overview);
 * starting with OKX, the main options exchange. Lists only what the
 * workbench actually watches — Bitget has public WS, but the overview page
 * hard-codes OKX (useTickers in web/src/lib/markets.ts), and an always-on
 * connection nobody subscribes to is wasted. Pages needing Bitget data use
 * demand keys to start/stop dynamically.
 */
const CORE_TICKERS: { exchange: ExchangeId; symbols: string[] }[] = [
  {
    exchange: 'okx',
    symbols: ['BTC-USDT-PERP', 'ETH-USDT-PERP', 'SOL-USDT-PERP'],
  },
];

/**
 * Exchanges covered by the circuit-breaker marker (= an always-on public WS
 * in live watching link liveness).
 *
 * Be clear about the cost of listing one: its order entry goes from the
 * fail-open "no engine online" to being gated by the breaker — when engine
 * judges it `disconnected`, placing orders is paused (cancel/close are not
 * restricted).
 *
 * ⚠️ Listing requires **a real resident connection behind that exchange's
 * watchStatus**. okx has CORE_TICKERS, deribit connects on adapter
 * construction; bitget has neither (no always-on ticker, connections open per
 * subscription), so its `watchStatus` calls `ensureConnected()` itself.
 * Without that step the state stays at `connecting` forever and never becomes
 * `disconnected`, and an extra exchange in this table is only fake
 * protection.
 */
const STATUS_EXCHANGES: ExchangeId[] = ['okx', 'deribit', 'bitget'];

/**
 * Exchanges whose candle connection differs from the ticker one (#632):
 * OKX candles are on `/ws/v5/business`, whose disconnects don't reach
 * watchStatus; they're only visible by subscribing `watchCandleStatus`
 * separately. Bitget's kline shares the ticker connection and Deribit has no
 * candle stream, so neither is listed.
 *
 * Both envs are watched: this only logs ALERTs and writes no breaker marker,
 * so there's no "demo fail-open" concern; the connection is built lazily on
 * candle demand, and subscribing while nobody views candles just yields an
 * initial `connecting`. Don't add exchanges like deribit that "connect on
 * client construction" — that would open an extra demo connection for
 * nothing.
 */
const CANDLE_STATUS_EXCHANGES: ExchangeId[] = ['okx'];

/**
 * Candle connection status → ALERT + counter (#632).
 *
 * **One report per outage**: during reconnect backoff the underlying state
 * flips between degraded ↔ disconnected (each connect sets degraded, each
 * failure disconnected); counting "entered disconnected" would log once per
 * backoff round and turn one outage into a screenful. So remember when the
 * outage started, clear only on returning to connected, and log one line with
 * the recovery and how long pushes stopped. degraded (within the first three
 * retries) isn't reported, same basis as the breaker marker.
 *
 * No breaker marker: when candle pushes stop the frontend falls back to REST
 * polling (candle-channel.ts), and business dying shouldn't pause order
 * entry; all that's needed is "someone knows it died".
 */
export function candleStatusAlerter(
  label: string,
): (status: ConnectionStatus) => void {
  let downSince: number | undefined;
  return (status) => {
    if (status.state === 'disconnected') {
      if (downSince !== undefined) return;
      downSince = status.since;
      incr('market_data', 'candle_ws_disconnect');
      console.error(
        `[ALERT][publisher] ${label} candle ws disconnected since=${new Date(status.since).toISOString()}：K 线推送已停，前端退回 REST 轮询（不熔断下单）`,
      );
      return;
    }
    if (status.state === 'connected' && downSince !== undefined) {
      console.warn(
        `[publisher] ${label} candle ws recovered after ${Math.round((status.since - downSince) / 1000)}s`,
      );
      downSince = undefined;
    }
  };
}

/**
 * Demand keys only apply to exchanges with public WS integrated (exchange
 * names outside getAdapter are simply ignored)
 */
const DEMAND_EXCHANGES = new Set<ExchangeId>(['okx', 'deribit', 'bitget']);

const STATUS_KEY_TTL_S = 30;
const STATUS_REFRESH_MS = 10_000;

export const DEMAND_KEY_PREFIX = 'md:demand:';
const DEMAND_SWEEP_MS = 5_000;
/**
 * Dynamic subscription budget, bucketed by `{exchange}:{env}` (#642): stops a
 * flood of subscriptions from overwhelming exchange connections.
 *
 * It used to be one global bucket of 200: demo demand could crowd out live,
 * one exchange's demand could crowd out another's — while the real
 * constraint is each exchange's **own** connection count and subscription
 * rate limit; a global total maps to no upstream limit.
 * - Live, 200 per exchange: worst-case upstream pressure per exchange equals
 *   the old global 200, not amplified by bucketing;
 * - Demo, 40 per exchange: demo is for self-testing/demos; enough for one or
 *   two people to fully subscribe a page.
 * Cost: with all three exchanges maxed, engine's total fanout cap rises from
 * 200 to 3×200+3×40; tune based on the real pressure seen in
 * `dynamic_feed_over_budget:*` counters (the hub also has per-user quotas,
 * #631).
 */
const DYNAMIC_FEED_BUDGET: Record<MarketEnv, number> = { live: 200, demo: 40 };
/**
 * Order book fanout depth (per exchange): not a preference but **what
 * upstream can provide**.
 * - OKX: free public WS only has books5, so 5 levels is the ceiling;
 * - Deribit: grouped snapshots are likewise taken at 5 levels;
 * - Bitget: `books` is a 1000-level snapshot + deltas; with the adapter
 *   maintaining a local book any cut works, and 10 matches the 10 bid/ask
 *   levels the perp page's book needs (the pro options book uses only the
 *   top level; extra doesn't hurt).
 * Consumers always "use what they get" and must not assume equal depth
 * across exchanges.
 */
const BOOK_DEPTH: Partial<Record<ExchangeId, number>> = { bitget: 10 };
const DEFAULT_BOOK_DEPTH = 5;

function bookDepthFor(exchange: ExchangeId): number {
  return BOOK_DEPTH[exchange] ?? DEFAULT_BOOK_DEPTH;
}

const SYMBOL_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Demand key fragment (without the `md:demand:` prefix) → upstream
 * subscription descriptor. The channel is the contract:
 * `{kind}:{exchange}:{env}:{...}`, with the symbol suffix telling the market
 * type (…-PERP perp / …-C|-P option / anything else spot).
 * Returns null = unknown/unsupported key (no subscription; wait for the TTL
 * to expire).
 */
export function parseDemand(key: string):
  | { kind: 'ticker' | 'book'; env: MarketEnv; ref: InstrumentRef }
  | {
      kind: 'candle';
      env: MarketEnv;
      ref: InstrumentRef;
      interval: CandleInterval;
    }
  | {
      kind: 'option';
      env: MarketEnv;
      exchange: ExchangeId;
      underlying: OptionUnderlying;
      expiryTs: number;
    }
  | null {
  const [kind, exchange, env, ...rest] = key.split(':');
  if (!DEMAND_EXCHANGES.has(exchange as ExchangeId)) return null;
  if (env !== 'live' && env !== 'demo') return null;
  const ex = exchange as ExchangeId;

  if (kind === 'option') {
    const [underlying, expiryRaw] = rest;
    const expiryTs = Number(expiryRaw);
    if (
      // Underlyings are allowed per the exchange's list
      // (OPTION_SETTLES_BY_EXCHANGE): a demand key outside it would make the
      // adapter build a nonexistent contract family to subscribe, wasting a
      // fanout slot
      !underlying ||
      !isOptionListed(ex, underlying) ||
      !Number.isSafeInteger(expiryTs) ||
      expiryTs <= 0
    ) {
      return null;
    }
    return { kind, env, exchange: ex, underlying, expiryTs };
  }

  if (kind === 'candle') {
    // The interval is the last segment; take it first, then rejoin the symbol
    // (same defensive rejoin as ticker/book)
    const ivRaw = rest.pop();
    const iv = candleInterval.safeParse(ivRaw);
    const symbol = rest.join(':');
    // Perps only: candles are the perp page's chart; options / spot have no
    // such entry point. The shape is strictly validated with perpSymbol, not
    // just the suffix; see the ticker/book branch for why (#615)
    if (!iv.success || !perpSymbol.safeParse(symbol).success) return null;
    return {
      kind,
      env,
      ref: { exchange: ex, marketType: 'perp', symbol },
      interval: iv.data,
    };
  }

  if (kind === 'ticker' || kind === 'book') {
    // Unified symbols contain no colons; rejoin defensively
    const symbol = rest.join(':');
    if (!SYMBOL_RE.test(symbol)) return null;
    const marketType: MarketType = /-([CP])$/.test(symbol)
      ? 'option'
      : symbol.endsWith('-PERP')
        ? 'perp'
        : 'spot';
    // Perps are strictly validated against perpSymbol's shape (#615): a
    // "suffix but no coin" string like `-PERP` passes the hub allowlist and
    // the suffix check, and only throws synchronously when the adapter builds
    // upstream params (Bitget perpSymbolToBitget). Validated here rather than
    // relying on downstream because it's a **deterministic** bad key; opening
    // a feed that can never come up would only spam ALERT logs.
    if (marketType === 'perp' && !perpSymbol.safeParse(symbol).success) {
      return null;
    }
    return { kind, env, ref: { exchange: ex, marketType, symbol } };
  }
  return null;
}

/**
 * The "no upstream" stop function: returned for unknown keys, keys that fail
 * to start, and stream types the exchange lacks (Deribit candles).
 * {@link admitDemand} uses it to decide the feed takes no budget.
 */
const NOOP_FEED = (): void => {};

/**
 * A dynamic feed: stop function + the budget bucket it occupies (null =
 * none, see NOOP_FEED)
 */
export interface DynamicFeed {
  stop: () => void;
  bucket: string | null;
  /** Start time: the minimum-age check for eviction (#645) */
  startedAt: number;
}

/**
 * Demand key value → weight (= distinct users subscribed to the channel on
 * api instances, #644).
 *
 * Anything but a positive integer counts as 1: old api wrote `'1'`; a key
 * expiring between SCAN and MGET reads as null; and no other junk value
 * should disqualify a demand key that still exists — if the key is there,
 * someone wants it.
 */
export function parseDemandWeight(raw: string | null | undefined): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

/** Demand key → budget bucket `{exchange}:{env}`; null for unknown keys */
export function demandBucket(key: string): string | null {
  const d = parseDemand(key);
  if (!d) return null;
  return `${d.kind === 'option' ? d.exchange : d.ref.exchange}:${d.env}`;
}

function bucketBudget(bucket: string): number {
  return DYNAMIC_FEED_BUDGET[bucket.endsWith(':demo') ? 'demo' : 'live'];
}

/**
 * Eviction debounce parameters (#645). An eviction = one unsubscribe + one
 * subscribe, consuming the exchange's **per-connection** subscription rate
 * limit (OKX 480/hour, Bitget 240/hour, see core/ws-pool.ts) — the bucket
 * budget exists to protect exactly that quota, and eviction without brakes
 * would burn it ourselves.
 *
 * - Minimum age 5 minutes: a freshly started feed isn't evicted, so viewer
 *   counts jittering each round don't flap the same slot; a single slot
 *   changes hands at most once every 5 minutes.
 * - 60 per bucket per hour: even if all land on one connection that's only
 *   120 subscription ops, leaving half of both OKX's and Bitget's
 *   per-connection quota for normal demand start/stop. Once capped, the rest
 *   of the hour only counts over_budget.
 */
const MIN_FEED_AGE_MS = 5 * 60_000;
/**
 * Minimum re-log interval for an unchanged "budget full" warn per bucket (see
 * warnOverBudget)
 */
const OVER_BUDGET_WARN_MS = 60_000;
const MAX_EVICTIONS_PER_HOUR = 60;
const EVICTION_WINDOW_MS = 60 * 60_000;

/** One eviction: who made way for whom (the caller logs and counts) */
export interface FeedEviction {
  bucket: string;
  evicted: string;
  evictedWeight: number;
  evictedAgeMs: number;
  by: string;
  byWeight: number;
}

export interface AdmitOptions {
  /** Demand key → weight (subscriber count, #644); defaults to 1 for all */
  weightOf?: (key: string) => number;
  now?: number;
  /**
   * Per-bucket eviction times in the last hour (owned by the caller, kept
   * across rounds; this function trims and appends in place).
   * Omitted = no eviction (admission ordered by weight only).
   */
  evictions?: Map<string, number[]>;
}

/**
 * Admission for the demand sweep: run not-yet-started demand keys through
 * their bucket's budget, start them one by one, and record them in `feeds`
 * (#642).
 *
 * - A full bucket only skips that bucket's keys (`continue`): the original
 *   `break` at the cap meant keys for other exchanges and envs later in the
 *   list couldn't start that round either.
 * - Placeholders take no budget: feeds without upstream ({@link NOOP_FEED})
 *   get a null bucket. Otherwise keys that pass the hub regex but engine
 *   doesn't recognize (unintegrated exchange names, Deribit candles) could
 *   fill every slot without using any upstream resources.
 * - Weighted admission (#644): new keys go through the budget by subscriber
 *   count, descending; equal weights keep input order (SCAN order).
 * - Weighted eviction (#645): when a bucket is full, if a new key's count is
 *   **strictly greater** than the bucket's lowest-count feed past its minimum
 *   age, the latter makes way (ties go to the earliest started). Equal counts
 *   never evict each other — channels spammed from many accounts each have 1
 *   viewer and can't push out any watched feed, nor each other.
 *   An evicted key stays in the demand set and returns next round as a new
 *   key, but with a count below every running feed it can't evict back; only
 *   a real count change reshuffles, bounded by minimum age and the hourly
 *   cap.
 *
 * Returns per-bucket used counts, keys rejected this round, and eviction
 * records, for the caller to log and count.
 */
export function admitDemand(
  demanded: Iterable<string>,
  feeds: Map<string, DynamicFeed>,
  skip: ReadonlySet<string>,
  start: (key: string) => () => void,
  opts: AdmitOptions = {},
): {
  used: Map<string, number>;
  over: Map<string, number>;
  evicted: FeedEviction[];
} {
  const weightOf = opts.weightOf ?? (() => 1);
  const now = opts.now ?? Date.now();
  const used = new Map<string, number>();
  for (const { bucket } of feeds.values()) {
    if (bucket) used.set(bucket, (used.get(bucket) ?? 0) + 1);
  }
  const fresh = [...demanded]
    .filter((key) => !feeds.has(key) && !skip.has(key))
    .map((key) => ({ key, weight: weightOf(key) }))
    // Array.prototype.sort is stable: equal weights keep SCAN order
    .sort((a, b) => b.weight - a.weight);
  const over = new Map<string, number>();
  const evicted: FeedEviction[] = [];
  for (const { key, weight } of fresh) {
    const bucket = demandBucket(key);
    let victim: { key: string; weight: number } | undefined;
    if (bucket && (used.get(bucket) ?? 0) >= bucketBudget(bucket)) {
      victim = opts.evictions
        ? pickVictim(feeds, bucket, weight, weightOf, now, opts.evictions)
        : undefined;
      if (!victim) {
        over.set(bucket, (over.get(bucket) ?? 0) + 1);
        continue;
      }
    }
    // One key failing to start must not stall the whole round (#615): a throw
    // here gets swallowed by the outer catch as a single `demand sweep
    // failed`, **no key after it starts this round**, and since it never got
    // into feeds it throws again next round — until the demand key expires,
    // no new feed of any type on any exchange can start. Record a noop
    // placeholder, same as an "unknown key": not parsed again while the key
    // exists, and cleared by the sweep once it expires.
    let stop: () => void;
    try {
      stop = start(key);
    } catch (e) {
      console.error(
        `[ALERT][publisher] dynamic feed failed to start ${key}: ${errMsg(e)}`,
      );
      stop = NOOP_FEED;
    }
    const counted = stop === NOOP_FEED ? null : bucket;
    feeds.set(key, { stop, bucket: counted, startedAt: now });
    if (!counted) continue;
    // Start first, then evict: a newcomer without upstream (Deribit candles,
    // keys that fail to start) takes no slot, so nobody should make way for
    // it. Evicting first would stop a feed that's really pushing for a noop
    if (victim) {
      const gone = feeds.get(victim.key);
      feeds.delete(victim.key);
      try {
        gone?.stop();
      } catch {
        // A failed stop doesn't affect the eviction: the key is removed, and
        // the connection layer's unsubscribe/reclaim cleans up upstream
      }
      opts.evictions?.get(counted)?.push(now);
      evicted.push({
        bucket: counted,
        evicted: victim.key,
        evictedWeight: victim.weight,
        evictedAgeMs: now - (gone?.startedAt ?? now),
        by: key,
        byWeight: weight,
      });
    } else {
      used.set(counted, (used.get(counted) ?? 0) + 1);
    }
  }
  return { used, over, evicted };
}

/**
 * Pick the feed to evict: same bucket, past minimum age, count strictly below
 * the newcomer's; take the lowest count (ties go to the earliest started).
 * Pick none if this bucket's evictions in the last hour hit the cap.
 */
function pickVictim(
  feeds: ReadonlyMap<string, DynamicFeed>,
  bucket: string,
  weight: number,
  weightOf: (key: string) => number,
  now: number,
  evictions: Map<string, number[]>,
): { key: string; weight: number } | undefined {
  const recent = (evictions.get(bucket) ?? []).filter(
    (t) => now - t < EVICTION_WINDOW_MS,
  );
  evictions.set(bucket, recent);
  if (recent.length >= MAX_EVICTIONS_PER_HOUR) return undefined;
  let best: { key: string; weight: number; startedAt: number } | undefined;
  for (const [key, feed] of feeds) {
    if (feed.bucket !== bucket) continue;
    if (now - feed.startedAt < MIN_FEED_AGE_MS) continue;
    const w = weightOf(key);
    if (w >= weight) continue;
    if (
      !best ||
      w < best.weight ||
      (w === best.weight && feed.startedAt < best.startedAt)
    ) {
      best = { key, weight: w, startedAt: feed.startedAt };
    }
  }
  return best;
}

/**
 * Placeholder subscription when a rebuild fails: ends immediately, leaving
 * resilientPump's backoff loop to retry next round
 */
function emptySubscription<T>(): Subscription<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return {
        next: () => Promise.resolve({ done: true, value: undefined }),
      };
    },
    unsubscribe() {},
  };
}

export class MarketDataPublisher {
  private stops: (() => void)[] = [];
  private statusTimer?: ReturnType<typeof setInterval>;
  private demandTimer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private lastStatus = new Map<ExchangeId, ConnectionStatus>();
  private optionFeeds = new Map<string, { stop: () => void; refs: number }>();
  /**
   * Demand-driven dynamic subscriptions: demand key fragment → stop function
   * (invalid keys record a noop to avoid reparsing)
   */
  private dynamicFeeds = new Map<string, DynamicFeed>();
  /**
   * Per-bucket eviction times in the last hour (#645; trimmed in place by
   * admitDemand)
   */
  private evictions = new Map<string, number[]>();
  /**
   * Each bucket's last "budget full" warn: content + time, see
   * warnOverBudget
   */
  private overBudgetLogged = new Map<string, { line: string; at: number }>();
  /**
   * Demand key fragments of always-on channels (the dynamic layer skips them,
   * no duplicate subscription)
   */
  private staticChannels = new Set<string>();

  async start(): Promise<void> {
    // lazyConnect: connect explicitly; on failure, retry at command time
    await redis.connect().catch(() => {});
    await publisher.connect().catch(() => {});

    // —— Core perp tickers → Redis fanout (always-on for live only) ——
    for (const { exchange, symbols } of CORE_TICKERS) {
      for (const symbol of symbols) {
        const ref: InstrumentRef = { exchange, marketType: 'perp', symbol };
        this.stops.push(
          this.pump(
            () => getPublicClient(exchange, 'live').watchTickers([ref]),
            `md:ticker:${exchange}:live:${symbol}`,
          ),
        );
        this.staticChannels.add(`ticker:${exchange}:live:${symbol}`);
      }
    }

    // —— watchStatus → breaker marker (live; demo has no resident connection,
    // see file header) ——
    for (const exchange of STATUS_EXCHANGES) {
      this.stops.push(
        this.resilientPump(
          () => getPublicClient(exchange, 'live').watchStatus(),
          `status:${exchange}`,
          (status) => {
            this.lastStatus.set(exchange, status);
            return this.writeStatus(exchange, status);
          },
          /**
           * Status stream broke → **immediately stop renewing this exchange's
           * breaker marker**.
           *
           * The renewal timer reads a `lastStatus` snapshot, and `watchStatus`
           * only pushes on state **changes**: once the status stream dies on
           * `disconnected`, the timer keeps renewing the 30s EX every 10s from
           * a snapshot that never updates, and the breaker stays tripped for
           * good — api's open-position entry for that exchange and engine's
           * triggering of all its plan orders stay blocked until a process
           * restart. That's not the same as "the link really is down": we just
           * **don't know** its current state.
           *
           * Not knowing means not declaring it dead on the user's behalf:
           * clear the snapshot, the key expires naturally within ≤30s, and
           * api/engine go fail-open as "no engine online" (the existing
           * semantics stated in the file header; REST path as usual). After a
           * successful resubscribe, the underlying WS's next state change
           * flows back in and renewal resumes automatically.
           */
          () => {
            this.lastStatus.delete(exchange);
          },
        ),
      );
    }
    // —— Candle connection status → ALERT (no breaker marker, see
    // CANDLE_STATUS_EXCHANGES) ——
    for (const exchange of CANDLE_STATUS_EXCHANGES) {
      for (const env of ['live', 'demo'] as const) {
        const label = `${exchange}:${env}`;
        // Alert state lives outside the factory: after a status stream rebuild
        // the new subscription first pushes the current value, and the same
        // outage shouldn't be reported again just because the feed
        // resubscribed
        const onStatus = candleStatusAlerter(label);
        this.stops.push(
          this.resilientPump(
            () => {
              const sub = getPublicClient(exchange, env).watchCandleStatus?.();
              if (!sub) throw new Error(`${exchange} has no watchCandleStatus`);
              return sub;
            },
            `candle-status:${label}`,
            onStatus,
          ),
        );
      }
    }

    // Periodic refresh (EX renewal): after engine shuts down, markers expire
    // naturally within 30s
    this.statusTimer = setInterval(() => {
      for (const [exchange, status] of this.lastStatus) {
        void this.writeStatus(exchange, status);
      }
    }, STATUS_REFRESH_MS);

    // —— Demand sweep: start/stop dynamic subscriptions per md:demand:* ——
    this.demandTimer = setInterval(() => {
      void this.sweepDemand();
    }, DEMAND_SWEEP_MS);
    void this.sweepDemand();

    console.log('[publisher] started');
  }

  private async writeStatus(
    exchange: ExchangeId,
    status: ConnectionStatus,
  ): Promise<void> {
    try {
      await redis.set(
        `engine:market-status:${exchange}`,
        JSON.stringify({ state: status.state, since: status.since }),
        'EX',
        STATUS_KEY_TTL_S,
      );
      if (status.state !== 'connected') {
        console.warn(
          `[publisher] ${exchange} market ws ${status.state} since=${new Date(status.since).toISOString()}`,
        );
      }
    } catch (e) {
      console.warn(`[publisher] status write failed: ${errMsg(e)}`);
    }
  }

  /**
   * Scan demand keys and converge dynamic subscriptions to the demand set:
   * new keys start subscriptions, expired keys stop them.
   * When Redis is down this round is silently skipped (open subscriptions
   * stay; the frontend has a REST fallback, so it isn't starved).
   */
  private async sweepDemand(): Promise<void> {
    // Prevent sweeps from piling up re-entrantly when Redis is slow
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      // Demand key fragment → weight (subscriber count, #644). Values are
      // fetched with one MGET per SCAN page: ≤100 keys a page, one extra
      // round trip per page, in exchange for ordering by count when the
      // budget is full
      const demanded = new Map<string, number>();
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(
          cursor,
          'MATCH',
          `${DEMAND_KEY_PREFIX}*`,
          'COUNT',
          100,
        );
        cursor = next;
        // Skip values for always-on channels: they never enter the dynamic
        // layer, their weight is never used, and MGETting them is waste
        const dynamicKeys = keys.filter(
          (key) =>
            !this.staticChannels.has(key.slice(DEMAND_KEY_PREFIX.length)),
        );
        if (dynamicKeys.length === 0) continue;
        const values = await redis.mget(...dynamicKeys);
        dynamicKeys.forEach((key, i) => {
          demanded.set(
            key.slice(DEMAND_KEY_PREFIX.length),
            parseDemandWeight(values[i]),
          );
        });
      } while (cursor !== '0');

      for (const [key, feed] of this.dynamicFeeds) {
        if (!demanded.has(key)) {
          feed.stop();
          this.dynamicFeeds.delete(key);
        }
      }
      const { used, over, evicted } = admitDemand(
        demanded.keys(),
        this.dynamicFeeds,
        this.staticChannels,
        (key) => this.startDynamicFeed(key),
        {
          weightOf: (key) => demanded.get(key) ?? 1,
          evictions: this.evictions,
        },
      );
      // One line per eviction: capped (60 per bucket per hour), so no spam;
      // the frontend falls back to REST for evicted channels
      for (const e of evicted) {
        incr('market_data', `dynamic_feed_evicted:${e.bucket}`);
        console.warn(
          `[publisher] dynamic feed evicted ${e.evicted} (watchers=${e.evictedWeight}, age=${Math.round(e.evictedAgeMs / 1000)}s) for ${e.by} (watchers=${e.byWeight})`,
        );
      }
      // One line + counter per bucket per round (into engine_heartbeat,
      // #642): the original logged a single warn with the first key name at
      // the cap and broke, showing neither which exchange nor how many were
      // rejected, and couldn't be charted. The same key is rejected again
      // every round, so the counter measures "pressure", not "distinct
      // keys"
      for (const [bucket, n] of over) {
        incr('market_data', `dynamic_feed_over_budget:${bucket}`, n);
        this.warnOverBudget(bucket, used.get(bucket) ?? 0, n);
      }
      for (const bucket of this.overBudgetLogged.keys()) {
        if (!over.has(bucket)) {
          this.overBudgetLogged.delete(bucket);
          console.warn(`[publisher] dynamic feed budget released ${bucket}`);
        }
      }
    } catch (e) {
      console.warn(`[publisher] demand sweep failed: ${errMsg(e)}`);
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Start the upstream subscription for a demand key; unknown keys return a
   * noop (while the key exists, the noop placeholder prevents reparsing)
   */
  private startDynamicFeed(key: string): () => void {
    const demand = parseDemand(key);
    if (!demand) {
      console.warn(`[publisher] unknown demand key ignored: ${key}`);
      return NOOP_FEED;
    }
    if (demand.kind === 'option') {
      return this.ensureOptionQuotes(
        demand.exchange,
        demand.underlying,
        demand.expiryTs,
        demand.env,
      );
    }
    if (demand.kind === 'candle') {
      const { ref, env, interval } = demand;
      const client = getPublicClient(ref.exchange, env);
      // Exchanges without a candle stream (Deribit): don't start; the
      // frontend gets no pushes on this channel and naturally falls back to
      // REST polling
      if (!client.watchCandles) return NOOP_FEED;
      return this.pump(() => {
        const sub = getPublicClient(ref.exchange, env).watchCandles?.(
          ref,
          interval,
        );
        return sub ?? emptySubscription<Candle>();
      }, `md:candle:${ref.exchange}:${env}:${ref.symbol}:${interval}`);
    }
    const { ref, env } = demand;
    // A subscription factory, not an instance: rebuilding after a drop must
    // be able to **create another one** (see resilientPump)
    return demand.kind === 'ticker'
      ? this.pump(
          () => getPublicClient(ref.exchange, env).watchTickers([ref]),
          `md:ticker:${ref.exchange}:${env}:${ref.symbol}`,
        )
      : this.pump(
          () =>
            getPublicClient(ref.exchange, env).watchOrderBook(
              ref,
              bookDepthFor(ref.exchange),
            ),
          `md:book:${ref.exchange}:${env}:${ref.symbol}`,
        );
  }

  /**
   * Start option chain fanout on demand (refcounted: shared by the demand
   * sweep and engine-internal consumers).
   * Returns a release function.
   */
  ensureOptionQuotes(
    exchange: ExchangeId,
    underlying: OptionUnderlying,
    expiryTs: number,
    env: MarketEnv = 'live',
  ): () => void {
    const key = `${exchange}:${env}:${underlying}:${expiryTs}`;
    let feed = this.optionFeeds.get(key);
    if (!feed) {
      const stop = this.pump(
        () =>
          getPublicClient(exchange, env).watchOptionQuotes(
            underlying,
            expiryTs,
          ),
        `md:option:${exchange}:${env}:${underlying}:${expiryTs}`,
      );
      feed = { stop, refs: 0 };
      this.optionFeeds.set(key, feed);
    }
    feed.refs += 1;
    return () => {
      const current = this.optionFeeds.get(key);
      if (!current) return;
      current.refs -= 1;
      if (current.refs <= 0) {
        current.stop();
        this.optionFeeds.delete(key);
      }
    };
  }

  /**
   * Pump from subscription → Redis publish; returns a stop function (the
   * caller registers and manages its lifecycle)
   */
  private pump<T>(create: () => Subscription<T>, channel: string): () => void {
    return this.resilientPump(create, channel, async (value) => {
      // Pure counter: market-data fanout is engine's highest-frequency path
      // (thousands per second); it shouldn't be one event each, and has no
      // "duration" to speak of. Only accumulate, emitted with the heartbeat
      // every 60s — it doubles as the market-data path's liveness curve:
      // drops to 0 when the feed stops, whereas "no data" and "all fine" are
      // indistinguishable on a chart
      incr('market_data', 'market_message_published');
      await publisher
        .publish(channel, JSON.stringify(value))
        .catch((e: unknown) => {
          console.warn(`[publisher] publish failed ${channel}: ${errMsg(e)}`);
        });
    });
  }

  /**
   * Self-healing subscription pump (same lesson as price-bus's Feed; shares
   * the backoff policy `reconnectDelayMs`).
   *
   * Whether the upstream iterator **ends with an error** or **ends normally**
   * (peer closed / adapter-internal unsubscribe), the feed has stopped
   * producing. The original only logged a warn and exited the loop, while the
   * subscription handle stayed in `stops`/`dynamicFeeds`/`optionFeeds` — the
   * demand sweep then took it as "already subscribed", so the channel **got
   * not one more byte until a process restart**: the frontend chart froze on
   * its last frame and engine-internal consumers (option chain) used stale
   * quotes.
   *
   * `onDown` gives callers a hook for "this link can't be trusted right now"
   * (the status stream uses it to stop renewing the breaker marker, see
   * start()).
   */
  /**
   * Debounce for the "budget full" warn (#654 review): while a bucket stays
   * full, every 5s round rejects the same keys again, and logging per round
   * means 720 identical lines per bucket per hour — and console.warn goes to
   * PostHog. The counter still accumulates every round (it feeds the pressure
   * curve); a log line is written only when the used/rejected counts
   * **change** or over a minute has passed since the last, plus one closing
   * released line when the bucket is back within budget.
   */
  private warnOverBudget(bucket: string, used: number, rejected: number): void {
    const line = `${used}/${bucketBudget(bucket)}, ${rejected} keys not started`;
    const now = Date.now();
    const prev = this.overBudgetLogged.get(bucket);
    if (prev && prev.line === line && now - prev.at < OVER_BUDGET_WARN_MS)
      return;
    this.overBudgetLogged.set(bucket, { line, at: now });
    console.warn(`[publisher] dynamic feed budget reached ${bucket} (${line})`);
  }

  private resilientPump<T>(
    create: () => Subscription<T>,
    label: string,
    onValue: (value: T) => Promise<void> | void,
    onDown?: () => void,
  ): () => void {
    // The first create can also **throw synchronously** (the adapter can't
    // build upstream params); it used to sit outside any try, so the
    // exception went straight to the caller (the demand sweep loop, see
    // sweepDemand), and the feed was neither registered nor backed off. Same
    // handling as a failed rebuild below: treat it as a feed that ends
    // immediately and retry with backoff — transient faults (e.g. client not
    // built yet) clear next round; deterministic bad keys are already
    // rejected in parseDemand.
    let sub: Subscription<T>;
    try {
      sub = create();
    } catch (e) {
      console.error(
        `[ALERT][publisher] subscribe failed ${label}: ${errMsg(e)}, retry`,
      );
      sub = emptySubscription<T>();
    }
    let closed = false;
    void (async () => {
      let attempt = 0;
      while (!closed) {
        try {
          for await (const value of sub) {
            if (closed) return;
            attempt = 0; // a received value means the link has recovered
            await onValue(value);
          }
          if (closed) return;
          console.error(`[ALERT][publisher] feed ended ${label}, resubscribe`);
        } catch (e) {
          if (closed) return;
          console.error(
            `[ALERT][publisher] feed died ${label}: ${errMsg(e)}, resubscribe`,
          );
        }
        onDown?.();
        const base = reconnectDelayMs(attempt);
        attempt += 1;
        await sleep(Math.round(base * (0.8 + Math.random() * 0.4)));
        if (closed) return;
        try {
          sub.unsubscribe();
        } catch {
          // The old subscription is dead; a failed unsubscribe doesn't matter
        }
        try {
          sub = create();
        } catch (e) {
          console.error(
            `[ALERT][publisher] resubscribe failed ${label}: ${errMsg(e)}`,
          );
          // The next for-await ends immediately and backs off again (attempt
          // was already incremented, so no busy-wait)
          sub = emptySubscription<T>();
        }
      }
    })();
    return (): void => {
      closed = true;
      sub.unsubscribe();
    };
  }

  async stop(): Promise<void> {
    if (this.statusTimer) clearInterval(this.statusTimer);
    if (this.demandTimer) clearInterval(this.demandTimer);
    for (const stop of this.stops) stop();
    for (const feed of this.dynamicFeeds.values()) feed.stop();
    this.dynamicFeeds.clear();
    for (const feed of this.optionFeeds.values()) feed.stop();
    this.optionFeeds.clear();
  }
}
