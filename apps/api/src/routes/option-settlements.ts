import { optionSettlementsResult } from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { listLocalOptionSettlements } from '../lib/option-settlements';
import { ensureUser } from '../lib/users';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

/**
 * List of option expiry delivery/exercise settlement records (a separate
 * route file: isolated from parallel changes to routes/options.ts; mount
 * point is /options/settlements in app.ts).
 *
 * Read-only endpoint: data is backfilled into the DB by the sync path
 * (lib/option-settlements.ts); this reads the local table without hitting
 * the exchange. Cursor pagination copies perp-activity's keyset approach
 * (settled_at comes from the exchange's millisecond timestamp, satisfying
 * the cursor's millisecond-precision contract).
 */

const listRoute = createRoute({
  method: 'get',
  path: '/',
  // Local read without hitting the exchange; rate-limit tier same as other
  // panel lists (only guards against script abuse)
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 120, methods: ['GET'] }),
  ] as const,
  request: {
    // Input basis same as perpListQuery (the cursor is opaque to the
    // client, passed back as is)
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      cursor: z.string().max(128).optional(),
    }),
  },
  responses: {
    200: {
      description:
        '期权到期交割/行权的结算流水（游标分页，settled_at 倒序）。' +
        '历史口径同永续历史委托：解绑账户后历史仍可见，不返回 error 空态',
      content: { 'application/json': { schema: optionSettlementsResult } },
    },
  },
});

const router = new OpenAPIHono<AuthEnv>();

export const optionSettlementsRoutes = router.openapi(listRoute, async (c) => {
  const { limit, cursor } = c.req.valid('query');
  const user = await ensureUser(c.get('privyDid'));
  const r = await listLocalOptionSettlements(user.id, { limit, cursor });
  // accountId is the agent API's (#2183); the panel's shape stays as it was
  return c.json(
    {
      ...r,
      settlements: r.settlements.map(({ accountId: _, ...s }) => s),
    },
    200,
  );
});
