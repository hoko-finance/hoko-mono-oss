import {
  API_KEY_MAX_PER_USER,
  apiKeyCreated,
  apiKeyCreateRequest,
  apiKeyLimit,
  apiKeyList,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { createApiKey, listApiKeys, revokeApiKey } from '../lib/api-keys';
import { ensureUser } from '../lib/users';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

/**
 * Hoko API Key management (`/api-keys`, #2182): the logged-in user creates,
 * lists and revokes the read-only keys AI assistants use on `/agent/v1/*`.
 * Privy login only — a Hoko API Key can't manage keys (requireAuth refuses
 * it), so a leaked key can't mint itself successors. Storage is in
 * lib/api-keys.ts.
 */

const notFound = z.object({ error: z.literal('not_found') });

/**
 * 10 creates / min / user: a person creates a key now and then; anything
 * faster is a script minting keys
 */
const createRateLimit = rateLimit({
  windowMs: 60_000,
  max: 10,
  methods: ['POST'],
});
const revokeRateLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  methods: ['DELETE'],
});

/** The body is a name and two small fields; 16KB is generous */
const createBodyLimit = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => c.json({ error: 'payload_too_large' as const }, 413),
});

const listRoute = createRoute({
  method: 'get',
  path: '/',
  middleware: [requireAuth] as const,
  responses: {
    200: {
      description:
        '当前用户未吊销的 Hoko API Key（含已过期的），按创建时间倒序；不含明文与哈希',
      content: { 'application/json': { schema: apiKeyList } },
    },
  },
});

const createKeyRoute = createRoute({
  method: 'post',
  path: '/',
  middleware: [requireAuth, createRateLimit, createBodyLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: apiKeyCreateRequest } },
    },
  },
  responses: {
    201: {
      description:
        '新建 Hoko API Key。`key` 是明文，只在这一次响应里出现，服务端只存哈希',
      content: { 'application/json': { schema: apiKeyCreated } },
    },
    400: validationErrorResponse,
    409: {
      description: `api_key_limit：每个用户最多 ${API_KEY_MAX_PER_USER} 把未吊销的`,
      content: { 'application/json': { schema: apiKeyLimit } },
    },
    413: {
      description: '请求体超过 16KB',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('payload_too_large') }),
        },
      },
    },
  },
});

const revokeRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  middleware: [requireAuth, revokeRateLimit] as const,
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description: '吊销（写 revoked_at，保留记录）；吊销后立即失效',
      content: {
        'application/json': { schema: z.object({ ok: z.literal(true) }) },
      },
    },
    400: validationErrorResponse,
    404: {
      description: 'key 不存在、已吊销或不属于当前用户（三者不区分）',
      content: { 'application/json': { schema: notFound } },
    },
  },
});

export const apiKeysRoutes = new OpenAPIHono<AuthEnv>({
  defaultHook: validationDefaultHook(),
})
  .openapi(listRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json({ keys: await listApiKeys(user.id) }, 200);
  })
  .openapi(createKeyRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const r = await createApiKey(user.id, c.req.valid('json'));
    if (!r.ok) return c.json({ error: r.error, limit: r.limit }, r.status);
    // The only copy of the plaintext: keep it out of every cache
    c.header('Cache-Control', 'no-store');
    return c.json(r.key, 201);
  })
  .openapi(revokeRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    if (!(await revokeApiKey(user.id, c.req.valid('param').id))) {
      return c.json({ error: 'not_found' as const }, 404);
    }
    return c.json({ ok: true as const }, 200);
  });
