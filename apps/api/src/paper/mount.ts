/**
 * How app.ts differs in paper mode (#1899). Two calls, both no-ops for the
 * live api's routing (route-table.test.ts pins that):
 *
 * - `installPaperRouteGuards` (before the route chain — Hono runs handlers
 *   in registration order, so a guard registered after the routes would
 *   never run first): closes every exchange-accounts endpoint that takes a
 *   real key or removes an account. The paper deployment has no real keys
 *   by construction; a user binding one there would put live credentials
 *   into the paper database (and the paper adapters would refuse to use
 *   them anyway). The reads the web needs stay open. `/market-data` is
 *   not guarded (#2317): the user's own Alpaca / Massive keys are stored
 *   and used here as on the live host — they read vendor data for the
 *   「行情」 page and never reach an exchange adapter.
 *   It also installs the `PAPER_ALLOWED_EMAILS` admission check (#2350,
 *   paper/access.ts) into requireAuth's gate slot: a process-wide hook
 *   rather than a route middleware, because only requireAuth knows the
 *   caller (middleware/auth-gate.ts says why it is a slot).
 * - `mountEditionRoutes` (after the chain, where app.ts used to call the
 *   cloud seam): live → the edition's commercial routes via the
 *   `registerCloudRoutes` seam, exactly as before; paper → `/paper/*`
 *   instead. The hosted-only endpoints and jobs' internal ones have
 *   nothing to act on in a deployment without real accounts or fees.
 */

import type { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { registerCloudRoutes } from '../cloud-routes';
import { installAuthGate } from '../middleware/auth-gate';
import { paperAccessGate } from './access';
import { paperApp } from './routes';

/**
 * exchange-accounts endpoints that stay open in paper mode, by method:
 * - GET: list, portfolio, positions, capabilities, pending-activity — the
 *   web's account pickers and panels read them;
 * - PATCH `/{id}`: rename only, never touches credentials.
 *
 * Closed (404, as if not mounted): `POST /check` and `POST /` (verify / bind
 * a real key), `DELETE /{id}` (unbind — would destroy the paper account's
 * sealed credentials; `/paper/ensure` is the only way rows appear there).
 * Allowlist by method rather than a list of closed paths: an endpoint added
 * later that writes credentials stays closed until someone opens it here.
 */
export const PAPER_OPEN_ACCOUNT_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
]);

const closedInPaper: MiddlewareHandler = async (c, next) => {
  if (!PAPER_OPEN_ACCOUNT_METHODS.has(c.req.method)) {
    // The same body Hono's notFound gives, so a probe can't tell a closed
    // endpoint from a missing one
    return c.text('404 Not Found', 404);
  }
  await next();
};

export function installPaperRouteGuards(app: OpenAPIHono): void {
  installAuthGate(paperAccessGate);
  app.use('/exchange-accounts', closedInPaper);
  app.use('/exchange-accounts/*', closedInPaper);
}

export function mountEditionRoutes(app: OpenAPIHono, paper: boolean): void {
  if (paper) {
    app.route('/', paperApp);
    return;
  }
  registerCloudRoutes(app);
}
