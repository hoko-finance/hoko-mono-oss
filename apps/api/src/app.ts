import { captureError } from '@hoko/telemetry';
import { OpenAPIHono } from '@hono/zod-openapi';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';
import { allowedBrowserOrigins } from './lib/browser-origins';
import { devFallbacksEnabled, env } from './lib/env';
import { isShuttingDown } from './lib/lifecycle';
import { traceMiddleware } from './middleware/trace';
import { tradeModeGuard } from './middleware/trade-mode';
import { installPaperRouteGuards, mountEditionRoutes } from './paper/mount';
import { accountRoutes } from './routes/account';
import { agentRoutes } from './routes/agent';
import { agentDataSourcesRoutes } from './routes/agent-data-sources';
import { apiKeysRoutes } from './routes/api-keys';
import { clientVersionRoutes } from './routes/client-version';
import { copyTradingRoutes } from './routes/copy-trading';
import { exchangeAccountsRoutes } from './routes/exchange-accounts';
import { marketDataRoutes } from './routes/market-data';
import { marketsRoutes } from './routes/markets';
import { createMcpRoutes } from './routes/mcp';
import { notificationsRoutes } from './routes/notifications';
import { OAUTH_PUBLIC_CORS_PATHS, oauthProtocolRoutes } from './routes/oauth';
import { oauthConsentRoutes } from './routes/oauth-consent';
import { onboardingRoutes } from './routes/onboarding';
import { optionSettlementsRoutes } from './routes/option-settlements';
import { optionsRoutes } from './routes/options';
import { perpsRoutes } from './routes/perps';
import { platformStatusRoutes } from './routes/platform-status';
import { positionsRoutes } from './routes/positions';
import { preferencesRoutes } from './routes/preferences';
import { priceAlertsRoutes } from './routes/price-alerts';
import { protectedResourceMetadataRoutes } from './routes/protected-resource-metadata';
import { templatesRoutes } from './routes/templates';
import { timeRoutes } from './routes/time';
import { tradeNotesRoutes } from './routes/trade-notes';
import { tradePlaybooksRoutes } from './routes/trade-playbooks';
import {
  createWsHandlers,
  upgradeWebSocket,
  wsHandshakeRateLimit,
  wsUpgradeGuard,
} from './ws/hub';

const app = new OpenAPIHono();
// Global fallback (audit L-4): uncaught exceptions are logged uniformly and
// only generic JSON goes out; the error path no longer uses the framework's
// default 500 (which may include stack text)
app.onError((err, c) => {
  // The request context is available only here (the console hook sees a log
  // line with no subject), so report once explicitly with
  // method/path/identity.
  // HTTPException is a deliberate business "rejection": 4xx are all expected
  // (not logged in, invalid params, rate-limit hit); reporting them would be
  // treating noise as failure; only 5xx means something really went wrong
  const status = err instanceof HTTPException ? err.status : 500;
  if (status >= 500) {
    captureError(err, {
      source: 'http',
      method: c.req.method,
      path: c.req.routePath || c.req.path,
      status,
      // The Privy DID requireAuth set on c. This app instance has no AuthEnv
      // generic (the route tree is attached one .route() at a time), so read
      // from c.var and assert; routes that didn't pass requireAuth have none,
      // undefined — reported as anonymous then. /agent/v1 routes have no
      // privyDid by design; requireApiKey leaves the key owner's DID for
      // reports only (#2183)
      userId:
        (c.var as { privyDid?: string }).privyDid ??
        (c.var as { telemetryUserId?: string }).telemetryUserId,
      // From c.var rather than ALS: onError is called **outside**
      // traceMiddleware's store.run() (the exception was already thrown out
      // of run), by which time ALS has unwound
      trace_id: (c.var as { traceId?: string }).traceId,
    });
  }
  if (err instanceof HTTPException) return err.getResponse();
  console.error(
    `[error] unhandled ${c.req.method} ${c.req.path}:`,
    err instanceof Error ? err.stack : err,
  );
  return c.json({ error: 'internal_error' as const }, 500);
});
// Tracing is mounted first: it must cover every later middleware and handler
// (including errors thrown in cors/limiter), and the response header is
// written back to the frontend. See middleware/trace.ts
app.use('*', traceMiddleware);
app.use('*', logger());
// CORS allows only allowlisted origins (default: local web dev, plus the
// native app shells' bundled pages — lib/browser-origins.ts), no longer
// Access-Control-Allow-Origin: *
const corsAllowlist = cors({
  origin: allowedBrowserOrigins(),
  // With cross-origin deployment (web and api on different origins),
  // browsers can't read custom response headers by default.
  // Expose the trace id: when a user reports a problem they can hand it over
  // from devtools, locating every event on both ends at once (frontend
  // reporting uses its own generated copy, not depending on this header)
  exposeHeaders: ['X-Request-Id'],
});
// …except the paths that answer CORS themselves (or deliberately not at all).
// Each is skipped here because the allowlist's answer would be wrong for it,
// not just redundant: its preflight would be answered (204) before the
// route's own CORS ever ran.
// - the agent API (#2183): serves assistants and local tools, never a page,
//   so no browser origin — the web's included — may read it with a key
//   cross-origin. No CORS headers at all; a preflight gets nothing to allow;
// - the remote MCP endpoint (#2200): its own CORS lets the preflight carry
//   the MCP headers and exposes WWW-Authenticate (routes/mcp.ts);
// - the OAuth well-known documents (#2200, #2201): public, read by
//   browser-based clients from any origin (routes/protected-resource-
//   metadata.ts `wellKnownCors`; every route under this prefix brings it);
// - the OAuth protocol endpoints that browser-based MCP clients call
//   cross-origin — token / register / revoke, plus the OIDC-path copy of the
//   AS metadata (#2201): credential-less `*` CORS in routes/oauth.ts. Not the
//   consent API under /oauth/requests|grants: Privy-only, allowlist as usual
function corsHandledByRoute(path: string): boolean {
  return (
    path === '/agent/v1' ||
    path.startsWith('/agent/v1/') ||
    path === '/mcp' ||
    path.startsWith('/.well-known/oauth-') ||
    OAUTH_PUBLIC_CORS_PATHS.has(path)
  );
}
app.use('*', (c, next) =>
  corsHandledByRoute(c.req.path) ? next() : corsAllowlist(c, next),
);

// Both apis (#2350): a request stamped for the other backend (X-Hoko-Mode,
// `?mode=` on /ws) is refused before any route runs. After CORS so the 409
// still carries the allow-origin header the page needs to read it; rules in
// middleware/trade-mode.ts
app.use('*', tradeModeGuard);

// Paper deployment only (#1899): closes real-key binding, and (#2350) admits
// only PAPER_ALLOWED_EMAILS through requireAuth. Registered before the route
// tree so it runs first; nothing is registered without HOKO_PAPER
// (paper/mount.ts, pinned by paper/route-table.test.ts)
if (env.HOKO_PAPER) installPaperRouteGuards(app);

/**
 * Route tree: chained mounting keeps Hono RPC end-to-end type inference
 * (web's hc<AppType>)
 */
const routes = app
  // 503 during shutdown: LB/K8s probes use it to take this instance out of
  // rotation during rolling deploys so new requests stop coming in; in-flight
  // requests are finished by Bun.serve's draining (see index.ts)
  .get('/health', (c) =>
    isShuttingDown()
      ? c.json({ ok: false as const, status: 'shutting_down' as const }, 503)
      : c.json({ ok: true as const, status: 'ok' as const }, 200),
  )
  // Server clock for the chart's countdown (#1844); public and unthrottled
  // like /health, see routes/time.ts
  .route('/time', timeRoutes)
  // Is engine's conditional-order monitor running (#1856); public,
  // account-free, see routes/platform-status.ts
  .route('/platform', platformStatusRoutes)
  // Native app min / latest version per platform (#2332); public,
  // account-free, see routes/client-version.ts
  .route('/platform', clientVersionRoutes)
  // Agent Kit public-data directory (#2188): public, per-IP limited. Keep it
  // ahead of any authenticated `/agent/v1` router (see the route file)
  .route('/agent/v1', agentDataSourcesRoutes)
  .route('/exchange-accounts', exchangeAccountsRoutes)
  .route('/markets', marketsRoutes)
  .route('/options', optionsRoutes)
  // Separate route file (isolated from parallel changes to
  // routes/options.ts); the path still sits under /options
  .route('/options/settlements', optionSettlementsRoutes)
  .route('/perps', perpsRoutes)
  // Cross-market-type position management view (perps ∪ options). Separate
  // from /perps and /options: each of those covers only one market type (see
  // routes/positions.ts)
  .route('/positions', positionsRoutes)
  .route('/templates', templatesRoutes)
  .route('/copy-trading', copyTradingRoutes)
  .route('/onboarding', onboardingRoutes)
  .route('/preferences', preferencesRoutes)
  .route('/notifications', notificationsRoutes)
  // Trade-reason notes (#1981): writes by anchor; reads ride on the rows of
  // the order / position / review lists (see routes/trade-notes.ts)
  .route('/trade-notes', tradeNotesRoutes)
  // Trade playbooks (#2081): the user's own rules / checklists, per user
  .route('/trade-playbooks', tradePlaybooksRoutes)
  // Chart price alerts (#2025): stored here, evaluated by engine
  .route('/price-alerts', priceAlertsRoutes)
  // Hoko API Keys (#2182): read-only keys for AI assistants, managed with
  // the Privy login; the keys themselves are only accepted on /agent/v1
  .route('/api-keys', apiKeysRoutes)
  // Users' own market-data source keys (#2282): the 「行情」 page's stocks /
  // forex / futures windows are fetched with the viewer's key
  .route('/market-data', marketDataRoutes)
  // Remote MCP OAuth (#2201): the consent page's and the connected-apps
  // list's Privy-authenticated API. The protocol endpoints sharing the
  // `/oauth` prefix are mounted below, outside this chain
  .route('/oauth', oauthConsentRoutes)
  // Account deletion (#2333): hosted live terminal only, 404 elsewhere (see
  // routes/account.ts)
  .route('/account', accountRoutes)
  // Pre-upgrade handshake rate limit (audit L-6) + Origin allowlist +
  // global/per-IP connection caps; auth/subscribe protocol in ws/hub.ts
  // (audit M-1)
  .get(
    '/ws',
    wsHandshakeRateLimit,
    wsUpgradeGuard,
    upgradeWebSocket(createWsHandlers),
  );

// The read-only agent API (#2183), Hoko API Key auth per route (see
// routes/agent.ts for why not a router-wide use). Outside the AppType chain:
// the web never calls it, and its types would only cost the web's compile
app.route('/agent/v1', agentRoutes);

// The remote MCP endpoint (#2200): public at https://mcp.hoko.finance/mcp
// (PUBLIC_MCP_ORIGIN; nginx passes /mcp through) or, without a dedicated
// host, <web origin>/api/mcp (nginx strips /api) — see lib/public-urls.ts.
// The agent API's reads as MCP tools for hosted / CLI assistants.
// Outside the AppType chain for the same reason as /agent/v1
app.route('/mcp', createMcpRoutes());
// Its Protected Resource Metadata (RFC 9728), at the api root: the documents
// live at <host>/.well-known/…, forwarded by nginx unstripped (#2203)
app.route(
  '/.well-known/oauth-protected-resource',
  protectedResourceMetadataRoutes,
);

// The OAuth authorization server's protocol endpoints (#2201): /oauth/
// authorize|token|register|revoke and the two well-known metadata documents
// at the root. Outside the AppType chain: MCP clients call them, never the web
app.route('/', oauthProtocolRoutes);

// Hosted-only routes are mounted via the seam, outside the routes chain
// above: that chain is exported as AppType for the open-source frontend. The
// open-source edition's seam is an empty implementation (#899, see
// cloud-seam-types.ts).
// Placed before /doc: when running locally the docs still show them.
// The paper deployment mounts `/paper/*` here instead (paper/mount.ts);
// without HOKO_PAPER this is the plain `registerCloudRoutes(app)` as before
mountEditionRoutes(app, env.HOKO_PAPER);

// The OpenAPI spec isn't exposed by default: it lays out every endpoint,
// param schema and error code to unauthenticated visitors, effectively a map
// of the attack surface; the frontend's hc<AppType> uses compile-time types
// and never fetches it at runtime, so turning it off doesn't affect
// functionality. To view the docs, run the service locally (auto-mounted
// under the dev fallback), or temporarily set EXPOSE_OPENAPI_DOC=1. The
// criterion ignores NODE_ENV — that kind of check silently fails when the
// production .env forgets to set it.
if (devFallbacksEnabled || env.EXPOSE_OPENAPI_DOC) {
  app.doc('/doc', {
    openapi: '3.1.0',
    info: { title: 'Hoko API', version: '0.0.1' },
  });
}

export type AppType = typeof routes;
// The paper deployment's `/paper/*` (#1899), outside the AppType chain like
// the hosted routes; see paper/routes.ts
export type { PaperAppType } from './paper/routes';
export { app };
