import type {
  Candle,
  CandleInterval,
  MarketDataAssetClass,
} from '@hoko/schemas';

/**
 * What the vendor clients (alpaca.ts / massive.ts) hand the proxy, and the
 * failures it maps to responses (#2283). Vendor-neutral on purpose: which
 * vendor serves a class is the user's choice (`resolveMarketDataSource`).
 */

/** One row of a class's symbol list (the search dialog / Vela index) */
export interface MarketDataSymbol {
  ticker: string;
  description: string;
  type: MarketDataAssetClass;
  /** Listing venue shown and used in `PREFIX:TICKER` (NASDAQ, NYSE, AMEX, CME…) */
  prefix?: string;
}

export interface BarsRequest {
  ticker: string;
  interval: CandleInterval;
  /** Bars wanted, newest first counted */
  limit: number;
  /** Only bars opening strictly before this (ms); absent = up to now */
  before?: number;
}

/** A last price and the previous session's close, for the dialog */
export interface MarketDataQuote {
  ticker: string;
  price: string;
  prevClose: string | null;
  /** When `price` was traded / the bar closed (ms) */
  ts: number;
}

/**
 * Why a vendor call failed, as the proxy reports it:
 * - `credentials_invalid`: 401 — the stored key no longer works
 * - `plan_not_entitled`: 403 — the key's plan doesn't include this data
 *   (Massive's free tier has no indices, #2281). Not always the asset class:
 *   a plan can refuse a timeframe or a recency too, so only some of these
 *   are recorded against the class (`service.ts`'s `noting`)
 * - `rate_limited`: the vendor's per-minute quota (Massive: 5) or ours ahead
 *   of it
 * - `not_found`: no such symbol at the vendor
 * - `vendor_unreachable`: timeout, 5xx, network
 * - `no_source`: no key the user holds covers the class
 * - `interval_not_served`: finer than the source's finest bar
 */
export type MarketDataFailure =
  | 'no_source'
  | 'interval_not_served'
  | 'credentials_invalid'
  | 'plan_not_entitled'
  | 'rate_limited'
  | 'not_found'
  | 'vendor_unreachable';

export class MarketDataError extends Error {
  constructor(
    readonly failure: MarketDataFailure,
    /** For logs only: never the vendor's body (it may echo the key) */
    readonly detail?: string,
  ) {
    super(`market-data: ${failure}${detail ? ` (${detail})` : ''}`);
    this.name = 'MarketDataError';
  }
}

/**
 * Status → failure, for both vendors. Bodies aren't read here; Massive's 403
 * is narrowed by its body in `getJson` (`planRefusal`)
 */
export function failureOfStatus(status: number): MarketDataFailure {
  if (status === 401) return 'credentials_invalid';
  if (status === 403) return 'plan_not_entitled';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  return 'vendor_unreachable';
}

/** A vendor's upstream request: a timeout is "unreachable", never a crash */
export const VENDOR_TIMEOUT_MS = 10_000;

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * GET + JSON with the shared failure mapping. `planRefusal`: for a vendor
 * whose 403 isn't always its plan's answer (Massive, `massivePlanRefusal`) —
 * it reads the response and says whether this one is; a 403 it doesn't
 * recognise is `vendor_unreachable` (retried, never recorded against the
 * plan). Without it every 403 is `plan_not_entitled`
 */
export async function getJson<T>(
  fetchImpl: Fetch,
  url: string,
  headers: Record<string, string>,
  planRefusal?: (res: Response) => Promise<boolean>,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { ...headers, Accept: 'application/json' },
      signal: AbortSignal.timeout(VENDOR_TIMEOUT_MS),
    });
  } catch (err) {
    throw new MarketDataError('vendor_unreachable', (err as Error).name);
  }
  if (!res.ok) {
    if (res.status === 403 && planRefusal) {
      // Consumes the body; nothing of it leaves this function
      const plan = await planRefusal(res);
      throw new MarketDataError(
        plan ? 'plan_not_entitled' : 'vendor_unreachable',
        'HTTP 403',
      );
    }
    await res.body?.cancel().catch(() => {});
    throw new MarketDataError(
      failureOfStatus(res.status),
      `HTTP ${res.status}`,
    );
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new MarketDataError('vendor_unreachable', 'bad json');
  }
}

export type { Candle };
