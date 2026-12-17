import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { clientIp } from '../lib/client-ip';
import {
  type AuthorizeError,
  createAuthorizationRequest,
} from '../lib/oauth/authorization';
import { registerDcrClient } from '../lib/oauth/clients';
import { authorizationServerMetadata } from '../lib/oauth/metadata';
import {
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeToken,
  type TokenError,
} from '../lib/oauth/tokens';
import { oauthConsentUrl } from '../lib/public-urls';
import { oauthIpRateLimit } from '../middleware/rate-limit';
import { wellKnownCors } from './protected-resource-metadata';

/**
 * The OAuth 2.1 authorization server's protocol endpoints (#2201) — what MCP
 * clients (claude.ai, ChatGPT, Claude Code, Codex, Cursor …) call. Public:
 * no Privy login here; the user logs in on the web's consent page, which
 * talks to routes/oauth-consent.ts instead.
 *
 * Public URLs (lib/public-urls.ts): on the dedicated MCP host
 * (`https://mcp.hoko.finance/oauth/token`) nginx passes the path through; in
 * the same-host layout (`<origin>/api/oauth/token`) it strips `/api`. Either
 * way the api sees `/oauth/token`. The two well-known documents live at the
 * host root and arrive unchanged (nginx rules: #2203).
 *
 * Outside the AppType chain: the web never calls these; they speak RFC wire
 * formats (form-encoded bodies, RFC 6749 §5.2 error JSON, an HTML error page,
 * a 302), not the app's JSON conventions.
 *
 * ## CORS
 * Browser-based MCP clients (the MCP Inspector, web IDEs) call the metadata,
 * token, register and revoke endpoints cross-origin, so those answer any
 * origin — without credentials: they take no cookies and nothing here is
 * readable with ambient authority (a token request is only as good as the
 * code + verifier inside it). app.ts skips its allowlist CORS for these
 * paths (`OAUTH_PUBLIC_CORS_PATHS`, plus its own `/.well-known/oauth-`
 * prefix rule). The two metadata documents use the same `wellKnownCors` as
 * the Protected Resource Metadata (#2200); token / register / revoke take
 * POST and their own. The authorize endpoint is a top-level navigation and
 * needs none.
 */

const WELL_KNOWN_PATHS = [
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
] as const;
const POST_PATHS = [
  '/oauth/token',
  '/oauth/register',
  '/oauth/revoke',
] as const;

export const OAUTH_PUBLIC_CORS_PATHS: ReadonlySet<string> = new Set([
  ...WELL_KNOWN_PATHS,
  ...POST_PATHS,
]);

const postCors = cors({
  origin: '*',
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'MCP-Protocol-Version'],
  maxAge: 600,
});

/**
 * Per-IP limits. Generous on token: claude.ai's and ChatGPT's servers call it
 * for all their users from a handful of egress addresses (Anthropic:
 * 160.79.104.0/21), so a per-IP cap there is a cap on every user of that
 * client together. Register is tight — a person adds a connector now and
 * then; the hosted clients use CIMD, not DCR. Authorize is a browser
 * navigation by the user themselves.
 */
const authorizeLimit = oauthIpRateLimit({
  windowMs: 60_000,
  max: 30,
  methods: ['GET'],
});
const tokenLimit = oauthIpRateLimit({
  windowMs: 60_000,
  max: 300,
  methods: ['POST'],
});
const registerLimit = oauthIpRateLimit({
  windowMs: 60_000,
  max: 20,
  methods: ['POST'],
});
const revokeLimit = oauthIpRateLimit({
  windowMs: 60_000,
  max: 60,
  methods: ['POST'],
});

/** Every body here is a handful of short fields */
const smallBody = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) =>
    c.json(
      { error: 'invalid_request', error_description: 'body too large' },
      413,
    ),
});

/** RFC 6749 §5.1: token responses (and errors) must not be cached */
function noStore(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

const oauthErrorBody = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

function tokenError(c: Context, e: TokenError) {
  noStore(c);
  // RFC 6749 §5.2: 400 for everything except invalid_client, which is 401
  const status = e.error === 'invalid_client' ? 401 : 400;
  return c.json(
    { error: e.error, error_description: e.error_description },
    status,
  );
}

/** Form validation failure (a parameter repeated, so it parsed as an array) */
const formHook = (result: { success: boolean }, c: Context) => {
  if (result.success) return;
  noStore(c);
  return c.json(
    {
      error: 'invalid_request',
      error_description: 'malformed request: parameters must appear once',
    },
    400,
  );
};

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        ch
      ] ?? ch,
  );

/**
 * The page shown instead of redirecting back when an authorize request is
 * invalid (never redirect on a request we didn't accept: open redirect). No
 * scripts, no subresources, not frameable.
 */
function authorizeErrorPage(c: Context, e: AuthorizeError) {
  c.header('Cache-Control', 'no-store');
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  );
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization request rejected</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5">
<h1 style="font-size:1.25rem">授权请求无效 · Authorization request rejected</h1>
<p>发起连接的应用发来的授权请求不符合要求，Hoko 没有继续。请回到该应用重试，或联系它的开发者。</p>
<p>The application that sent you here made an invalid authorization request, so Hoko stopped. Go back to the application and try again.</p>
<p><code>${escapeHtml(e.error)}</code>: ${escapeHtml(e.description)}</p>
</body></html>`,
    400,
  );
}

const str = z.string().optional();

const metadataSchema = z
  .object({
    issuer: z.string(),
    authorization_endpoint: z.string(),
    token_endpoint: z.string(),
    registration_endpoint: z.string(),
    revocation_endpoint: z.string(),
    response_types_supported: z.array(z.string()),
    grant_types_supported: z.array(z.string()),
    code_challenge_methods_supported: z.array(z.string()),
    token_endpoint_auth_methods_supported: z.array(z.string()),
    client_id_metadata_document_supported: z.boolean(),
    authorization_response_iss_parameter_supported: z.boolean(),
    scopes_supported: z.array(z.string()),
  })
  .openapi('OAuthAuthorizationServerMetadata');

function metadataRoute(path: string) {
  return createRoute({
    method: 'get',
    path,
    responses: {
      200: {
        description:
          'OAuth 授权服务器元数据（RFC 8414）；两个 well-known 路径返回同一份',
        content: { 'application/json': { schema: metadataSchema } },
      },
    },
  });
}

const authorizeRoute = createRoute({
  method: 'get',
  path: '/oauth/authorize',
  middleware: [authorizeLimit] as const,
  request: {
    query: z.object({
      response_type: str,
      client_id: str,
      redirect_uri: str,
      scope: str,
      state: str,
      code_challenge: str,
      code_challenge_method: str,
      resource: str,
    }),
  },
  responses: {
    302: {
      description:
        '校验全部通过：建一条待批准请求（10 分钟），跳到 web 的授权页 `/oauth/consent?req=<id>`',
    },
    400: {
      description:
        '任何校验失败：显示错误页，**不**重定向回客户端（防开放重定向）',
      content: { 'text/html': { schema: z.string() } },
    },
  },
});

const tokenForm = z.object({
  grant_type: str,
  code: str,
  redirect_uri: str,
  code_verifier: str,
  client_id: str,
  refresh_token: str,
  scope: str,
  resource: str,
});

const tokenRoute = createRoute({
  method: 'post',
  path: '/oauth/token',
  middleware: [tokenLimit, smallBody] as const,
  request: {
    body: {
      required: false,
      content: { 'application/x-www-form-urlencoded': { schema: tokenForm } },
    },
  },
  responses: {
    200: {
      description:
        '签发 access token（不透明，1 小时）与 refresh token（30 天滑动，每次刷新轮换；不论是否申请 offline_access 都发）',
      content: {
        'application/json': {
          schema: z.object({
            access_token: z.string(),
            token_type: z.literal('Bearer'),
            expires_in: z.number(),
            refresh_token: z.string(),
            scope: z.string(),
          }),
        },
      },
    },
    400: {
      description: 'RFC 6749 §5.2 错误（invalid_grant / invalid_request …）',
      content: { 'application/json': { schema: oauthErrorBody } },
    },
    401: {
      description: 'invalid_client',
      content: { 'application/json': { schema: oauthErrorBody } },
    },
  },
});

const registerRoute = createRoute({
  method: 'post',
  path: '/oauth/register',
  middleware: [registerLimit, smallBody] as const,
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z
            .object({
              redirect_uris: z.array(z.string()).min(1).max(10),
              client_name: z.string().max(1000).optional(),
              client_uri: z.string().max(4000).optional(),
              token_endpoint_auth_method: z.string().optional(),
              grant_types: z.array(z.string()).max(10).optional(),
              response_types: z.array(z.string()).max(10).optional(),
            })
            .loose(),
        },
      },
    },
  },
  responses: {
    201: {
      description:
        '动态客户端注册（RFC 7591），只登记公共客户端（不发 secret）；redirect_uris 只收 https 或 loopback',
      content: {
        'application/json': {
          schema: z.object({
            client_id: z.string(),
            client_id_issued_at: z.number(),
            client_name: z.string(),
            client_uri: z.string().optional(),
            redirect_uris: z.array(z.string()),
            grant_types: z.array(z.string()),
            response_types: z.array(z.string()),
            token_endpoint_auth_method: z.literal('none'),
          }),
        },
      },
    },
    400: {
      description:
        'RFC 7591 §3.2.2：invalid_redirect_uri / invalid_client_metadata',
      content: { 'application/json': { schema: oauthErrorBody } },
    },
  },
});

const revokeRoute = createRoute({
  method: 'post',
  path: '/oauth/revoke',
  middleware: [revokeLimit, smallBody] as const,
  request: {
    body: {
      required: false,
      content: {
        'application/x-www-form-urlencoded': {
          schema: z.object({
            token: str,
            token_type_hint: str,
            client_id: str,
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description:
        'RFC 7009：未知 token 也回 200；refresh token 连同整个授权一起吊销，access token 只吊销它自己',
    },
    400: {
      description: 'invalid_request',
      content: { 'application/json': { schema: oauthErrorBody } },
    },
  },
});

const isForm = (c: Context) =>
  (c.req.header('content-type') ?? '')
    .toLowerCase()
    .startsWith('application/x-www-form-urlencoded');

/**
 * client_id of a public client: from the body, or from HTTP Basic with an
 * empty password (RFC 6749 §2.3.1 lets clients send it either way). We issue
 * no secrets, so a non-empty password can only be a misconfigured client
 */
function presentedClientId(
  c: Context,
  bodyClientId: string | undefined,
): { ok: true; clientId: string } | { ok: false; error: TokenError } {
  const auth = c.req.header('Authorization');
  let basicId: string | undefined;
  if (auth?.toLowerCase().startsWith('basic ')) {
    let decoded = '';
    try {
      decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
    } catch {}
    const sep = decoded.indexOf(':');
    const id = sep >= 0 ? decoded.slice(0, sep) : decoded;
    const secret = sep >= 0 ? decoded.slice(sep + 1) : '';
    if (secret !== '' || id === '') {
      return {
        ok: false,
        error: {
          error: 'invalid_client',
          error_description: 'public clients only: no client secret is issued',
        },
      };
    }
    try {
      basicId = decodeURIComponent(id);
    } catch {
      basicId = id;
    }
  }
  if (basicId && bodyClientId && basicId !== bodyClientId) {
    return {
      ok: false,
      error: {
        error: 'invalid_request',
        error_description: 'client_id differs between body and Authorization',
      },
    };
  }
  const clientId = bodyClientId ?? basicId;
  if (!clientId) {
    return {
      ok: false,
      error: {
        error: 'invalid_client',
        error_description: 'client_id is required',
      },
    };
  }
  return { ok: true, clientId };
}

export const oauthProtocolRoutes = new OpenAPIHono();

for (const path of WELL_KNOWN_PATHS) {
  oauthProtocolRoutes.use(path, wellKnownCors);
}
for (const path of POST_PATHS) {
  oauthProtocolRoutes.use(path, postCors);
}

oauthProtocolRoutes
  .openapi(metadataRoute('/.well-known/oauth-authorization-server'), (c) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(authorizationServerMetadata(), 200);
  })
  .openapi(metadataRoute('/.well-known/openid-configuration'), (c) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(authorizationServerMetadata(), 200);
  })
  .openapi(
    authorizeRoute,
    async (c) => {
      const r = await createAuthorizationRequest(c.req.valid('query'));
      if (!r.ok) return authorizeErrorPage(c, r);
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      return c.redirect(oauthConsentUrl(r.requestId), 302);
    },
    (result, c) => {
      if (result.success) return;
      return authorizeErrorPage(c, {
        error: 'invalid_request',
        description: 'malformed request: parameters must appear once',
      });
    },
  )
  .openapi(
    tokenRoute,
    async (c) => {
      if (!isForm(c)) {
        return tokenError(c, {
          error: 'invalid_request',
          error_description: 'body must be application/x-www-form-urlencoded',
        });
      }
      const f = c.req.valid('form');
      const client = presentedClientId(c, f.client_id);
      if (!client.ok) return tokenError(c, client.error);
      if (f.grant_type === 'authorization_code') {
        if (!f.code || !f.redirect_uri || !f.code_verifier) {
          return tokenError(c, {
            error: 'invalid_request',
            error_description:
              'code, redirect_uri and code_verifier are required',
          });
        }
        const r = await exchangeAuthorizationCode({
          code: f.code,
          clientId: client.clientId,
          redirectUri: f.redirect_uri,
          codeVerifier: f.code_verifier,
          resource: f.resource,
        });
        if (!r.ok) return tokenError(c, r);
        noStore(c);
        return c.json(r.tokens, 200);
      }
      if (f.grant_type === 'refresh_token') {
        if (!f.refresh_token) {
          return tokenError(c, {
            error: 'invalid_request',
            error_description: 'refresh_token is required',
          });
        }
        const r = await refreshAccessToken({
          refreshToken: f.refresh_token,
          clientId: client.clientId,
          scope: f.scope,
          resource: f.resource,
        });
        if (!r.ok) return tokenError(c, r);
        noStore(c);
        return c.json(r.tokens, 200);
      }
      return tokenError(c, {
        error: f.grant_type ? 'unsupported_grant_type' : 'invalid_request',
        error_description:
          'grant_type must be authorization_code or refresh_token',
      });
    },
    formHook,
  )
  .openapi(
    registerRoute,
    async (c) => {
      const ct = (c.req.header('content-type') ?? '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        noStore(c);
        return c.json(
          {
            error: 'invalid_client_metadata',
            error_description: 'body must be application/json',
          },
          400,
        );
      }
      const r = await registerDcrClient(c.req.valid('json'), {
        ip: clientIp(c),
        userAgent: c.req.header('User-Agent'),
      });
      noStore(c);
      if (!r.ok) {
        return c.json(
          { error: r.error, error_description: r.error_description },
          400,
        );
      }
      return c.json(r.client, 201);
    },
    (result, c) => {
      if (result.success) return;
      noStore(c);
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description:
            'redirect_uris (1–10 strings) is required; fields must have their RFC 7591 types',
        },
        400,
      );
    },
  )
  .openapi(
    revokeRoute,
    async (c) => {
      if (!isForm(c)) {
        return tokenError(c, {
          error: 'invalid_request',
          error_description: 'body must be application/x-www-form-urlencoded',
        });
      }
      const f = c.req.valid('form');
      if (!f.token) {
        return tokenError(c, {
          error: 'invalid_request',
          error_description: 'token is required',
        });
      }
      const client = presentedClientId(c, f.client_id);
      if (!client.ok) return tokenError(c, client.error);
      await revokeToken({ token: f.token, clientId: client.clientId });
      noStore(c);
      return c.body(null, 200);
    },
    formHook,
  );
