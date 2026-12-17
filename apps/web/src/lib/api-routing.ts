/**
 * Which backend a request goes to while a live-host page is switched to
 * paper (#2349, epic #2346). Pure, with the page's mode passed in, so the
 * whole matrix (live / switched / paper host / paper-only build) is tested
 * in one process; `apiFetch` and the market WebSocket bind it to this
 * page's constants.
 *
 * Request-level, not a second base URL: after the switch, account-agnostic
 * data (watchlist, language, notification channel settings …) still reads
 * and writes the live copy, so the same page talks to both apis —
 * sometimes under one mount point: the notification list goes to paper
 * while its channel settings stay on live (#2362), chart state goes to
 * paper while language and the watchlist stay on live (#2368). Which route is
 * which is the shared table in `@hoko/schemas` (trade-mode-routes.ts), the
 * same one the api checks `X-Hoko-Mode` against (#2350). The `api` /
 * `paperApi` / `cloudApi` clients keep their `/api` base and their callers
 * don't change: the rewrite happens once, under them.
 *
 * Relative imports only: lib/api.ts imports this and is itself imported by
 * the repo-root tests/ (see the note at the top of lib/api.ts).
 */
import {
  TRADE_MODE_HEADER,
  TRADE_MODE_QUERY_PARAM,
  tradeModeRouteClass,
} from '@hoko/schemas';
import { IS_PAPER_HOST, TRADE_MODE, type TradeMode } from './paper-mode';

export interface ApiRouting {
  /** Sent on every request as `X-Hoko-Mode` (the page's `IS_PAPER_MODE`) */
  mode: TradeMode;
  /**
   * Rewrite `mode` routes to `/api-paper` (the page's
   * `IS_PAPER_ON_LIVE_HOST`). Only a switched live-host page: on the paper
   * host and in the paper-only build `/api` already is the paper api, and
   * there is no `/api-paper` there to go to
   */
  paperOnLiveHost: boolean;
}

/**
 * Routing for a page on `paperHost` acting in `mode`. Pure so a test can
 * walk live / switched / paper host / paper-only build; rewriting is the
 * same condition as `IS_PAPER_ON_LIVE_HOST` (paper-mode.ts)
 */
export function apiRoutingFor(paperHost: boolean, mode: TradeMode): ApiRouting {
  return { mode, paperOnLiveHost: mode === 'paper' && !paperHost };
}

/**
 * This page's routing: fixed per page load, like the mode itself —
 * switching reloads the page (lib/paper-mode.ts)
 */
export const PAGE_API_ROUTING: ApiRouting = apiRoutingFor(
  IS_PAPER_HOST,
  TRADE_MODE,
);

/** Where the live host reverse-proxies the paper api (nginx / vite dev) */
export const PAPER_API_BASE = '/api-paper';

const API_BASE = '/api';

/**
 * The api-relative rest of a same-origin `/api` path (`/api/perps?x` →
 * `/perps?x`), or undefined for anything else — another origin, `/api-…`
 * front-end routes like `/api-binding`, or a path already on `/api-paper`
 */
function apiRest(path: string): string | undefined {
  if (path === API_BASE) return '';
  const next = path.charAt(API_BASE.length);
  if (!path.startsWith(API_BASE) || (next !== '/' && next !== '?')) {
    return undefined;
  }
  return path.slice(API_BASE.length);
}

function routePath(path: string, routing: ApiRouting): string {
  if (!routing.paperOnLiveHost) return path;
  const rest = apiRest(path);
  if (rest === undefined || tradeModeRouteClass(rest) !== 'mode') return path;
  return `${PAPER_API_BASE}${rest}`;
}

/**
 * The request target for this page's mode. The hc clients hand `apiFetch`
 * a root-relative string (`/api/...`); a `URL` / `Request` is handled too
 * so a future caller can't slip past the routing by changing the shape.
 * Only same-origin targets are touched
 */
export function routeApiInput(
  input: RequestInfo | URL,
  routing: ApiRouting,
): RequestInfo | URL {
  if (!routing.paperOnLiveHost) return input;
  if (typeof input === 'string') {
    // Absolute URLs (another origin, or this one spelled out) go through
    // the URL branch so the origin check applies
    if (!input.startsWith('/') || input.startsWith('//')) {
      if (!URL.canParse(input)) return input;
      const routed = routeApiInput(new URL(input), routing);
      return routed instanceof URL ? routed.toString() : input;
    }
    return routePath(input, routing);
  }
  if (input instanceof URL) {
    if (typeof location === 'undefined' || input.origin !== location.origin) {
      return input;
    }
    const routed = routePath(input.pathname, routing);
    if (routed === input.pathname) return input;
    const url = new URL(input);
    url.pathname = routed;
    return url;
  }
  // Request: rebuild it on the routed URL, keeping method / body / headers
  const routed = routeApiInput(new URL(input.url), routing);
  return routed instanceof URL && routed.toString() !== input.url
    ? new Request(routed, input)
    : input;
}

/**
 * Whether a (routed) request target is the paper backend behind
 * `/api-paper` — what `apiFetch` watches for the fallback to live (#2352).
 * Same-origin only, like the rewrite itself
 */
export function isPaperApiTarget(input: RequestInfo | URL): boolean {
  let path: string;
  if (typeof input === 'string' && input.startsWith('/')) {
    if (input.startsWith('//')) return false;
    path = input;
  } else {
    const raw =
      typeof input === 'string' || input instanceof URL ? input : input.url;
    if (typeof location === 'undefined' || !URL.canParse(raw)) return false;
    const url = new URL(raw);
    if (url.origin !== location.origin) return false;
    path = url.pathname;
  }
  const next = path.charAt(PAPER_API_BASE.length);
  return (
    path.startsWith(PAPER_API_BASE) &&
    (next === '' || next === '/' || next === '?')
  );
}

/** `init` with this page's `X-Hoko-Mode` set (every request, both routes) */
export function withTradeModeHeader(
  init: RequestInit | undefined,
  mode: TradeMode,
): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set(TRADE_MODE_HEADER, mode);
  return { ...init, headers };
}

/**
 * Path of the market / account push socket. `/ws` follows the mode (the
 * account pushes come from the backend that holds the account). The mode
 * rides on the query string because a browser can't set headers on a
 * WebSocket handshake; the api checks it like the header (#2350)
 */
export function marketWsPath(routing: ApiRouting): string {
  const base = routing.paperOnLiveHost ? PAPER_API_BASE : API_BASE;
  return `${base}/ws?${TRADE_MODE_QUERY_PARAM}=${routing.mode}`;
}
