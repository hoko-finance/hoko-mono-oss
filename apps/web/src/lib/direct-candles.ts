import { directHistoryRequest } from '@hoko/public-candles';
import {
  type Candle,
  type CandlePriceType,
  isCandleInterval,
} from '@hoko/schemas';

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
 * Fallback: any failure — network (mainland networks can't reach okx.com /
 * bitget.com), CORS, timeout, 429, an error envelope — sends that page to the
 * api instead, so a direct page never fails where the api would have served
 * it. After `DIRECT_MAX_FAILURES` failures in a row for one exchange and
 * environment, that pair stops trying for the page's lifetime: a network that
 * can't reach the exchange would otherwise wait out a timeout on every page.
 */

/** A direct page slower than this goes to the api */
export const DIRECT_TIMEOUT_MS = 6_000;

/** Failures in a row after which a pair stops trying directly */
export const DIRECT_MAX_FAILURES = 3;

/** Consecutive failures by `exchange|live|demo` (module-wide: the page) */
const failures = new Map<string, number>();

/** Test hook: forget the failure counts */
export function resetDirectCandles(): void {
  failures.clear();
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
 * stopped trying after repeated failures. Read at every page left, so the
 * fan-out narrows the moment pages start going to the api
 */
export function directHistoryConcurrency(
  ctx: DirectCandlesContext,
  fallback: number,
): () => number {
  const key = `${ctx.exchange}|${ctx.simulated ? 'demo' : 'live'}`;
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
    reachable && (failures.get(key) ?? 0) < DIRECT_MAX_FAILURES
      ? DIRECT_HISTORY_CONCURRENCY
      : fallback;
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

/**
 * Wraps a chart's api candle fetch: history pages (`before` given) go to the
 * exchange directly where it can serve them, everything else and every
 * failure to `viaApi`.
 */
export function withDirectHistory<A extends PageArgs>(
  ctx: DirectCandlesContext,
  viaApi: (args: A) => Promise<Candle[]>,
  deps: { fetch?: typeof fetch; timeoutMs?: number } = {},
): (args: A) => Promise<Candle[]> {
  const key = `${ctx.exchange}|${ctx.simulated ? 'demo' : 'live'}`;
  return async (args) => {
    const { before, interval } = args;
    if (before === undefined || !isCandleInterval(interval))
      return viaApi(args);
    if ((failures.get(key) ?? 0) >= DIRECT_MAX_FAILURES) return viaApi(args);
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
    try {
      const doFetch = deps.fetch ?? globalThis.fetch;
      const res = await doFetch(req.url, {
        headers: req.headers,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(deps.timeoutMs ?? DIRECT_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`direct candles http ${res.status}`);
      const candles = req.parse(await res.json());
      failures.set(key, 0);
      return candles;
    } catch {
      failures.set(key, (failures.get(key) ?? 0) + 1);
      return viaApi(args);
    }
  };
}
