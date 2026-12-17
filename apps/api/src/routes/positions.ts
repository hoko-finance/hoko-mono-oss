import {
  activityFillsQuery,
  activityFillsResult,
  activityListQuery,
  activityOrderHistoryQuery,
  activityOrderHistoryResult,
  activityOrdersResult,
  activityTriggerOrdersQuery,
  activityTriggerOrdersResult,
  positionHistoryQuery,
  positionHistoryResult,
  positionsSummaryResult,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  listActivityFills,
  listActivityOpenOrders,
  listActivityOrderHistory,
  listActivityTriggerOrders,
} from '../lib/activity';
import { cancelConditionalOrder } from '../lib/conditional-orders';
import { listPositionHistory } from '../lib/position-history';
import { getPositionsSummary, latestEquityUsd } from '../lib/position-summary';
import { reconcileBackstopAfterLegCancel } from '../lib/protection-set-write';
import { ensureUser } from '../lib/users';
import { validationDefaultHook } from '../lib/validation-error';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import {
  amendTriggerOrder,
  TRIGGER_ORDER_AMEND_FIELD_LABEL,
  TRIGGER_ORDER_AMEND_RATE,
  triggerOrderAmendRequestBody,
  triggerOrderAmendResponses,
} from './trigger-order-amend';

/**
 * Position management (`/positions`): a unified cross-exchange,
 * cross-market-type position view + activity log + risk health + review.
 *
 * ## Six endpoints
 * - `GET /summary`        positions (not paginated)
 * - `GET /orders`         in-flight orders
 * - `GET /orders/history` order history
 * - `GET /fills`          fill history (with attribution toggle)
 * - `GET /trigger-orders` conditional orders (two sources, not paginated);
 *   `POST /trigger-orders/{id}/cancel` and `PATCH /trigger-orders/{conditionalOrderId}`
 *   cancel / amend one platform-side leg
 * - `GET /history`        closed-position review (one row per closed position,
 *                          from the lot ledger)
 *
 * The middle four are the **only** order/fill read paths:
 * `/perps/open-orders`, `/perps/orders/history`, `/perps/fills/history`,
 * `GET /perps/plan-orders`, `/options/open-orders` and
 * `GET /options/conditional-orders` were removed in this consolidation —
 * they hit the same tables with the same cursor semantics, just written once
 * on each of two product lines. The cost isn't duplicate lines, it's **the
 * two sides drifting apart separately**: until now the options half had no
 * order history or fill history endpoints at all — not missing data, just
 * nobody writing that query again. Both trading panels now read here,
 * filtered by `marketType`.
 *
 * ## Why a separate route file rather than under /perps or
 * /exchange-accounts
 * These endpoints are **cross-market-type** (perps ∪ options); mounting them
 * under either single-type route would make "which market types does it
 * cover" a question answered only by reading the code.
 */

const upstreamError = z.object({ error: z.string() });

/**
 * Rate-limit tier for read endpoints: same as `/perps` panel lists (local
 * reads don't hit the exchange; the limit only guards against script abuse).
 */
const panelReadRateLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  methods: ['GET'],
});

const summaryRoute = createRoute({
  method: 'get',
  path: '/summary',
  middleware: [requireAuth, panelReadRateLimit] as const,
  responses: {
    200: {
      description:
        '跨品类持仓 + 逐行派生风险 + 组合汇总（读本地快照，与两条同步管线、' +
        'engine 爆仓预警同源）。**不分页**：仓位天然有界，且快照每轮整体重建、' +
        '没有稳定的游标排序键。error 有值时 positions 恒为空',
      content: { 'application/json': { schema: positionsSummaryResult } },
    },
    500: {
      description: '服务端内部错误',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const historyRoute = createRoute({
  method: 'get',
  path: '/history',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: positionHistoryQuery },
  responses: {
    200: {
      description:
        '复盘：一行 = 一个已平完的仓位（由 lot 台账推算，平仓委托在 closes 里），' +
        '按 (最后平仓时间, 仓位键) 游标分页。已实现盈亏 = 平仓收益 + 手续费 + 资金费；' +
        '资金费取交易所历史仓位记录，配不上时在覆盖区间内对流水求和，都不行则 ' +
        'fundingSource=unknown、fundingIncluded=false（盈亏不含资金费）。' +
        '统计只算实盘已平仓位：胜率 / 均盈均亏只用可完整归因的仓位，' +
        '累计已实现盈亏另含不可归因仓位里已归因的平仓与已知资金费',
      content: { 'application/json': { schema: positionHistoryResult } },
    },
    500: {
      description: '服务端内部错误',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * The four endpoints of the "委托" (Orders) and "历史" (History) tabs.
 *
 * They're **not parallel** to the same-named endpoints under `/perps/*` and
 * `/options/*`: both of those now delegate to one data layer
 * (`lib/activity.ts`), and this is just the view without the market-type
 * predicate. In other words, cross-market-type isn't "another page"; it
 * demotes market-type filtering from a code path to a parameter.
 *
 * Option order history and fill history came **for free** with this
 * consolidation: `orders` / `fills` were always single tables partitioned by
 * market_type; the options half just never had that query written.
 */
const openOrdersRoute = createRoute({
  method: 'get',
  path: '/orders',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: activityListQuery },
  responses: {
    200: {
      description:
        '在途委托（永续 ∪ 期权，读本地 orders 表，游标分页）。' +
        '**只含活跃账户的行**——解绑账户的在途行撤改不了，展示只会误导。' +
        'error 有值时 orders 恒为空',
      content: { 'application/json': { schema: activityOrdersResult } },
    },
    500: {
      description: '服务端内部错误',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const orderHistoryRoute = createRoute({
  method: 'get',
  path: '/orders/history',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: activityOrderHistoryQuery },
  responses: {
    200: {
      description:
        '历史委托（终态行，永续 ∪ 期权，游标分页）。本地是唯一的长期来源——' +
        '交易所的订单查询只保留 7 天。**跨全部账户**：解绑之后历史仍该看得到。' +
        'includeConditionals=true 时同一页里并回失效的条件单（计划委托被拒/' +
        '合约到期未触发/已撤销），在 conditionals 数组里，与 orders 同一把排序键',
      content: { 'application/json': { schema: activityOrderHistoryResult } },
    },
    500: {
      description: '服务端内部错误',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const fillHistoryRoute = createRoute({
  method: 'get',
  path: '/fills',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: activityFillsQuery },
  responses: {
    200: {
      description:
        '历史成交（永续 ∪ 期权，游标分页）。默认 attribution=hoko，' +
        '**只含经本平台下的单的成交**；attribution=all 会并上用户在交易所 App 等' +
        '他端下的单的成交（fills.source=external）。两种口径都对，但它决定了' +
        '页面上所有统计的分母，故必须由调用方显式选择',
      content: { 'application/json': { schema: activityFillsResult } },
    },
    500: {
      description: '服务端内部错误',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Cancel a platform-side conditional order.
 *
 * Moved here from `/options/conditional-orders/{id}/cancel`:
 * `cancelConditionalOrder` was always market-type agnostic (located by
 * `(user, id)`), and `conditional_orders.market_type` allows perp — `/options`
 * was just where it was first born. Once perps also have platform-side legs,
 * "cancelling a perp leg calls an options endpoint" would be something only
 * reading the code could explain.
 *
 * Only changes the DB row, doesn't hit the exchange (engine's CAS misses on
 * revision+1 and rereads).
 *
 * Rate: 120 / min **per user** (#1550; before, the bucket was keyed by the
 * leg id, i.e. 30 per leg). The panel cancels a row's group one leg per
 * request, in sequence (activity-actions `platformGroup`), so clearing the
 * protection of several positions in a row is a legitimate burst of dozens;
 * a cancel touches only the DB, so the quota is an abuse guard, not an
 * exchange budget.
 */
const triggerCancelRoute = createRoute({
  method: 'post',
  path: '/trigger-orders/{id}/cancel',
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 120, methods: ['POST'] }),
  ] as const,
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description:
        '撤销成功。canceledSiblings：连坐撤掉的同组孤儿腿笔数（审计 T4：撤掉' +
        '入场触发单时，同一次请求建的定时平仓已经没有单可平，一并撤销）',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.literal(true),
            canceledSiblings: z.number().int().positive().optional(),
          }),
        },
      },
    },
    409: {
      description:
        'position_protection_active：期权仓位级止盈止损腿（#1492），持仓还在时' +
        '只能经仓位保护集（PUT /options/positions/protection 的 remove）撤销',
      content: { 'application/json': { schema: upstreamError } },
    },
    422: {
      description: '不可撤销（已触发在途 / 已终态 / 不存在）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Amend a platform-side conditional order (#1489): the PATCH that belongs
 * next to the cancel above, moved here from
 * `/options/conditional-orders/{conditionalOrderId}` for the same reason
 * (market-type agnostic, located by `(user, id)`; perp platform legs were
 * amended through an options path). Body, responses and handler live in
 * routes/trigger-order-amend.ts.
 *
 * The param is `{conditionalOrderId}`, not the cancel's bare `{id}`: TP/SL
 * path params carry semantic names — three kinds of id (exchange orderId /
 * hoko.orders.id / conditional_orders.id) flow through these endpoints, and
 * a bare one is the easiest to wire wrong.
 */
const triggerAmendRoute = createRoute({
  method: 'patch',
  path: '/trigger-orders/{conditionalOrderId}',
  middleware: [requireAuth, rateLimit(TRIGGER_ORDER_AMEND_RATE)] as const,
  request: {
    params: z.object({ conditionalOrderId: z.uuid() }),
    body: triggerOrderAmendRequestBody,
  },
  responses: triggerOrderAmendResponses,
});

const triggerOrdersRoute = createRoute({
  method: 'get',
  path: '/trigger-orders',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: activityTriggerOrdersQuery },
  responses: {
    200: {
      description:
        '条件单，**两个数组**：exchangeSide = 交易所侧判触发的计划委托' +
        '（perp_plan_orders，目前只有永续有）；platformSide = 本平台 engine 判触发' +
        '后代发的策略腿（conditional_orders）。两者撤单路径与失败模式都不同，' +
        '故合并只到视图为止。**不分页**（在管条件单天然有界，且两侧排序键不同、' +
        '跨源游标无法定义）；到界回 truncated',
      content: { 'application/json': { schema: activityTriggerOrdersResult } },
    },
    500: {
      description: '服务端内部错误',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

export const positionsRoutes = new OpenAPIHono<AuthEnv>({
  // Attached with the PATCH (#1489): the frontend reads `error` as a code on
  // that mutation, and the framework's raw ZodError body would print as
  // "[object Object]" (#317, lib/validation-error.ts). The GET queries here
  // answer a validation failure with the same `validation_failed` body
  defaultHook: validationDefaultHook(TRIGGER_ORDER_AMEND_FIELD_LABEL),
})
  .openapi(summaryRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const equityUsd = await latestEquityUsd(user.id);
    const result = await getPositionsSummary(user.id, {
      ...(equityUsd !== undefined ? { equityUsd } : {}),
    });
    return c.json(result, 200);
  })
  .openapi(historyRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const q = c.req.valid('query');
    const result = await listPositionHistory(user.id, {
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      ...(q.marketType !== undefined ? { marketType: q.marketType } : {}),
      ...(q.symbol !== undefined ? { symbol: q.symbol } : {}),
      ...(q.fromTs !== undefined ? { fromTs: q.fromTs } : {}),
      ...(q.toTs !== undefined ? { toTs: q.toTs } : {}),
    });
    return c.json(result, 200);
  })
  .openapi(openOrdersRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const q = c.req.valid('query');
    return c.json(await listActivityOpenOrders(user.id, q), 200);
  })
  .openapi(orderHistoryRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const q = c.req.valid('query');
    return c.json(await listActivityOrderHistory(user.id, q), 200);
  })
  .openapi(fillHistoryRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const q = c.req.valid('query');
    return c.json(await listActivityFills(user.id, q), 200);
  })
  .openapi(triggerCancelRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { id } = c.req.valid('param');
    // The user's per-leg cancel: a position-level option leg is the
    // protection set's to cancel while its position lives (#1492 phase 6)
    const r = await cancelConditionalOrder(user.id, id, {
      refusePositionSet: true,
    });
    if (!r.ok) return c.json({ error: r.error }, r.status);
    // The group's breakeven backstop follows its legs (#1539 re-review C):
    // the same reconcile a removal-only protection-set submit runs
    await reconcileBackstopAfterLegCancel({ userId: user.id, legId: id });
    return c.json(
      r.canceledSiblings
        ? { ok: true as const, canceledSiblings: r.canceledSiblings }
        : { ok: true as const },
      200,
    );
  })
  .openapi(triggerAmendRoute, async (c) => {
    const { conditionalOrderId } = c.req.valid('param');
    const r = await amendTriggerOrder(
      c.get('privyDid'),
      conditionalOrderId,
      c.req.valid('json'),
    );
    return r.ok ? c.json(r.body, 200) : c.json(r.body, r.status);
  })
  .openapi(triggerOrdersRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const q = c.req.valid('query');
    return c.json(await listActivityTriggerOrders(user.id, q), 200);
  });
