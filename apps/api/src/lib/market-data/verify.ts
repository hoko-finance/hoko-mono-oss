import type {
  AlpacaCredentials,
  MarketDataCredentialError,
  MarketDataEntitlements,
  MassiveCredentials,
  PutMarketDataCredentials,
} from '@hoko/schemas';

/**
 * Checking a market-data key against its vendor before it's stored (#2282):
 * one cheap read every plan includes. Only the HTTP status is read — the
 * body is never logged or returned (a vendor might echo the key).
 *
 * Endpoints (docs: Alpaca https://docs.alpaca.markets/docs/authentication ,
 * Massive https://massive.com/docs/rest/quickstart ; checked with real free
 * keys on 2026-12-15, #2281):
 * - Alpaca: data host `data.alpaca.markets` serves live and paper keys alike;
 *   one IEX daily bar of SPY (free on every plan). A wrong key id or secret
 *   is a 401 (nginx's HTML page, not JSON).
 * - Massive (formerly Polygon.io; `api.polygon.io` still answers too):
 *   AAPL's previous-day bar. The key goes in `Authorization: Bearer`, not
 *   the `apiKey` query: a URL ends up in error messages and proxy logs. A
 *   wrong key is a 401 `Unknown API Key`; 403 `NOT_AUTHORIZED` is a good key
 *   whose plan lacks stocks — so a stocks request both checks the key and
 *   answers "stocks included?" (#2311: one call fewer of the key's 5 a
 *   minute, which the save's plan probes need). Until #2311 this was a
 *   reference row, which every plan has but tells nothing about the plan.
 *   A 403 **without** that body (an edge block, a proxy's HTML page) says
 *   nothing about the key or the plan: `vendor_unreachable`, nothing stored —
 *   taking it for "no stocks" would store an unchecked key and hide stocks
 *   and ETFs until the next save.
 *
 * `observed`: what the check itself showed of the plan (`@hoko/schemas`'
 * `marketDataEntitlements`) — both vendors' checks are a stocks request.
 */

export const ALPACA_DATA_BASE = 'https://data.alpaca.markets';
export const MASSIVE_BASE = 'https://api.massive.com';

/** A vendor that hasn't answered in this long is "unreachable", not "invalid" */
const VERIFY_TIMEOUT_MS = 8_000;

export type VerifyResult =
  | { ok: true; observed: MarketDataEntitlements }
  | { ok: false; error: MarketDataCredentialError };

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export function alpacaHeaders(c: AlpacaCredentials): Record<string, string> {
  return { 'APCA-API-KEY-ID': c.keyId, 'APCA-API-SECRET-KEY': c.secretKey };
}

export function massiveHeaders(c: MassiveCredentials): Record<string, string> {
  return { Authorization: `Bearer ${c.apiKey}` };
}

function requestFor(input: PutMarketDataCredentials): {
  url: string;
  headers: Record<string, string>;
} {
  if (input.provider === 'alpaca') {
    return {
      url: `${ALPACA_DATA_BASE}/v2/stocks/SPY/bars?timeframe=1Day&limit=1&feed=iex`,
      headers: alpacaHeaders(input.credentials),
    };
  }
  return {
    url: `${MASSIVE_BASE}/v2/aggs/ticker/AAPL/prev`,
    headers: massiveHeaders(input.credentials),
  };
}

/**
 * Whether a Massive response is its plan refusing the data: 403 with
 * `{"status":"NOT_AUTHORIZED"}` (measured 2026-12-15, #2281). The one rule
 * for the key check, the save's probes and real requests — only this is ever
 * recorded as "not in the plan". Reads the body for that one field and drops
 * the rest: never logged or returned (a vendor might echo the key)
 */
export async function massivePlanRefusal(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    const body: unknown = await res.json();
    return (
      typeof body === 'object' &&
      body !== null &&
      (body as { status?: unknown }).status === 'NOT_AUTHORIZED'
    );
  } catch {
    // Not JSON (an HTML block page), or the body stalled
    return false;
  }
}

/**
 * 2xx → ok, stocks included; 401 → the vendor refused the key; 403 →
 * Alpaca: refused (its data endpoint has no plan without IEX bars), Massive:
 * a good key without stocks when it's the plan's refusal
 * (`massivePlanRefusal`), unreachable otherwise; anything else (429, 5xx,
 * timeout, network) → unreachable: nothing is stored and the user can retry,
 * rather than being told a good key is wrong
 */
export async function verifyMarketDataCredentials(
  input: PutMarketDataCredentials,
  fetchImpl: Fetch = fetch,
): Promise<VerifyResult> {
  const { url, headers } = requestFor(input);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { ...headers, Accept: 'application/json' },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: 'vendor_unreachable' };
  }
  if (res.status === 403 && input.provider === 'massive') {
    return (await massivePlanRefusal(res))
      ? { ok: true, observed: { stock: false, etf: false } }
      : { ok: false, error: 'vendor_unreachable' };
  }
  // The body isn't needed; release the connection
  await res.body?.cancel().catch(() => {});
  if (res.ok) return { ok: true, observed: { stock: true, etf: true } };
  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: 'credentials_invalid' };
  }
  return { ok: false, error: 'vendor_unreachable' };
}
