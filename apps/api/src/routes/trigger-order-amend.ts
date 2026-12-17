import {
  type ConditionalAmendRequest,
  conditionalAmendRequest,
} from '@hoko/schemas';
import { z } from '@hono/zod-openapi';
import { amendConditionalOrder } from '../lib/tpsl-amend';
import {
  tpslConflictResponse,
  type tpslErrorBody,
  tpslErrorBodyOf,
  tpslErrorResponse,
  tpslLockUnavailableResponse,
} from '../lib/tpsl-route-error';
import { ensureUser } from '../lib/users';
import { validationErrorResponse } from '../lib/validation-error';

/**
 * Amend a platform-side conditional order (trigger price / execution /
 * ratio, CAS on `expectedRevision`): the handler behind
 * `PATCH /positions/trigger-orders/{conditionalOrderId}` (#1489).
 *
 * Moved for the same reason cancel moved to `/positions/trigger-orders`
 * earlier: `amendConditionalOrder` locates the row by `(user, id)` and never
 * looked at the market type, and perp platform legs had been amended through
 * an `/options` path that only reading the code could explain. The legacy
 * `PATCH /options/conditional-orders/{id}` was kept one release for
 * PWA-cached bundles and removed with #1492 stage 7 (several releases later,
 * no bundle in the field still calls it).
 */

const upstreamError = z.object({ error: z.string() });

export const triggerOrderAmendRequestBody = {
  content: { 'application/json': { schema: conditionalAmendRequest } },
};

/**
 * Rate-limit tier, **per user** (#1550; the bucket name outlived the legacy
 * `/options/conditional-orders/{id}` route that shared it).
 *
 * Until #1550 the bucket was keyed by the actual path, i.e. 30 / min **per
 * leg**. Per user, the quota has to carry the editor's own bursts: the
 * per-leg amend dialog submits one PATCH per changed leg, in sequence (a
 * staged set is up to ~8 legs), so 60 leaves room for several dialogs a
 * minute while still capping what one user can send at the exchange (a
 * native leg's amend reaches it).
 */
export const TRIGGER_ORDER_AMEND_RATE = {
  windowMs: 60_000,
  max: 60,
  methods: ['PATCH'],
  bucket: 'trigger-order-amend',
};

/**
 * Field names for the validation message of this body: the labels the
 * option routes' FIELD_LABEL (routes/options.ts) gives the same fields, so
 * an option leg's rejection reads the same as the option forms'
 */
export const TRIGGER_ORDER_AMEND_FIELD_LABEL: Record<string, string> = {
  triggerPrice: '触发价',
  execution: '触发后执行方式',
};

export const triggerOrderAmendResponses = {
  400: validationErrorResponse,
  200: {
    description: '修改成功（幂等靠 expectedRevision CAS，不需要幂等键）',
    content: {
      'application/json': {
        schema: z.object({ ok: z.literal(true), revision: z.number().int() }),
      },
    },
  },
  404: {
    description: '条件单不存在或不属于当前用户',
    content: { 'application/json': { schema: upstreamError } },
  },
  409: tpslConflictResponse,
  422: tpslErrorResponse,
  500: {
    description: '服务端内部错误（如账户凭证解密失败），定位信息见服务端日志',
    content: { 'application/json': { schema: upstreamError } },
  },
  502: {
    description: '上游交易所不可用',
    content: { 'application/json': { schema: upstreamError } },
  },
  503: tpslLockUnavailableResponse,
} as const;

export type TriggerOrderAmendOutcome =
  | { ok: true; body: { ok: true; revision: number } }
  | {
      ok: false;
      status: 404 | 409 | 422 | 500 | 502 | 503;
      body: z.infer<typeof tpslErrorBody>;
    };

export async function amendTriggerOrder(
  privyDid: string,
  id: string,
  patch: ConditionalAmendRequest,
): Promise<TriggerOrderAmendOutcome> {
  const user = await ensureUser(privyDid);
  const r = await amendConditionalOrder(user.id, id, patch);
  if (!r.ok) return { ok: false, status: r.status, body: tpslErrorBodyOf(r) };
  return { ok: true, body: { ok: true, revision: r.revision } };
}
