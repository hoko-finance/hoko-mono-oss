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
