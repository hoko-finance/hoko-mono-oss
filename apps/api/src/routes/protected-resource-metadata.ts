import { apiKeyScope } from '@hoko/schemas';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { mcpResourceUrl, oauthIssuer } from '../lib/public-urls';

/**
 * OAuth 2.0 Protected Resource Metadata (RFC 9728) for the remote MCP
 * endpoint (#2200): how a client that got a 401 from the MCP endpoint finds the
 * authorization server. Mounted at the **api root**, because the documents
 * live at the host root (`<host>/.well-known/…`) and nginx forwards them
 * unchanged (#2203) — unlike everything under `/api/`, which nginx strips.
 *
 * Paths, one document:
 * - `/.well-known/oauth-protected-resource/mcp` (dedicated MCP host,
 *   `PUBLIC_MCP_ORIGIN`) or `…/api/mcp` (same-host layout) — the path form
 *   (RFC 9728 §3.1: the suffix inserted between host and the resource's
 *   path). The 401's `resource_metadata` points at the one matching the
 *   configured layout; both are served so either layout works without
 *   touching this file (the document's content is what differs).
 * - `/.well-known/oauth-protected-resource` — the root form, which the MCP
 *   spec has clients try next. Its `resource` is still the MCP URL, not the
 *   bare origin: a strict RFC 9728 §3.3 reading would want the origin, but
 *   the only protected resource on this host is the MCP endpoint, and a
 *   client compares `resource` with the URL the user typed (Claude rejects
 *   a mismatch). Claude's own example serves the same document at both.
 *
 * Built here rather than with the SDK's `oauthMetadataResponse` /
 * `buildOAuthProtectedResourceMetadata`: the former serves only the path
 * form (and an AS-metadata document #2201 owns), the latter has no
 * `bearer_methods_supported` and throws on an http issuer that isn't
 * localhost / 127.0.0.1 (a self-hosted paper box on a LAN name).
 *
 * Values come from the configured public origin (lib/public-urls.ts), never
 * from the request: behind nginx the api sees `http://localhost:3001`.
 */

export function protectedResourceMetadata() {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [oauthIssuer()],
    // Not `offline_access`: a refresh token isn't a resource requirement
    // (MCP spec: SHOULD NOT be in PRM); the AS metadata may list it
    scopes_supported: [...apiKeyScope.options],
    // Never in a query string (MCP spec MUST NOT), never a form body
    bearer_methods_supported: ['header'],
    resource_name: 'Hoko',
  };
}

/**
 * Public, static, credential-free documents that browser-based clients
 * fetch cross-origin: any origin may read them. Exported for the other
 * `/.well-known/oauth-*` documents (#2201) — app.ts keeps the global
 * allowlist CORS off that whole prefix, so each route there brings its own.
 */
export const wellKnownCors = cors({
  origin: '*',
  allowMethods: ['GET', 'HEAD', 'OPTIONS'],
  maxAge: 86_400,
});

/**
 * A client caches discovery for minutes anyway (Claude ~5); a changed
 * origin is a redeploy, after which five minutes of the old document is
 * harmless
 */
const CACHE = 'public, max-age=300';

export const protectedResourceMetadataRoutes = new Hono()
  .use('*', wellKnownCors)
  .get('/', (c) => {
    c.header('Cache-Control', CACHE);
    return c.json(protectedResourceMetadata(), 200);
  })
  .get('/mcp', (c) => {
    c.header('Cache-Control', CACHE);
    return c.json(protectedResourceMetadata(), 200);
  })
  .get('/api/mcp', (c) => {
    c.header('Cache-Control', CACHE);
    return c.json(protectedResourceMetadata(), 200);
  });
