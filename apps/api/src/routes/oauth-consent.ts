import {
  oauthApproveRequest,
  oauthAuthRequestView,
  oauthConsentError,
  oauthConsentRedirect,
  oauthGrantList,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  approveAuthorizationRequest,
  denyAuthorizationRequest,
  getAuthorizationRequestView,
} from '../lib/oauth/authorization';
import { listGrants, revokeGrantForUser } from '../lib/oauth/tokens';
import { ensureUser } from '../lib/users';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

/**
 * The OAuth consent and connected-apps API (#2201) for the web: the consent
 * page (`/oauth/consent?req=<id>`, #2202) reads a pending authorization
 * request and approves / denies it; the settings page lists and revokes
 * grants. Privy login on every route; in the AppType chain so the web gets
 * typed access (the protocol endpoints in routes/oauth.ts are not).
 *
 * ## CSRF
 * Approve is the one action here an attacker would love to trigger, so it
 * matters that these routes authenticate **only** by the Privy bearer token
 * in the Authorization header — never a cookie. A cross-site page can't make
 * the browser attach that header, so there is no ambient credential to ride
 * and no CSRF token is needed. Nor do these routes get the protocol
 * endpoints' open CORS: only the global allowlist applies (the web's own
 * origins), so no other origin can even read a request's details.
 *
 * Built by a factory so tests can mount it behind a stand-in for
 * `requireAuth` (a test can't mint a Privy token); production mounts
 * `oauthConsentRoutes`, the factory applied to the real middleware.
 */

const consentErrors = {
  404: {
    description: '请求不存在',
    content: { 'application/json': { schema: oauthConsentError } },
  },
  409: {
    description: '请求已批准或已拒绝（request_not_pending）',
    content: { 'application/json': { schema: oauthConsentError } },
  },
  410: {
    description: '请求已过期（10 分钟，request_expired）',
    content: { 'application/json': { schema: oauthConsentError } },
  },
};

const idParam = z.object({ id: z.uuid() });

export function oauthConsentRouter(auth: MiddlewareHandler<AuthEnv>) {
  const readLimit = rateLimit({
    windowMs: 60_000,
    max: 60,
    methods: ['GET'],
  });
  const writeLimit = rateLimit({
    windowMs: 60_000,
    max: 30,
    methods: ['POST', 'DELETE'],
  });
  const smallBody = bodyLimit({
    maxSize: 4 * 1024,
    onError: (c) => c.json({ error: 'payload_too_large' as const }, 413),
  });

  const viewRoute = createRoute({
    method: 'get',
    path: '/requests/{id}',
    middleware: [auth, readLimit] as const,
    request: { params: idParam },
    responses: {
      200: {
        description:
          '授权页要展示的内容：客户端（CIMD 显示 client_id 的 host；DCR 标未验证）、回调主机、是否仅 loopback、申请的 scope',
        content: { 'application/json': { schema: oauthAuthRequestView } },
      },
      400: validationErrorResponse,
      ...consentErrors,
    },
  });

  const approveRoute = createRoute({
    method: 'post',
    path: '/requests/{id}/approve',
    middleware: [auth, writeLimit, smallBody] as const,
    request: {
      params: idParam,
      body: {
        content: { 'application/json': { schema: oauthApproveRequest } },
      },
    },
    responses: {
      200: {
        description:
          '批准：签发授权码（一次性、60 秒），返回带 code / state / iss 的回调地址，由页面跳转',
        content: { 'application/json': { schema: oauthConsentRedirect } },
      },
      400: validationErrorResponse,
      ...consentErrors,
    },
  });

  const denyRoute = createRoute({
    method: 'post',
    path: '/requests/{id}/deny',
    middleware: [auth, writeLimit] as const,
    request: { params: idParam },
    responses: {
      200: {
        description:
          '拒绝：返回带 error=access_denied / state / iss 的回调地址，由页面跳转',
        content: { 'application/json': { schema: oauthConsentRedirect } },
      },
      400: validationErrorResponse,
      ...consentErrors,
    },
  });

  const listRoute = createRoute({
    method: 'get',
    path: '/grants',
    middleware: [auth, readLimit] as const,
    responses: {
      200: {
        description:
          '当前用户已授权、仍有有效 token 的应用（未吊销），按授权时间倒序',
        content: { 'application/json': { schema: oauthGrantList } },
      },
    },
  });

  const revokeRoute = createRoute({
    method: 'delete',
    path: '/grants/{id}',
    middleware: [auth, writeLimit] as const,
    request: { params: idParam },
    responses: {
      200: {
        description: '吊销该授权：其下全部 access / refresh token 立即失效',
        content: {
          'application/json': { schema: z.object({ ok: z.literal(true) }) },
        },
      },
      400: validationErrorResponse,
      404: {
        description: '授权不存在、已吊销或不属于当前用户（不区分）',
        content: {
          'application/json': {
            schema: z.object({ error: z.literal('not_found') }),
          },
        },
      },
    },
  });

  return new OpenAPIHono<AuthEnv>({ defaultHook: validationDefaultHook() })
    .openapi(viewRoute, async (c) => {
      const r = await getAuthorizationRequestView(c.req.valid('param').id);
      c.header('Cache-Control', 'no-store');
      if (!r.ok) {
        if (r.error === 'not_found') return c.json({ error: r.error }, 404);
        if (r.error === 'request_expired') {
          return c.json({ error: r.error }, 410);
        }
        return c.json({ error: r.error }, 409);
      }
      return c.json(r.view, 200);
    })
    .openapi(approveRoute, async (c) => {
      const user = await ensureUser(c.get('privyDid'));
      const r = await approveAuthorizationRequest(
        c.req.valid('param').id,
        user.id,
        c.req.valid('json').scopes,
      );
      // The redirect URL carries the authorization code
      c.header('Cache-Control', 'no-store');
      if (!r.ok) {
        if (r.error === 'not_found') return c.json({ error: r.error }, 404);
        if (r.error === 'request_expired') {
          return c.json({ error: r.error }, 410);
        }
        return c.json({ error: r.error }, 409);
      }
      return c.json({ redirectTo: r.redirectTo }, 200);
    })
    .openapi(denyRoute, async (c) => {
      const r = await denyAuthorizationRequest(c.req.valid('param').id);
      c.header('Cache-Control', 'no-store');
      if (!r.ok) {
        if (r.error === 'not_found') return c.json({ error: r.error }, 404);
        if (r.error === 'request_expired') {
          return c.json({ error: r.error }, 410);
        }
        return c.json({ error: r.error }, 409);
      }
      return c.json({ redirectTo: r.redirectTo }, 200);
    })
    .openapi(listRoute, async (c) => {
      const user = await ensureUser(c.get('privyDid'));
      return c.json({ grants: await listGrants(user.id) }, 200);
    })
    .openapi(revokeRoute, async (c) => {
      const user = await ensureUser(c.get('privyDid'));
      if (!(await revokeGrantForUser(user.id, c.req.valid('param').id))) {
        return c.json({ error: 'not_found' as const }, 404);
      }
      return c.json({ ok: true as const }, 200);
    });
}

export const oauthConsentRoutes = oauthConsentRouter(requireAuth);
