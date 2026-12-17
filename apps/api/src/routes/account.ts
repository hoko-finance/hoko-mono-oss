import {
  accountDeletionError,
  accountDeletionPreview,
  accountDeletionRequest,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  ACCOUNT_DELETION_AVAILABLE,
  accountDeletionPreview as buildPreview,
  confirmModeOf,
  deleteAccount,
  deletionConfirmed,
} from '../lib/account-deletion';
import { ensureUser } from '../lib/users';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import {
  type AuthEnv,
  fetchPrivyEmails,
  requireAuth,
} from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

/**
 * Account deletion (`/account`, #2333, App Store 5.1.1(v)); the logic and
 * the decisions behind it are in lib/account-deletion.ts.
 *
 * Every endpoint answers 404 `not_available` where deletion isn't offered
 * (paper host, public edition, AUTH_MODE=local, dev auth bypass) — checked
 * before anything else, so not even the account lookup happens there.
 *
 * The confirmation is checked against Privy's own record of the login
 * emails (fetchPrivyEmails), not users.email: that column is a signup-time
 * snapshot and may be empty. It costs a Privy call, which is why the
 * preview is fetched only when the dialog opens and both are rate limited.
 */

const notAvailable = {
  description:
    '本部署不提供删除账号（paper 机、开源版、AUTH_MODE=local、dev 鉴权旁路）',
  content: { 'application/json': { schema: accountDeletionError } },
};
const identityUnavailable = {
  description: '取不到登录身份的邮箱（Privy 暂时不可用），稍后重试',
  content: { 'application/json': { schema: accountDeletionError } },
};

const previewRateLimit = rateLimit({
  windowMs: 60_000,
  max: 20,
  methods: ['GET'],
});
/** Deleting is done once; anything faster is a script */
const writeRateLimit = rateLimit({
  windowMs: 60_000,
  max: 5,
  methods: ['POST'],
});

const previewRoute = createRoute({
  method: 'get',
  path: '/deletion-preview',
  middleware: [requireAuth, previewRateLimit] as const,
  responses: {
    200: {
      description:
        '删除前的确认信息：将取消 / 删除的托管单、提醒、绑定数，交易所上不受影响的挂单数，确认方式',
      content: { 'application/json': { schema: accountDeletionPreview } },
    },
    404: notAvailable,
    502: identityUnavailable,
  },
});

const deleteRoute = createRoute({
  method: 'post',
  path: '/delete',
  middleware: [requireAuth, writeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: accountDeletionRequest } },
    },
  },
  responses: {
    200: {
      description:
        '已删除（停用 + 匿名化），并已尝试删除 Privy 用户（登录邮箱）。privyDeleted=false：本地照删，Privy 那边待补删。之后原登录身份的请求一律 401 account_deleted',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.literal(true),
            privyDeleted: z.boolean(),
          }),
        },
      },
    },
    400: validationErrorResponse,
    404: notAvailable,
    422: {
      description:
        'confirm_mismatch：输入的不是当前登录邮箱（或无邮箱时的 DELETE）',
      content: { 'application/json': { schema: accountDeletionError } },
    },
    502: identityUnavailable,
  },
});

const NOT_AVAILABLE = { error: 'not_available' as const };
const IDENTITY_UNAVAILABLE = { error: 'identity_unavailable' as const };

export const accountRoutes = new OpenAPIHono<AuthEnv>({
  defaultHook: validationDefaultHook(),
})
  .openapi(previewRoute, async (c) => {
    if (!ACCOUNT_DELETION_AVAILABLE) return c.json(NOT_AVAILABLE, 404);
    const did = c.get('privyDid');
    const user = await ensureUser(did);
    const emails = await fetchPrivyEmails(did);
    if (emails === null) return c.json(IDENTITY_UNAVAILABLE, 502);
    return c.json(await buildPreview(user.id, confirmModeOf(emails)), 200);
  })
  .openapi(deleteRoute, async (c) => {
    if (!ACCOUNT_DELETION_AVAILABLE) return c.json(NOT_AVAILABLE, 404);
    const did = c.get('privyDid');
    const user = await ensureUser(did);
    const emails = await fetchPrivyEmails(did);
    if (emails === null) return c.json(IDENTITY_UNAVAILABLE, 502);
    if (!deletionConfirmed(c.req.valid('json').confirm, emails)) {
      return c.json({ error: 'confirm_mismatch' as const }, 422);
    }
    const r = await deleteAccount({ id: user.id, privyDid: did });
    // ensureUser just found the row, so only a concurrent hard delete (none
    // exists) could make it vanish; answer like the identity is gone
    if (!r.ok) return c.json(NOT_AVAILABLE, 404);
    return c.json({ ok: true as const, privyDeleted: r.privyDeleted }, 200);
  });
