import type { AppType } from '@hoko/api';
// Relative path rather than the `@/i18n` alias: this file is imported
// directly by the repo-root tests/, and bun only applies paths mapping to
// "files covered by the cwd's tsconfig" (same reason as ./auth).
import { ACCOUNT_DELETED_ERROR } from '@hoko/schemas';
import { hc } from 'hono/client';
import { t } from '../i18n';
// Same-directory relative path rather than the `@/lib/auth` alias:
// tests/web-session-expiry.test.ts imports this file directly, and bun only
// applies paths mapping to "files covered by the cwd's tsconfig"; with the
// alias back, this chain wouldn't resolve under the root `bun test`.
import { withEditionHeaders } from './api-edition';
import { apiBaseUrl } from './api-origin';
import {
  type ApiRouting,
  isPaperApiTarget,
  PAGE_API_ROUTING,
  routeApiInput,
  withTradeModeHeader,
} from './api-routing';
import { AUTH_ENABLED, notifyAccountDeleted, notifyUnauthorized } from './auth';
import { observePaperResponse } from './paper-switch/fallback';
import { getAccessToken } from './privy-token';

/**
 * Cap on waiting for a token. getAccessToken's renewal goes over Privy's
 * network, and `.catch` only covers reject, not "hangs and never returns" —
 * once it hangs, the request is never sent, and the AbortSignal.timeout each
 * query attaches to init.signal has no listener (the signal is only
 * listened to once fetch actually starts), so every query site-wide stays
 * pending forever. A timeout counts as no token; see readAccessToken.
 */
const TOKEN_TIMEOUT_MS = 8_000;

/**
 * The request carried no token (logged out / renewal failed / renewal timed
 * out) and was rejected by the server.
 *
 * Such failures must never be equated with "session expired": a network
 * blip, a block, or a delay beyond TOKEN_TIMEOUT_MS on that one Privy
 * renewal request looks exactly the same in getAccessToken's return value as
 * a truly revoked refresh token. Both used to go through
 * notifyUnauthorized, so one blip force-logged-out an active user, cleared
 * caches and kicked them back to the login page. Now it throws and takes the
 * normal error path: queries retry as usual (see providers.tsx), and the
 * next attempt most likely gets a token.
 */
export class AuthTokenUnavailableError extends Error {
  constructor() {
    super(t('auth-could-not-obtain-session-token-check'));
    this.name = 'AuthTokenUnavailableError';
  }
}

async function readAccessToken(): Promise<string | null> {
  return Promise.race([
    getAccessToken().catch(() => null),
    new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), TOKEN_TIMEOUT_MS),
    ),
  ]);
}

function withAuth(init: RequestInit | undefined, token: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return { ...init, headers };
}

/**
 * Response of a request → its trace id.
 *
 * A WeakMap rather than stuffing the id into the Response: Response is
 * read-only, and it's all each throw site has. Kept here,
 * `requestTraceId(res)` can retrieve the same id when building the error
 * object, so the frontend's reported event matches the server's (see
 * lib/telemetry-policy.ts). The WeakMap is keyed by Response and entries
 * are dropped once the request is garbage-collected, so it doesn't grow.
 */
const traceIds = new WeakMap<Response, string>();

/**
 * Gets a response's trace id (for carrying trace_id into thrown error
 * objects)
 */
export function requestTraceId(res: Response): string | undefined {
  return traceIds.get(res);
}

/**
 * Stamps a trace id on the request and returns it for WeakMap bookkeeping.
 *
 * **If there's an idempotency key, use it as the trace id**: the requests
 * most in need of tracing (place/cancel/amend) already carry one, and it's
 * already this operation's unique identity — the server's client_ref, the
 * orders row and replay detection all hang off it. A separate id would just
 * be one more thing to cross-reference.
 * Other requests (market data, position queries) have no idempotency key
 * and get a random one.
 */
function withTrace(init: RequestInit | undefined): {
  init: RequestInit;
  traceId: string;
} {
  const headers = new Headers(init?.headers);
  const traceId = headers.get('Idempotency-Key') || crypto.randomUUID();
  headers.set('X-Request-Id', traceId);
  return { init: { ...init, headers }, traceId };
}

/**
 * The fetch shared by the Hono RPC client (end-to-end type inference, zod
 * schemas defined once). In dev it goes through the Vite proxy /api →
 * localhost:3001.
 *
 * In a live-host page switched to paper, trading routes are rewritten to
 * `/api-paper` here, under every client (api-routing.ts, #2349); every
 * request also says which mode the page is in (`X-Hoko-Mode`).
 *
 * Auth (audit M-15): each request fetches a Privy access token on the spot
 * (getAccessToken is a module-level function with built-in caching and
 * renewal, not a hook, so it can be called directly here); otherwise, once
 * Privy is configured in production, every authenticated endpoint always
 * returns 401. Token fetching and sending live together in the fetch wrapper
 * rather than a headers factory: a 401 retry must resend the same request
 * with a new token, which a headers factory can't do.
 *
 * Three outcomes for a 401, split by "did this shot actually carry a
 * token":
 * - none (couldn't get one) → AuthTokenUnavailableError, not judged expired.
 *   The request is still sent without a token so public market endpoints
 *   keep working during Privy blips (they never needed auth);
 * - carried but rejected → refetch the token and send once more. A single
 *   401 isn't proof: the server must reach Privy's JWKS to verify tokens,
 *   and a blip on that hop is a 401 too. The 401 is returned by middleware
 *   before the handler, with nothing processed on the server, so resending
 *   once is safe even for order requests;
 * - both shots rejected → notifyUnauthorized; AuthGate forces logout back
 *   to the login page.
 *
 * If no token can be obtained before the resend, it's likewise not judged
 * expired: for a truly revoked session the Privy SDK itself flips
 * `authenticated` to false and AuthGate still sends the user back to the
 * login page — better one missing expiry notice than wrongly killing an
 * active user's session again.
 */
export function apiFetch(
  input: RequestInfo | URL,
  rawInit?: RequestInit,
): Promise<Response> {
  return apiFetchWith(PAGE_API_ROUTING, input, rawInit);
}

/**
 * `apiFetch` with the routing passed in, so tests can drive every host /
 * mode combination through the real request path (auth, retry, headers)
 * in one process. Routing is applied once, before the first attempt: the
 * 401 resend must go to the same backend as the request it repeats
 */
export async function apiFetchWith(
  routing: ApiRouting,
  rawInput: RequestInfo | URL,
  rawInit?: RequestInit,
): Promise<Response> {
  const input = routeApiInput(rawInput, routing);
  // Stamp the trace id first; both branches (dev fallback / normal auth)
  // need it; likewise the headers added by the edition seam (api-edition.ts;
  // none in the open-source edition) and the page's trading mode, which the
  // api checks against the route's class (#2350)
  const { init, traceId } = withTrace(
    withTradeModeHeader(withEditionHeaders(rawInit), routing.mode),
  );
  // Routed to the paper backend (a switched live-host page): its answers
  // are watched for "paper isn't usable here" (paper_not_allowed / backend
  // missing) to fall back to live (paper-switch/fallback.ts, #2352)
  const toPaper = routing.paperOnLiveHost && isPaperApiTarget(input);
  const stamp = (r: Response): Response => {
    traceIds.set(r, traceId);
    if (toPaper) observePaperResponse(r);
    return r;
  };

  if (!AUTH_ENABLED) return stamp(await fetch(input, init));

  const token = await readAccessToken();
  const res = stamp(await fetch(input, token ? withAuth(init, token) : init));
  if (res.status !== 401) return res;
  // The token was accepted but its account was deleted (#2333): definitive,
  // not a verification blip, so no resend and not an expiry either
  if (await isAccountDeleted(res)) {
    notifyAccountDeleted();
    return res;
  }
  if (!token) throw new AuthTokenUnavailableError();

  const retryToken = await readAccessToken();
  if (!retryToken) throw new AuthTokenUnavailableError();
  // The resend reuses the same traceId: to the user it's one operation, and
  // splitting it into two traces would hide the sequence "first shot 401,
  // succeeded after refetching the token"
  const retry = stamp(await fetch(input, withAuth(init, retryToken)));
  if (retry.status === 401) notifyUnauthorized();
  return retry;
}

/**
 * Whether a 401 is the server's `account_deleted` rather than a rejected
 * token. Reads a clone: the caller still gets the untouched body.
 */
async function isAccountDeleted(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { error?: unknown } | null;
    return body?.error === ACCOUNT_DELETED_ERROR;
  } catch {
    return false;
  }
}

/**
 * Client for the open-source routes. The hosted edition has additional
 * routes not in `AppType`, and its client reuses this same apiFetch (#899)
 * — auth / trace id / seam headers / 401 retry are defined only once.
 * `/api` in a browser; the iOS / Android builds call a remote origin
 * (lib/api-origin.ts), and every client below takes the same base
 */
export const api = hc<AppType>(apiBaseUrl(), { fetch: apiFetch });

/**
 * Unified timeout fallback for query requests: react-query's signal only
 * covers "cancel on component unmount / query invalidation", not "the
 * server hangs and never returns" — the latter leaves queries isPending
 * forever and the page stuck in loading (bun --hot orphaning DB connections
 * and mobile network black holes have both shown this symptom). Every
 * queryFn gets its timeout attached here; those needing longer (aggregate
 * endpoints fetching exchanges per account) pass custom milliseconds.
 *
 * Mutations don't go through here: abandoning a place/cancel POST midway
 * can't undo the server's processing, and a client timeout error would only
 * tempt users to resubmit (riskier before idempotency landed), so better to
 * wait. Idempotent, replayable mutations (e.g. the terms re-record) attach
 * their own AbortSignal.timeout.
 */
export function queryInit(
  signal?: AbortSignal,
  timeoutMs = 10_000,
): { init: { signal: AbortSignal } } {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    init: { signal: signal ? anySignal([signal, timeout]) : timeout },
  };
}

/**
 * `AbortSignal.any`, or the same thing by hand where it's missing: WebKit
 * only has it from iOS / Safari 17.4. Without the fallback every query
 * threw a TypeError before sending anything on older iOS — found in the iOS
 * app on an iOS 17.2 simulator (#2339), where the app's floor is iOS 16;
 * Safari tabs and the home-screen PWA on those versions were hit the same
 * way. The reason is carried over as is (a timeout stays a TimeoutError).
 */
export function anySignal(
  signals: AbortSignal[],
  native:
    | ((s: AbortSignal[]) => AbortSignal)
    | undefined = typeof AbortSignal.any === 'function'
    ? (s) => AbortSignal.any(s)
    : undefined,
): AbortSignal {
  if (native) return native(signals);
  const controller = new AbortController();
  const aborted = signals.find((s) => s.aborted);
  if (aborted) {
    controller.abort(aborted.reason);
    return controller.signal;
  }
  const onAbort = (e: Event) => {
    for (const s of signals) s.removeEventListener('abort', onAbort);
    controller.abort((e.target as AbortSignal).reason);
  };
  for (const s of signals) s.addEventListener('abort', onAbort);
  return controller.signal;
}
