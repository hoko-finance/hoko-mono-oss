import { directHistoryRequest } from '@hoko/public-candles';
import {
  type Candle,
  type CandlePriceType,
  isCandleInterval,
} from '@hoko/schemas';
import { createPacer, type Pacer, type Quota } from './direct-pace';
import { trackEvent } from './telemetry';

/**
 * Perp history pages straight from the exchange (#2407).
 *
 * Every chart page used to go through the api's `/perps/candles`, and the
 * whole site reaches the exchanges from one egress IP: Bitget answers 429
 * from ~8–10 requests a second site-wide, so a page left had to stay small
 * and indicator warm-up (#2406) capped. History pages never change, so the
 * browser fetches them from the exchange's public REST itself — the limit is
 * then each user's own IP (OKX history-candles 20 / 2s, Bitget 20 / s) — while
 * the latest page (no `before`) stays on the api: its cache is shared
 * site-wide and it lines up with the candle push and the tail polling.
 *
 * The request and the row parsing are the adapters' own
 * (`@hoko/public-candles`; `direct-history.test.ts` in the adapters holds the
 * two byte-equal), so a browser page meets the api's at the same bars.
 * No user data goes out: a public GET, no cookies, no referrer.
 *
 * **Two kinds of failure, told apart (#2602)**:
 * - *Throttled* (429; Bitget's carries CORS headers, measured 2026-12-28, so
 *   the page can tell it from a dead connection): the exchange is reachable,
 *   it only wants fewer requests. All windows wait a moment and the page is
 *   asked for again, still directly. Treating it like the kind below sent whole page loads to the
 *   api: three markets windows opened together got 96 × 429, each window
 *   gave up after three in a row, and 336 of ~500 pages went to our one
 *   egress IP, which Bitget then throttled too (2026-12-28). Requests are
 *   also paced across windows up front (direct-pace.ts).
 * - *Unreachable* (network — mainland networks can't reach okx.com /
 *   bitget.com — CORS, timeout, an error envelope), or still throttled after
 *   `THROTTLE_RETRIES`: that page goes to the api, so a direct page never
 *   fails where the api would have served it. After `DIRECT_MAX_FAILURES` in
 *   a row for one exchange and environment, the pair rests: every page goes
 *   to the api, and after `REST_MS` (doubling up to `REST_MAX_MS`) one page
 *   tries directly again. Resting, because a network that can't reach the
 *   exchange would otherwise wait out a timeout on every page; not for good,
 *   because a dropped connection comes back while the window stays open for
 *   days.
 *
 * Why pages went to the api is reported once per reason and page load
 * (`direct_history_fallback`), without the contract or anything about the
 * user.
 */

/** A direct page slower than this goes to the api */
export const DIRECT_TIMEOUT_MS = 6_000;

/** Failures in a row after which a pair rests */
export const DIRECT_MAX_FAILURES = 3;

/** First rest; doubles each time the page that tries again fails too */
export const REST_MS = 30_000;
export const REST_MAX_MS = 10 * 60_000;

/** Direct retries of a throttled page before it goes to the api */
export const THROTTLE_RETRIES = 4;

/**
 * Pause after a page's n-th 429 (from 0): 300 / 600 / 1200 / 2400 ms.
 * Bitget answers again within 400ms of a burst (measured 2026-12-28); the
 * later ones are for a quota someone else on the same IP is using up
 */
export const throttlePauseMs = (attempt: number): number => 300 * 2 ** attempt;

/**
 * The published limit a history page counts against (per IP). Bitget: one
 * endpoint for every price type, 20 / s. OKX: an endpoint per price type,
 * 20 / 2s, the index one 10 / 2s
 */
function quotaOf(ctx: DirectCandlesContext): Quota {
  if (ctx.exchange === 'okx') {
    return {
      key: `okx:${ctx.priceType}`,
      max: ctx.priceType === 'index' ? 10 : 20,
      windowMs: 2_000,
    };
  }
  return { key: ctx.exchange, max: 20, windowMs: 1_000 };
}

/** Whether an exchange / environment pair answers this page at all */
interface Reach {
  /** Failures in a row */
  failures: number;
  /** While resting: when one page may try again, and how long this rest is */
  until: number;
  restMs: number;
  /** That page is out */
  trying: boolean;
}

/** By `exchange|live|demo` (module-wide: the page) */
const reaches = new Map<string, Reach>();
/** `direct_history_fallback` already sent, per pair and reason */
const reported = new Set<string>();

const pairKey = (ctx: DirectCandlesContext): string =>
  `${ctx.exchange}|${ctx.simulated ? 'demo' : 'live'}`;

function reachOf(key: string): Reach {
  let r = reaches.get(key);
  if (!r) {
    r = { failures: 0, until: 0, restMs: 0, trying: false };
    reaches.set(key, r);
  }
  return r;
}

const resting = (r: Reach): boolean => r.failures >= DIRECT_MAX_FAILURES;

/** Test hook: forget what was learnt about the exchanges */
export function resetDirectCandles(): void {
  reaches.clear();
  reported.clear();
}

/**
 * History pages in flight at once when they go straight to the exchange
 * (#2411): each user's own IP — OKX history-candles 20 / 2s, Bitget 20 / s —
 * so a page left of four pages goes out in one round trip. Through the api
 * the provider's own `DEFAULT_HISTORY_CONCURRENCY` (one egress IP site-wide)
 */
export const DIRECT_HISTORY_CONCURRENCY = 4;

/**
 * The provider's `historyConcurrency` for a chart: `DIRECT_HISTORY_CONCURRENCY`
 * while its history pages can go to the exchange, else `fallback` — a pair
 * this exchange can't serve from the browser (Bitget demo), or one that has
 * is resting after repeated failures. Read at every page left, so the
 * fan-out narrows the moment pages start going to the api
 */
export function directHistoryConcurrency(
  ctx: DirectCandlesContext,
  fallback: number,
): () => number {
  const key = pairKey(ctx);
  // Whether this exchange / environment has a browser path at all: ask the
  // shared request builder with any perp page (the answer depends only on
  // the pair)
  const reachable =
    directHistoryRequest({
      exchange: ctx.exchange,
      simulated: ctx.simulated,
      symbol: 'BTC-USDT-PERP',
      interval: '1H',
      priceType: ctx.priceType,
      before: 1,
      limit: 1,
    }) !== null;
  return () =>
    reachable && !resting(reachOf(key)) ? DIRECT_HISTORY_CONCURRENCY : fallback;
}

/**
 * Bars one history page holds per exchange and price type (#2411): Bitget's
 * history-candles 100 whatever the ask (90 on daily, its 90-day window —
 * the provider learns that on the first short page), OKX's trade-price
 * history 300 (the api's cap; the adapter asks for 300), its mark / index
 * history 100. The same through the api, which asks the exchange the same
 * way (`@hoko/public-candles`). Undefined = unknown: the provider learns it
 * from the first page
 */
export function historyPageRows(ctx: DirectCandlesContext): number | undefined {
  if (ctx.exchange === 'bitget') return 100;
  if (ctx.exchange === 'okx') return ctx.priceType === 'last' ? 300 : 100;
  return undefined;
}

export interface DirectCandlesContext {
  exchange: string;
  simulated: boolean;
  priceType: CandlePriceType;
}

interface PageArgs {
  symbol: string;
  interval: string;
  limit: number;
  before?: number;
}

/** Why a page went to the api instead */
export type FallbackReason =
  | 'rate_limited'
  | 'timeout'
  | 'network'
  | 'http_error'
  | 'bad_response';

class DirectError extends Error {
  constructor(
    readonly reason: FallbackReason,
    readonly status?: number,
  ) {
    super(`direct candles: ${reason}${status ? ` ${status}` : ''}`);
    this.name = 'DirectError';
  }
}

/** OKX may say so with a 200 as well; Bitget's code is the status itself */
const THROTTLE_CODES: ReadonlySet<unknown> = new Set(['50011', '429']);

export interface DirectDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  pacer?: Pacer;
  report?: (event: string, props: Record<string, unknown>) => void;
}

/** One queue per window: its charts and its period row share it */
const windowPacer = createPacer();

/**
 * Wraps a chart's api candle fetch: history pages (`before` given) go to the
 * exchange directly where it can serve them, everything else and every
 * failure to `viaApi`.
 */
export function withDirectHistory<A extends PageArgs>(
  ctx: DirectCandlesContext,
  viaApi: (args: A) => Promise<Candle[]>,
  deps: DirectDeps = {},
): (args: A) => Promise<Candle[]> {
  const key = pairKey(ctx);
  const quota = quotaOf(ctx);
  const pacer = deps.pacer ?? windowPacer;
  const now = deps.now ?? Date.now;

  const ask = async (
    req: NonNullable<ReturnType<typeof directHistoryRequest>>,
  ): Promise<Candle[]> => {
    const doFetch = deps.fetch ?? globalThis.fetch;
    let res: Response;
    let body: unknown;
    try {
      res = await doFetch(req.url, {
        headers: req.headers,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(deps.timeoutMs ?? DIRECT_TIMEOUT_MS),
      });
      if (res.status === 429) throw new DirectError('rate_limited', 429);
      if (!res.ok) throw new DirectError('http_error', res.status);
      body = await res.json();
    } catch (e) {
      if (e instanceof DirectError) throw e;
      if (e instanceof SyntaxError) throw new DirectError('bad_response');
      const name = (e as { name?: unknown } | null)?.name;
      throw new DirectError(
        name === 'TimeoutError' || name === 'AbortError'
          ? 'timeout'
          : 'network',
      );
    }
    if (THROTTLE_CODES.has((body as { code?: unknown } | null)?.code)) {
      throw new DirectError('rate_limited', res.status);
    }
    try {
      return req.parse(body);
    } catch {
      throw new DirectError('bad_response', res.status);
    }
  };

  /** One failed page: counts it, and starts or prolongs a rest */
  const failed = (e: DirectError, trial: boolean): void => {
    const r = reachOf(key);
    const wasResting = resting(r);
    r.failures += 1;
    if (trial || (!wasResting && resting(r))) {
      r.restMs = trial ? Math.min(r.restMs * 2, REST_MAX_MS) : REST_MS;
      r.until = now() + r.restMs;
    }
    const seen = `${key}|${e.reason}|${e.status ?? ''}`;
    if (reported.has(seen)) return;
    reported.add(seen);
    (deps.report ?? trackEvent)('direct_history_fallback', {
      exchange: ctx.exchange,
      simulated: ctx.simulated,
      reason: e.reason,
      ...(e.status === undefined ? {} : { http_status: e.status }),
    });
  };

  return async (args) => {
    const { before, interval } = args;
    if (before === undefined || !isCandleInterval(interval))
      return viaApi(args);
    const req = directHistoryRequest({
      exchange: ctx.exchange,
      simulated: ctx.simulated,
      symbol: args.symbol,
      interval,
      priceType: ctx.priceType,
      before,
      limit: args.limit,
    });
    if (!req) return viaApi(args);
    // Resting: the api, but for one page once the rest is over
    const reach = reachOf(key);
    const trial = resting(reach);
    if (trial) {
      if (reach.trying || now() < reach.until) return viaApi(args);
      reach.trying = true;
    }
    try {
      for (let attempt = 0; ; attempt++) {
        // The pair may have started resting while this page was queued
        const gone = () => !trial && resting(reachOf(key));
        await pacer.turn(quota, gone);
        if (gone()) break;
        try {
          const candles = await ask(req);
          reach.failures = 0;
          return candles;
        } catch (e) {
          const err = e instanceof DirectError ? e : new DirectError('network');
          if (err.reason === 'rate_limited' && attempt < THROTTLE_RETRIES) {
            await pacer.pause(quota, throttlePauseMs(attempt));
            continue;
          }
          failed(err, trial);
          break;
        }
      }
    } finally {
      if (trial) reach.trying = false;
    }
    return viaApi(args);
  };
}
