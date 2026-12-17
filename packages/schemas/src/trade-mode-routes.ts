/**
 * Which api routes follow the trading mode (epic #2346, #2349) — the single
 * source for both ends of the in-page live / paper switch.
 *
 * A live-host page switched to paper still talks to two backends: trading
 * goes to the paper api (`/api-paper`), while account-agnostic user data
 * (watchlist, language, market-data source keys, playbooks, notification
 * channel settings) stays on the live api, so it is the same data in both
 * modes (2026-12-16 decision, Discussion #2330). The web routes
 * each request by this table (apps/web `apiFetch`, and the WS URL); the api
 * checks the `X-Hoko-Mode` header against the same table (#2350). One
 * table, so the two ends can never disagree about where a route lives.
 *
 * Keyed by **path prefix in whole segments** of the api's own path (after
 * the `/api` prefix nginx / vite strip); the longest matching key wins.
 * Most keys are a single first segment — every top-level mount point in
 * apps/api is a distinct first segment, so that is "by mount point", and
 * nested mounts (`/options/settlements`, `/agent/v1`) follow their parent
 * without a second entry. A mount point whose routes don't all belong to
 * the same side is **split** (#2362: `/notifications`; #2368:
 * `/preferences`): it gets entries for its sub-paths, and apps/api's
 * `trade-mode-routes.test.ts` requires every route mounted under a split
 * prefix to resolve to an entry of its own, so the parent's class never
 * silently decides a sub-route.
 *
 * - `mode`: in paper mode the request goes to the paper api. Anything that
 *   reads or writes accounts, orders, positions, or rows those reference —
 *   and what the paper side produces for the user (its notifications, its
 *   price alerts, the chart drawings those alerts are anchored on).
 * - `shared`: always the live api.
 *
 * Unlisted prefixes read as `shared`. That default is only safe because it
 * is never relied on for a mounted route: apps/api's
 * `trade-mode-routes.test.ts` fails as soon as a mounted prefix is missing
 * from this table (the hosted-only prefixes are listed in their own table,
 * checked by its own test under `cloud/`, so this open-source file doesn't
 * name them). A new route therefore gets a deliberate class, not the
 * default. `shared` rather than `mode` as the fallback because the hosted
 * routes the default ends up covering at runtime all live only on the live
 * api — the paper api doesn't mount them, so routing them there would 404.
 */

import { z } from 'zod';

export type TradeModeRouteClass = 'mode' | 'shared';

/**
 * Request header carrying the page's trading mode (`live` | `paper`) on
 * every api request from the web. The api rejects a mismatch on `mode`
 * routes (#2350): a request reaching the wrong backend — a proxy misroute,
 * a stale bundle — must fail rather than read or trade on the other side.
 */
export const TRADE_MODE_HEADER = 'X-Hoko-Mode';

/**
 * The same value on the WebSocket URL (`/ws?mode=paper`): browsers can't
 * set custom headers on a WebSocket handshake, and the query string is the
 * only other part of the upgrade request the page controls
 */
export const TRADE_MODE_QUERY_PARAM = 'mode';

export const TRADE_MODE_VALUES = ['live', 'paper'] as const;
export type TradeMode = (typeof TRADE_MODE_VALUES)[number];

/**
 * 409 from either api when the request's mode (header, or `?mode=` on the
 * WS handshake) says it was meant for the other backend (#2350): the live
 * api got `paper` on a `mode` route, or the paper api got anything but
 * `paper`. `serverMode` is what this backend is, so the web can tell a
 * misroute from a stale bundle without guessing. Not retryable as is: the
 * same request to the same backend gets the same answer
 */
export const tradeModeMismatchError = z.object({
  error: z.literal('trade_mode_mismatch'),
  serverMode: z.enum(TRADE_MODE_VALUES),
});
export type TradeModeMismatchError = z.infer<typeof tradeModeMismatchError>;

/**
 * 403 from the paper api on every authenticated route when the person is
 * off its `PAPER_ALLOWED_EMAILS` list (#2350), returned before anything is
 * created for them (no user row, no wallet). The web falls back to live on
 * it; 403 rather than 401 so it isn't read as "login expired"
 */
export const paperNotAllowedError = z.object({
  error: z.literal('paper_not_allowed'),
});
export type PaperNotAllowedError = z.infer<typeof paperNotAllowedError>;

/**
 * The table. Reasons inline where the class isn't obvious from the name.
 */
export const TRADE_MODE_ROUTE_CLASSES: ReadonlyMap<
  string,
  TradeModeRouteClass
> = new Map<string, TradeModeRouteClass>([
  // —— Follow the mode ——
  ['/perps', 'mode'],
  // Includes `/options/settlements` (first segment)
  ['/options', 'mode'],
  ['/positions', 'mode'],
  ['/exchange-accounts', 'mode'],
  // Referenced by orders / position_lots foreign keys: must live in the
  // same database as the orders that use them
  ['/templates', 'mode'],
  // Anchored on orders / positions, which exist only on one side
  ['/trade-notes', 'mode'],
  // The paper api filters the contract list to what the paper venue lists
  ['/markets', 'mode'],
  // Onboarding state is about bound exchange accounts
  ['/onboarding', 'mode'],
  ['/copy-trading', 'mode'],
  // Mounted only by the paper api (`HOKO_PAPER=1`): wallet, ensure, reset
  ['/paper', 'mode'],
  // Account / order / position pushes come from the backend that holds them
  ['/ws', 'mode'],
  // `/platform` is split. `/status`: is engine's conditional-order monitor
  // running (#1856). In paper mode the TP / SL the user relies on are
  // watched by the *paper* engine, so the status bar must report that one;
  // the live engine being up says nothing about them
  ['/platform', 'mode'],
  ['/platform/status', 'mode'],

  // Price alerts and in-site notifications follow the mode (2026-12-16
  // decision, #2362; #2349 first had both shared). Each side's engine
  // evaluates its own alerts and writes its own notification rows, so a
  // paper-mode page must read the paper copy: with these shared, a paper
  // page listed live notifications and never saw its own fills / TP / SL,
  // and an alert set in paper mode was judged by the live engine. A paper
  // alert fires in-site plus sound only: the paper deployment scrubs the
  // Telegram / Web Push credentials (#1895), and the paper database holds
  // no push subscription or Telegram chat to deliver to
  ['/price-alerts', 'mode'],
  // `/notifications` is split. The bare path is the in-site list (with the
  // unread count it carries); marking read acts on those same rows
  ['/notifications', 'mode'],
  ['/notifications/read', 'mode'],
  // Chart state follows the mode (2026-12-16 decision, #2368; #2349 first
  // had it shared with the rest of `/preferences`). Drawings live here, and
  // the price alerts anchored on them already follow the mode: with one
  // shared copy, moving or deleting a line in paper mode moved only the
  // paper alert, leaving the live one on a line that had moved or was gone
  // (and the reverse). Every key of the store goes with it — drawings,
  // indicators, layouts, and the chart / trade / confirmation preferences
  // kept in the same store — since the route is the unit both ends route
  // and check by. A paper side with no copy yet starts from defaults: the
  // paper api can't read the live database, and copying in the browser
  // would carry live drawings that live alerts are anchored on
  ['/preferences/chart-states', 'mode'],

  // —— Shared with live ——
  // `/preferences` is split (#2368). The bare path is the UI language read;
  // language, watchlist and its groups are one copy for both modes.
  // `/preferences/watchlist` also covers `/watchlist/order`,
  // `/watchlist/move` and `/watchlist/groups*`
  ['/preferences', 'shared'],
  ['/preferences/language', 'shared'],
  ['/preferences/watchlist', 'shared'],
  // The user's own market-data source keys (「行情」 page)
  ['/market-data', 'shared'],
  // The delivery side of `/notifications`: one set of channel settings,
  // push subscriptions and Telegram bindings, on the live api only (the
  // paper deployment has no channel to deliver through). `/telegram` also
  // covers `/telegram/link-code`, `/telegram/{id}` and Telegram's own
  // inbound `/telegram/webhook`
  ['/notifications/preferences', 'shared'],
  ['/notifications/subscriptions', 'shared'],
  ['/notifications/telegram', 'shared'],
  // Native push device tokens (#2342): delivery side, like `/subscriptions`
  ['/notifications/devices', 'shared'],
  // Sends a test message through those channels
  ['/notifications/test', 'shared'],
  // Account deletion (#2333): the account is the live one; the paper
  // deployment keeps no account of its own to delete
  ['/account', 'shared'],
  // Native shell version policy (#2332): set in the live deployment's
  // `.env`, about the shell rather than either backend
  ['/platform/client-version', 'shared'],
  // Only references users
  ['/trade-playbooks', 'shared'],
  ['/api-keys', 'shared'],
  ['/agent', 'shared'],
  ['/mcp', 'shared'],
  ['/oauth', 'shared'],
  ['/.well-known', 'shared'],
  // Server clock for chart countdowns: either api's clock is the same clock
  ['/time', 'shared'],
  ['/health', 'shared'],
  // OpenAPI doc, mounted only under the dev fallback / EXPOSE_OPENAPI_DOC
  ['/doc', 'shared'],
]);

/**
 * The path's segments: query / fragment dropped and empty segments (a
 * leading `//`, a trailing `/`) skipped, so whatever form a caller hands in
 * classifies the same way
 */
function routeSegments(path: string): string[] {
  const clean = path.split(/[?#]/, 1)[0] ?? '';
  return clean.split('/').filter((s) => s !== '');
}

/**
 * `/perps/orders?x=1` → `/perps`: the mount point. `''` and `/` give `/`
 */
export function apiRoutePrefix(path: string): string {
  return `/${routeSegments(path)[0] ?? ''}`;
}

/**
 * The table key that decides `path`: the longest key that is a prefix of it
 * in whole segments (`/notifications/read` for `/notifications/read?x`,
 * `/notifications` for `/notifications`, nothing for `/perpsx`). Undefined =
 * unlisted. Exported for the coverage test that keeps split prefixes strict
 */
export function tradeModeRouteKey(path: string): string | undefined {
  const segments = routeSegments(path);
  for (let n = segments.length; n > 0; n -= 1) {
    const key = `/${segments.slice(0, n).join('/')}`;
    if (TRADE_MODE_ROUTE_CLASSES.has(key)) return key;
  }
  return undefined;
}

/**
 * The class of an api path (without the `/api` prefix). A Map lookup, not
 * an object index: `/constructor` or `/__proto__` must not find anything
 */
export function tradeModeRouteClass(path: string): TradeModeRouteClass {
  const key = tradeModeRouteKey(path);
  if (key === undefined) return 'shared';
  return TRADE_MODE_ROUTE_CLASSES.get(key) ?? 'shared';
}
