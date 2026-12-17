/**
 * Server-side check of the page's trading mode (#2350, epic #2346).
 *
 * A live-host page switched to paper routes each request by the table in
 * `@hoko/schemas` (`tradeModeRouteClass`): trading to the paper api,
 * account-agnostic data to the live api. The web stamps every request with
 * `X-Hoko-Mode` (and the WS URL with `?mode=`), and both apis compare it
 * with what they are. If the routing ever goes wrong — a route missed in the
 * table, a proxy rule pointing the wrong way, a stale bundle — a request
 * meant for paper must not place or read a real order, and the reverse must
 * not silently land in the paper database. So the mismatch fails here, at
 * the door, in one place for every route.
 *
 * | this api | value          | route class | result |
 * | -------- | -------------- | ----------- | ------ |
 * | any      | (absent)       | any         | pass   |
 * | live     | `live`         | any         | pass   |
 * | live     | `paper`        | `shared`    | pass   — routed here on purpose |
 * | live     | `paper`        | `mode`      | 409    |
 * | paper    | `paper`        | any         | pass   |
 * | paper    | `live`         | any         | 409    — the paper api only serves paper |
 * | any      | anything else  | any         | 409    |
 *
 * - **Absent = pass.** Agents / MCP clients, the service worker's and
 *   notification code's bare fetches, and PWA-cached bundles from before
 *   the switch don't send it; refusing them would break all of those for
 *   no safety gain (they were never routed by mode).
 * - **Unknown values (wrong case, empty, a joined duplicate like
 *   `paper, live`) are a mismatch, not "absent".** A client that sends the
 *   header knows about modes; a value we can't read means we can't confirm
 *   the request is meant for this backend, and on the live api guessing
 *   "live" is exactly the wrong-money mistake this check exists for. 409
 *   with the same code rather than a separate 400: the web's reaction is the
 *   same (this backend isn't the one the page thinks), and only the web's
 *   own constants are ever sent.
 * - **WS:** browsers can't set headers on the handshake, so for `/ws` the
 *   `?mode=` query parameter is read as well (a header, if some client does
 *   send one, is checked too). Read only on `/ws`: other routes may have a
 *   query parameter of their own called `mode`.
 * - The class comes from the request path as this api sees it (nginx has
 *   already stripped `/api` / `/api-paper`), by the same longest-prefix
 *   lookup the web classifies by — so a split mount point is checked per
 *   sub-path (#2362: `/notifications` list and mark-read are `mode`, its
 *   channel settings `shared`; #2368: `/preferences/chart-states` is
 *   `mode`, language and the watchlist `shared`).
 */

import {
  TRADE_MODE_HEADER,
  TRADE_MODE_QUERY_PARAM,
  TRADE_MODE_VALUES,
  type TradeMode,
  type TradeModeMismatchError,
  tradeModeRouteClass,
} from '@hoko/schemas';
import type { MiddlewareHandler } from 'hono';
import { env } from '../lib/env';

function isTradeMode(value: string): value is TradeMode {
  return (TRADE_MODE_VALUES as readonly string[]).includes(value);
}

/**
 * Whether one carried mode value is acceptable on this api for this path.
 * `undefined` = not sent
 */
export function tradeModeAccepted(
  serverMode: TradeMode,
  path: string,
  requested: string | undefined,
): boolean {
  if (requested === undefined) return true;
  if (!isTradeMode(requested)) return false;
  if (serverMode === 'paper') return requested === 'paper';
  // Live api: `paper` is expected on shared routes (a paper-mode page reads
  // its watchlist, notification channel settings, … here) and wrong on
  // everything that follows the mode
  return requested === 'live' || tradeModeRouteClass(path) === 'shared';
}

export function createTradeModeGuard(serverMode: TradeMode): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    const carried = [
      c.req.header(TRADE_MODE_HEADER),
      path === '/ws' ? c.req.query(TRADE_MODE_QUERY_PARAM) : undefined,
    ];
    if (carried.some((v) => !tradeModeAccepted(serverMode, path, v))) {
      const body: TradeModeMismatchError = {
        error: 'trade_mode_mismatch',
        serverMode,
      };
      return c.json(body, 409);
    }
    await next();
  };
}

/** What this process is: the paper api iff HOKO_PAPER */
export const SERVER_TRADE_MODE: TradeMode = env.HOKO_PAPER ? 'paper' : 'live';

export const tradeModeGuard = createTradeModeGuard(SERVER_TRADE_MODE);
