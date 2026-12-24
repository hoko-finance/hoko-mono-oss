import {
  applyAlertPatch,
  pauseAlert,
  rearmAlert,
  resumeAlert,
} from '@hoko/price-alerts';
import {
  priceAlert,
  priceAlertClearEndedRequest,
  priceAlertCreateRequest,
  priceAlertDrawingAnchorsRequest,
  priceAlertDrawingRemoveRequest,
  priceAlertImportRequest,
  priceAlertImportResult,
  priceAlertListResult,
  priceAlertPatch,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  clearEndedPriceAlerts,
  clearPriceAlertFirings,
  createPriceAlert,
  deletePriceAlert,
  importPriceAlerts,
  listPriceAlerts,
  moveDrawingAlerts,
  removeDrawingAlerts,
  updatePriceAlert,
  type WriteResult,
} from '../lib/price-alerts';
import { ensureUser } from '../lib/users';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

/**
 * Chart price alerts (`/price-alerts`, #2025): the user's alerts on the
 * server, evaluated by engine so they fire with no page open (phase 1,
 * epic #2019, kept them in the browser). Plain DB writes; nothing here
 * reaches an exchange. Every write bumps a Redis version engine polls, so a
 * change is watched within seconds (see PRICE_ALERTS_VERSION_KEY).
 *
 * The record's state changes are `@hoko/price-alerts` (`ops.ts`), shared
 * with engine — this file only picks which one and applies it under a row
 * lock (lib/price-alerts.ts).
 */

/**
 * 120 writes / min / user: a drawing dragged around writes on every edit it
 * ends, and the panel's bulk actions are one request per alert; this only
 * stops scripts
 */
const alertWriteRateLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  methods: ['POST', 'PATCH', 'DELETE'],
});

const alertResult = z.object({ alert: priceAlert });
const writeError = z.object({
  error: z.enum([
    'not_found',
    'limit_reached',
    'id_taken',
    'not_applicable',
    'invalid_alert',
  ]),
});
const errorResponses = {
  400: validationErrorResponse,
  404: {
    description: '提醒不存在或不属于当前用户（两者不区分）',
    content: { 'application/json': { schema: writeError } },
  },
  409: {
    description:
      'limit_reached：已达每用户上限；id_taken：id 属于别的账户；' +
      'not_applicable：当前状态下这个操作不适用（暂停一条不在生效中的、' +
      '重新启用一条已过结束时间的）',
    content: { 'application/json': { schema: writeError } },
  },
  422: {
    description:
      'invalid_alert：改完的整条记录不合法（比如通道条件配了单一价位）',
    content: { 'application/json': { schema: writeError } },
  },
};

const idParam = z.object({ id: z.uuid() });

const list = createRoute({
  method: 'get',
  path: '/',
  middleware: [requireAuth] as const,
  responses: {
    200: {
      description:
        '当前用户的全部价格提醒（按创建时间）与最近的触发记录（新的在前）',
      content: { 'application/json': { schema: priceAlertListResult } },
    },
  },
});

const create = createRoute({
  method: 'post',
  path: '/',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: priceAlertCreateRequest } },
    },
  },
  responses: {
    200: {
      description:
        '新建一条生效中的提醒（id 由前端生成；同一 id 重发返回已有的那条，不重复建）',
      content: { 'application/json': { schema: alertResult } },
    },
    ...errorResponses,
  },
});

const patch = createRoute({
  method: 'patch',
  path: '/{id}',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: {
    params: idParam,
    body: { content: { 'application/json': { schema: priceAlertPatch } } },
  },
  responses: {
    200: {
      description:
        '修改设置。改了价位或条件即重新起算（armedAt，同 #2051）；null 清空可选项',
      content: { 'application/json': { schema: alertResult } },
    },
    ...errorResponses,
  },
});

// Written out three times rather than built by a helper: a generic helper
// widens the response map and the typed handler loses its error statuses
const pause = createRoute({
  method: 'post',
  path: '/{id}/pause',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: { params: idParam },
  responses: {
    200: {
      description: '暂停一条生效中的提醒',
      content: { 'application/json': { schema: alertResult } },
    },
    ...errorResponses,
  },
});
const resume = createRoute({
  method: 'post',
  path: '/{id}/resume',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: { params: idParam },
  responses: {
    200: {
      description: '恢复一条暂停的提醒',
      content: { 'application/json': { schema: alertResult } },
    },
    ...errorResponses,
  },
});
const rearm = createRoute({
  method: 'post',
  path: '/{id}/rearm',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: { params: idParam },
  responses: {
    200: {
      description: '已触发 / 已过期的提醒重新启用（次数从头计）',
      content: { 'application/json': { schema: alertResult } },
    },
    ...errorResponses,
  },
});

const remove = createRoute({
  method: 'delete',
  path: '/{id}',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: { params: idParam },
  responses: {
    200: {
      description: '删除（幂等：本来没有也回 ok）',
      content: {
        'application/json': { schema: z.object({ ok: z.literal(true) }) },
      },
    },
    400: validationErrorResponse,
  },
});

const importAlerts = createRoute({
  method: 'post',
  path: '/import',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: priceAlertImportRequest } },
    },
  },
  responses: {
    200: {
      description:
        '按原样写入（id、状态、历史都保留）：浏览器里第一期的提醒一次性导入，' +
        '以及撤销删线时放回随线删掉的提醒。按 id 幂等，已有的不动',
      content: { 'application/json': { schema: priceAlertImportResult } },
    },
    400: validationErrorResponse,
  },
});

const drawingAnchors = createRoute({
  method: 'post',
  path: '/drawing/anchors',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: priceAlertDrawingAnchorsRequest },
      },
    },
  },
  responses: {
    200: {
      description: '画线移动 / 编辑后，线上的提醒跟着走；返回改到的那些',
      content: {
        'application/json': {
          schema: z.object({ alerts: z.array(priceAlert) }),
        },
      },
    },
    400: validationErrorResponse,
  },
});

const drawingRemove = createRoute({
  method: 'post',
  path: '/drawing/remove',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: priceAlertDrawingRemoveRequest },
      },
    },
  },
  responses: {
    200: {
      description:
        '画线删除后，线上的提醒一起删；返回删掉的记录（撤销时原样放回）',
      content: {
        'application/json': {
          schema: z.object({ removed: z.array(priceAlert) }),
        },
      },
    },
    400: validationErrorResponse,
  },
});

const clearEnded = createRoute({
  method: 'post',
  path: '/ended/clear',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: priceAlertClearEndedRequest } },
    },
  },
  responses: {
    200: {
      description:
        '一次删除多条已结束（已触发 / 已过期）的提醒；ids 里仍在生效或暂停的' +
        '不删。返回实际删掉的 id',
      content: {
        'application/json': {
          schema: z.object({ removed: z.array(z.uuid()) }),
        },
      },
    },
    400: validationErrorResponse,
  },
});

const clearFirings = createRoute({
  method: 'post',
  path: '/firings/clear',
  middleware: [requireAuth, alertWriteRateLimit] as const,
  responses: {
    200: {
      description: '清空当前用户的触发记录（面板「清空」）',
      content: {
        'application/json': { schema: z.object({ ok: z.literal(true) }) },
      },
    },
  },
});

/** A write's outcome as a response (the error codes are the frontend's) */
function respond(r: WriteResult):
  | { body: { alert: z.infer<typeof priceAlert> }; status: 200 }
  | {
      body: z.infer<typeof writeError>;
      status: 404 | 409 | 422;
    } {
  return r.ok
    ? { body: { alert: r.alert }, status: 200 }
    : { body: { error: r.error }, status: r.status };
}

export const priceAlertsRoutes = new OpenAPIHono<AuthEnv>({
  // `error` is read as a code by the frontend; the framework's raw ZodError
  // body would print as "[object Object]" (#317)
  defaultHook: validationDefaultHook(),
})
  .openapi(list, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await listPriceAlerts(user.id), 200);
  })
  .openapi(create, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const r = respond(await createPriceAlert(user.id, c.req.valid('json')));
    return r.status === 200 ? c.json(r.body, 200) : c.json(r.body, r.status);
  })
  .openapi(patch, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const body = c.req.valid('json');
    const now = Date.now();
    const r = respond(
      await updatePriceAlert(user.id, c.req.valid('param').id, (a) =>
        applyAlertPatch(a, body, now),
      ),
    );
    return r.status === 200 ? c.json(r.body, 200) : c.json(r.body, r.status);
  })
  .openapi(pause, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const r = respond(
      await updatePriceAlert(user.id, c.req.valid('param').id, pauseAlert),
    );
    return r.status === 200 ? c.json(r.body, 200) : c.json(r.body, r.status);
  })
  .openapi(resume, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const r = respond(
      await updatePriceAlert(user.id, c.req.valid('param').id, resumeAlert),
    );
    return r.status === 200 ? c.json(r.body, 200) : c.json(r.body, r.status);
  })
  .openapi(rearm, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const now = Date.now();
    const r = respond(
      await updatePriceAlert(user.id, c.req.valid('param').id, (a) =>
        rearmAlert(a, now),
      ),
    );
    return r.status === 200 ? c.json(r.body, 200) : c.json(r.body, r.status);
  })
  .openapi(remove, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    await deletePriceAlert(user.id, c.req.valid('param').id);
    return c.json({ ok: true as const }, 200);
  })
  .openapi(importAlerts, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(
      await importPriceAlerts(user.id, c.req.valid('json').alerts),
      200,
    );
  })
  .openapi(drawingAnchors, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const alerts = await moveDrawingAlerts(user.id, c.req.valid('json'));
    return c.json({ alerts }, 200);
  })
  .openapi(drawingRemove, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const removed = await removeDrawingAlerts(user.id, c.req.valid('json'));
    return c.json({ removed }, 200);
  })
  .openapi(clearEnded, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const removed = await clearEndedPriceAlerts(
      user.id,
      c.req.valid('json').ids,
    );
    return c.json({ removed }, 200);
  })
  .openapi(clearFirings, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    await clearPriceAlertFirings(user.id);
    return c.json({ ok: true as const }, 200);
  });
