import { trackEvent } from '@hoko/telemetry';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import { cors } from 'hono/cors';
import { createMiddleware } from 'hono/factory';
import {
  type AgentPrincipal,
  type AgentTokenError,
  verifyAgentToken,
} from '../lib/agent-token';
import { touchApiKeyLastUsed } from '../lib/api-keys';
import { env } from '../lib/env';
import {
  authInfoFor,
  createHokoMcpServer,
  principalOf,
} from '../lib/mcp-tools';
import { protectedResourceMetadataUrl, publicOrigin } from '../lib/public-urls';
import { bearerToken } from '../middleware/api-key';
import {
  agentAuthFailureLimit,
  agentCredentialRateLimit,
  agentCredentialSubject,
} from '../middleware/rate-limit';
import { annotateTelemetryContext } from '../middleware/trace';

/**
 * The remote MCP endpoint (#2200, #2187): `ALL /mcp`, public at
 * `https://mcp.hoko.finance/mcp` (PUBLIC_MCP_ORIGIN) or, without a dedicated
 * host, `<PUBLIC_WEB_ORIGIN>/api/mcp` (nginx strips `/api`; see
 * lib/public-urls.ts). claude.ai / ChatGPT
 * connectors, Claude Code, Codex, Cursor … connect here; the tools are the
 * read-only agent API's (lib/mcp-tools.ts).
 *
 * ## Transport: stateless, both protocol eras
 * `createMcpHandler(…, { legacy: 'stateless' })` answers each POST with a
 * fresh server instance — 2026-07-28 clients (per-request envelope) and
 * 2025-era clients (`initialize` handshake, served without a session) alike;
 * most clients in the field are still 2025-era. Nothing is held between
 * requests, so any api instance can serve any request and there's no
 * session store to lose on a deploy. GET / DELETE (2025 session
 * operations) are 405.
 *
 * ## Order of the gates
 * CORS (preflight answered here) → Origin → bearer token (no token → 401)
 * → this IP's failed-check window full? 429 without a lookup → verify
 * (failure → counted against the IP, 401) → per-credential limit → the SDK
 * handler, which reads the body under `MCP_MAX_BODY_BYTES`.
 *
 * Unlike `/agent/v1`, the per-IP limit counts failed credential checks
 * only (`agentAuthFailureLimit`): hosted connectors call from a few shared
 * addresses for all their users, and a per-IP count of every request would
 * be one quota for all of them. A made-up key still costs at most one
 * lookup per failure-window slot; an authenticated request is bounded by
 * its credential's quota alone.
 */

type McpEnv = {
  Variables: {
    agentPrincipal: AgentPrincipal;
    /** For app.onError's 5xx reports only (see middleware/api-key.ts) */
    telemetryUserId: string;
  };
};

/** The scope every tool needs; advertised on the 401 (MCP spec SHOULD) */
const BASE_SCOPE = 'read';

/**
 * Upper bound on a `/mcp` request body: 64 KiB. Every request this server
 * answers is a small JSON-RPC message — `initialize` with the client's
 * capabilities is a few KiB at most, and the tools take a handful of
 * filters (ids, symbols, dates, a limit). 64 KiB is an order of magnitude
 * above that and far below the SDK's 4 MiB default (or nginx's 1 MiB),
 * which would let one credential make each request buffer megabytes.
 *
 * Enforced by the SDK handler (`maxRequestBodySize`), i.e. after the token
 * check: an over-size answer is never a signal to someone without a
 * credential, and the 413 is the SDK's own JSON-RPC error body, the same
 * shape as its other rejections (and our Origin 403).
 */
export const MCP_MAX_BODY_BYTES = 64 * 1024;

/**
 * Exact origins (scheme + host + port) a browser page may call `/mcp` from:
 * the web's CORS list plus the public web origin.
 *
 * The MCP transport spec makes Origin validation a MUST (403 when present
 * and not allowed): it is the DNS-rebinding / cross-site guard for servers
 * reachable from a browser. Hosted connectors (claude.ai, ChatGPT) call from
 * their backends and, as far as their docs say, send no Origin; CLI clients
 * never do — so an absent Origin passes, and the credential is what
 * authorizes. A browser-based client on another site is refused until its
 * origin is added here on purpose.
 *
 * Not the SDK's `validateOriginHeader`: that matches hostnames ignoring the
 * port, so allowing `localhost` (the dev web) would allow every local page
 * on any port. Exact origins, as CORS compares them.
 */
export function mcpAllowedOrigins(): ReadonlySet<string> {
  const list = [...env.CORS_ORIGINS.split(','), publicOrigin()];
  const out = new Set<string>();
  for (const raw of list) {
    const o = normalizeOrigin(raw.trim());
    if (o) out.add(o);
  }
  return out;
}

/** `scheme://host[:port]`, lowercased; undefined = not an http(s) origin */
function normalizeOrigin(value: string): string | undefined {
  if (!value || value === 'null') return undefined;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

/** Absent Origin → allowed; present → must be on the list (deny on doubt) */
export function mcpOriginAllowed(
  origin: string | undefined,
  allowed: ReadonlySet<string>,
): boolean {
  if (origin === undefined) return true;
  const o = normalizeOrigin(origin.trim());
  return o !== undefined && allowed.has(o);
}

const TOKEN_ERROR_TEXT: Record<AgentTokenError, string> = {
  invalid_token: 'The access token is invalid',
  token_expired: 'The access token has expired',
  token_revoked: 'The access token has been revoked',
  invalid_audience: 'The access token was not issued for this resource',
};

/** RFC 6750 §3 quoted-string: escape `\` and `"`, keep it printable ASCII */
function quoted(value: string): string {
  return `"${value.replaceAll(/[\\"]/g, '\\$&').replaceAll(/[^\x20-\x7e]/g, ' ')}"`;
}

/**
 * The 401 challenge. `resource_metadata` points at the path-form PRM
 * (RFC 9728 §5.1): clients take it from here before probing well-known
 * URLs, and a strict client gets the exact document for `/api/mcp`.
 *
 * No `error` when no token was sent (RFC 6750 §3.1: a request without
 * credentials SHOULD NOT get an error code — it's the first step of
 * discovery, not a failure). Expired / revoked tokens are `invalid_token`
 * (MCP authorization spec: 401 for invalid or expired tokens), told apart
 * in the description only.
 */
export function mcpUnauthorized(
  c: Context,
  error: AgentTokenError | undefined,
): Response {
  const params = [
    ...(error
      ? [
          `error=${quoted('invalid_token')}`,
          `error_description=${quoted(TOKEN_ERROR_TEXT[error])}`,
        ]
      : []),
    `resource_metadata=${quoted(protectedResourceMetadataUrl())}`,
    `scope=${quoted(BASE_SCOPE)}`,
  ];
  c.header('WWW-Authenticate', `Bearer ${params.join(', ')}`);
  c.header('Cache-Control', 'no-store');
  return c.json(
    error
      ? { error: 'invalid_token', error_description: TOKEN_ERROR_TEXT[error] }
      : { error: 'unauthorized', error_description: 'Bearer token required' },
    401,
  );
}

/**
 * The MCP route's own CORS — the global allowlist CORS skips `/mcp`
 * (app.ts). The same origins as the Origin check (a browser that may send
 * the request may read the answer), the MCP request headers on the
 * preflight, and `WWW-Authenticate` exposed: a browser-based client must
 * read the 401's challenge to find the authorization server.
 * `Mcp-Session-Id` is exposed for 2025-era clients that look for it (this
 * server is stateless and never sets one).
 *
 * Unlike `/agent/v1`, which sends no CORS at all: that API serves local
 * tools and scripts; MCP clients include browser-based ones (inspectors,
 * web IDEs), and the spec's answer to the browser risk is the Origin check
 * plus a bearer token no page holds by default — not refusing CORS.
 */
function mcpCors(allowed: ReadonlySet<string>) {
  return cors({
    origin: (origin) => (mcpOriginAllowed(origin, allowed) ? origin : null),
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Authorization',
      'Content-Type',
      'Accept',
      'MCP-Protocol-Version',
      'Mcp-Session-Id',
      'Mcp-Method',
      'Mcp-Name',
      'Last-Event-ID',
    ],
    exposeHeaders: [
      'WWW-Authenticate',
      'Mcp-Session-Id',
      'MCP-Protocol-Version',
      'X-Request-Id',
    ],
    maxAge: 600,
  });
}

export function createMcpRoutes(
  deps: {
    verify?: typeof verifyAgentToken;
    now?: () => number;
    allowedOrigins?: ReadonlySet<string>;
  } = {},
) {
  const verify = deps.verify ?? verifyAgentToken;
  const allowed = deps.allowedOrigins ?? mcpAllowedOrigins();

  const handler = createMcpHandler(
    (ctx) => {
      const principal = principalOf(ctx.authInfo);
      // The route authenticates before calling the handler; no principal
      // here is a wiring bug, never an anonymous session
      if (!principal) throw new Error('mcp: no principal on the request');
      return createHokoMcpServer(principal, {
        ...(deps.now ? { now: deps.now } : {}),
      });
    },
    {
      legacy: 'stateless',
      maxRequestBodySize: MCP_MAX_BODY_BYTES,
      // Rejected requests (bad protocol headers, unsupported version …) are
      // the client's 4xx, and console.warn/error would file them as our
      // errors (telemetry console hook); a log line is enough
      onerror: (err) => console.log(`[mcp] ${err.message}`),
    },
  );

  const originGuard = createMiddleware(async (c, next) => {
    if (mcpOriginAllowed(c.req.header('Origin'), allowed)) return next();
    // Same body shape as the SDK's originValidationResponse
    return c.json(
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Forbidden: Origin not allowed' },
        id: null,
      },
      403,
    );
  });

  // One instance per route tree: in-memory fallback state is per instance,
  // and refuse / record must see the same window (see agentAuthFailureLimit)
  const authFailures = agentAuthFailureLimit();

  const authenticate = createMiddleware<McpEnv>(async (c, next) => {
    const token = bearerToken(c);
    // Not counted against the IP: no lookup, and every connector starts
    // its discovery this way
    if (!token) return mcpUnauthorized(c, undefined);
    const refused = await authFailures.refuse(c);
    if (refused) return refused;
    const r = await verify(token);
    if (!r.ok) {
      await authFailures.record(c);
      // The reason only — never any fragment of the token (as requireApiKey)
      trackEvent('mcp_auth_failed', { reason: r.error });
      return mcpUnauthorized(c, r.error);
    }
    const p = r.principal;
    c.set('agentPrincipal', p);
    c.set('telemetryUserId', p.ownerDid);
    annotateTelemetryContext({ userId: p.ownerDid });
    // Not awaited: bookkeeping must not slow or fail the read
    if (p.kind === 'api_key' && p.apiKeyId)
      void touchApiKeyLastUsed(p.apiKeyId);
    await next();
  });

  // One quota per credential, shared with /agent/v1 (agentCredentialRateLimit)
  const subject = (c: Context<McpEnv>) =>
    agentCredentialSubject(c.get('agentPrincipal'));
  const keyLimit = agentCredentialRateLimit<McpEnv>(subject, 'api_key');
  const grantLimit = agentCredentialRateLimit<McpEnv>(subject, 'agent_oauth');
  const credentialLimit = createMiddleware<McpEnv>((c, next) =>
    c.get('agentPrincipal').kind === 'oauth'
      ? grantLimit(c, next)
      : keyLimit(c, next),
  );

  return new Hono<McpEnv>()
    .use('*', mcpCors(allowed))
    .use('*', originGuard)
    .use('*', authenticate)
    .use('*', credentialLimit)
    .all('/', async (c) => {
      const res = await handler.fetch(c.req.raw, {
        authInfo: authInfoFor(c.get('agentPrincipal')),
      });
      // Behind nginx an SSE answer must not sit in the proxy buffer (the
      // stream would arrive in one piece at the end); harmless on JSON
      const headers = new Headers(res.headers);
      headers.set('X-Accel-Buffering', 'no');
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    });
}
