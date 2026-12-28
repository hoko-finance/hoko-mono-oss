import { NormalizedError } from '@hoko/exchange-adapters';
import {
  etfSessionSpecOfBase,
  hasDistinctRth,
  sessionSpecOfBase,
} from '@hoko/market-hours';
import type { ExchangeId } from '@hoko/schemas';
import {
  adjustPerpMarginRequest,
  amendPerpOrderRequest,
  amendPerpOrderTpslRequest,
  amendPerpPlanOrderRequest,
  amendPerpPlanOrderTpslRequest,
  amendPerpPositionTpslRequest,
  cancelAllPerpPositionTpslRequest,
  cancelPerpOrderRequest,
  cancelPerpPlanOrderRequest,
  cancelPerpPositionTpslRequest,
  candle,
  candleInterval,
  candlePriceType,
  chasePerpOrderRequest,
  chasePerpOrderResult,
  closePerpPositionRequest,
  conflictOrderRef,
  exchangeId,
  fundingRate,
  instrumentMeta,
  orderBook,
  perpAccountSummary,
  perpContract,
  perpFeeRateInfo,
  perpFeeRateQuery,
  perpFillsResult,
  perpInflightProtectionSetConflict,
  perpInflightProtectionSetReceipt,
  perpInflightProtectionSetRequest,
  perpLeverageInfo,
  perpLeverageQuery,
  perpMaxOpenInfo,
  perpMaxOpenRequest,
  perpOrderRequest,
  perpOrderResult,
  perpPlanOrderRequest,
  perpPlanOrderResult,
  perpPositionsResult,
  perpPositionTpslCancelAllResult,
  perpProtectionSetConflict,
  perpProtectionSetReceipt,
  perpProtectionSetRequest,
  perpReplayLotsQuery,
  perpReplayLotsResult,
  perpReverseResult,
  perpSymbol,
  perpSyncResult,
  perpTpslAmendmentsAtOrderQuery,
  perpTpslAmendmentsLatestQuery,
  perpTpslAmendmentsQuery,
  perpTpslAmendmentsResult,
  perpTpslLeg,
  perpTrailOrderRequest,
  perpTrailOrderResult,
  reversePerpPositionRequest,
  rthDailyCandles,
  setPerpLeverageRequest,
  supportsCandlePriceType,
  switchPerpAccountModeRequest,
  ticker,
  tradeAccountId,
  tradeNoteAckField,
  WATCHLIST_MAX,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  amendErrorBody,
  amendUpstreamErrorResponse,
} from '../lib/amend-route-error';
import {
  cached,
  candlesCacheKey,
  candlesCacheTtlMs,
  fetchPerpCandles,
  getPublicClient,
  marketEnvTag,
} from '../lib/market';
import {
  listLocalPerpPositions,
  listPerpChartFills,
  syncAllPerpActivity,
} from '../lib/perp-activity';
import {
  PERP_CONTRACT_MAX_MATCHES,
  PERP_CONTRACT_TOP_N,
  pickPerpContracts,
  rankPerpContracts,
  searchPerpContracts,
} from '../lib/perp-contracts';
import { setPerpInflightProtection } from '../lib/perp-inflight-protection-set';
import {
  adjustPerpMargin,
  amendPerpOrder,
  cancelPerpOrder,
  chasePerpOrder,
  closePerpPosition,
  getPerpAccountSummary,
  getPerpFeeRate,
  getPerpLeverage,
  getPerpMaxOpen,
  placePerpOrder,
  reversePerpPosition,
  setPerpLeverage,
  stopChasePerpOrder,
  switchPerpAccountMode,
} from '../lib/perp-order';
import { amendPerpOrderTpsl } from '../lib/perp-order-tpsl';
import {
  amendPerpPlanOrder,
  amendPerpPlanOrderTpsl,
  cancelPerpPlanOrder,
  cancelPlanLegsAfterPositionClosed,
  placePerpPlanOrder,
} from '../lib/perp-plan';
import {
  amendPerpPositionTpsl,
  cancelAllPerpPositionTpsl,
  cancelPerpPositionTpsl,
} from '../lib/perp-position-tpsl';
import { setPerpPositionProtection } from '../lib/perp-protection-set';
import { listPerpReplayLots } from '../lib/perp-replay-lots';
import {
  latestPerpTpslAmendments,
  listPerpTpslAmendments,
  perpTpslAmendmentsAtOrder,
} from '../lib/perp-tpsl-amendments-query';
import { placePerpTrailOrder } from '../lib/perp-trail-order';
import { rthDailyBars } from '../lib/rth-daily-service';
import { saveNoteForPlacement } from '../lib/trade-notes';
import { ensureUser } from '../lib/users';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { publicRateLimit, rateLimit } from '../middleware/rate-limit';

const upstreamError = z.object({ error: z.string() });

/**
 * Order/close error body: ackUnknown means "accepted but result unknown";
 * must not simply re-place
 */
const orderError = z.object({
  error: z.string(),
  ackUnknown: z.boolean().optional(),
});

/**
 * Self-trade clearing fields for market close (cross-cutting audit A3): the
 * same-contract opposite in-flight orders cancelled before placing.
 * Both success and failure acks carry them — the resting orders really were
 * cancelled (not restored), and when the close fails the user especially
 * needs to know their resting orders are gone (same basis as option path
 * audit L15).
 */
const closeConflictFields = {
  canceledConflicts: z.number().int().nonnegative().optional(),
  canceledConflictOrders: z.array(conflictOrderRef).optional(),
};

/**
 * Close success ack: standard ack + clearing result
 * (conflictCancelIncomplete = clearing incomplete)
 */
const perpCloseReceipt = perpOrderResult.extend({
  ...closeConflictFields,
  conflictCancelIncomplete: z.literal(true).optional(),
});

/**
 * Close failure error body: conflicting resting orders may already have been
 * really cancelled before the failure; they must be reported truthfully
 */
const closeOrderError = orderError.extend(closeConflictFields);

/**
 * Server-side internal error (typically: the account credential ciphertext
 * can't be decrypted with the current master key). Externally only a generic
 * internal_error is returned; locating info such as account/exchange goes to
 * server logs only.
 */
const internalErrorResponse = {
  description: '服务端内部错误（如账户凭证解密失败），定位信息见服务端日志',
  content: { 'application/json': { schema: upstreamError } },
};

/**
 * As above, for order/close endpoints (the error body may carry context
 * fields such as ackUnknown)
 */
const internalOrderErrorResponse = {
  description: '服务端内部错误（如账户凭证解密失败），定位信息见服务端日志',
  content: { 'application/json': { schema: orderError } },
};

/**
 * 409: the `Fail` status union shared with the option path includes 409. The
 * three perp write paths (place / close / plan order) can produce
 * `idempotency_conflict` — the same Idempotency-Key with different request
 * content; that isn't a duplicate order, and silently returning the old
 * order's ack would make the user think the new params took effect. Other
 * endpoints never produce 409; declared only to satisfy the type union.
 */
const conflictErrorResponse = {
  description:
    '请求与既有状态冲突（本端点当前不产生，随共用的 Fail 状态联合声明）',
  content: { 'application/json': { schema: upstreamError } },
};

/**
 * As above, for endpoints whose error body may carry context fields such as
 * ackUnknown
 */
const conflictOrderErrorResponse = {
  description:
    '请求与既有状态冲突：idempotency_conflict（同 Idempotency-Key 换了请求内容，不是重复下单）',
  content: { 'application/json': { schema: orderError } },
};

/**
 * Public market-data routes are rate limited per IP (audit M-2); quota on the
 * same basis as the options market-data routes
 */
const marketDataRateLimit = publicRateLimit({ windowMs: 60_000, max: 240 });

/**
 * The contract list (/contracts) gets its own tier: it takes a search term,
 * and per-keystroke typing (already debounced on the frontend) is denser than
 * other market-data endpoints. Responses are kept small by the row cap; what
 * this tightens is "crawling the whole exchange's list by varying the search
 * term".
 */
const contractListRateLimit = publicRateLimit({ windowMs: 60_000, max: 120 });

/**
 * Strong side-effect endpoints (place/cancel/amend/close/set leverage):
 * guards against double clicks and script abuse
 */
const tradeRateLimit = rateLimit({
  windowMs: 60_000,
  max: 20,
  methods: ['POST'],
});

/**
 * The protection set editor is a PUT, and a limiter only counts the methods
 * it names (`middleware/rate-limit.ts` lets every other method through
 * untouched): `tradeRateLimit` on it was no limit at all, on one of the
 * heaviest exchange-writing endpoints (#1525). Same tier as the option
 * protection set's PUT; the bucket key carries method and path, so it
 * shares no quota with that route or with the POST tier here.
 */
const protectionSetRateLimit = rateLimit({
  windowMs: 60_000,
  max: 20,
  methods: ['PUT'],
});

/**
 * Account read endpoints: hit the exchange but read-only; limit looser than
 * placing orders, tighter than local reads
 */
const accountReadRateLimit = rateLimit({
  windowMs: 60_000,
  max: 90,
  methods: ['GET'],
});

/**
 * Chart fills (`/fills`): read from our own table, so none of the reasons
 * for the tier above apply. Every chart asks for its own contract, and the
 * 「行情」 page has many (18 over three windows seen in production): under the
 * 90 / min above, one user was refused 21 times a minute around the clock,
 * and charts lost their fill markers (#2595, since #2532). 300 fits 50
 * charts at the 10s poll of web builds still open from before that fix.
 */
const chartFillsRateLimit = rateLimit({
  windowMs: 60_000,
  max: 300,
  methods: ['GET'],
});

/**
 * Symbol cap and dedupe for the multi-contract query (/instruments) (audit
 * L-5 closure).
 * Previously there was neither a cap nor dedupe: an overlong string or the
 * same symbol repeated N times was echoed item by item, amplifying the
 * response — on an anonymously reachable market-data endpoint that's a cheap
 * amplification channel.
 * Same basis as MAX_SYMBOLS in routes/markets.ts.
 */
const MAX_SYMBOLS = 20;

/**
 * Market environment: 'true' = read the public data of that exchange's demo
 * environment (passed by the frontend from the trading account's bound
 * environment; omitted = live). OKX Demo's perp quotes are fed from live,
 * **but the order book is demo's own** (see the adapters' core/market-env) —
 * pricing a demo order off the live book hits counter prices that don't
 * exist. Query strings are strings only, hence a literal enum rather than
 * z.coerce.boolean.
 */
const simulatedQuery = z.enum(['true', 'false']).optional();

const marketRoute = createRoute({
  method: 'get',
  path: '/market',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      symbol: perpSymbol,
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description: '单合约行情快照：ticker + 盘口（买/卖各 12 档）+ 资金费率',
      content: {
        'application/json': {
          schema: z.object({ ticker, orderBook, fundingRate }),
        },
      },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const contractsRoute = createRoute({
  method: 'get',
  path: '/contracts',
  middleware: [contractListRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      /**
       * Search term (coin or contract name, case-insensitive). Omitted means
       * "top N by turnover" — the dropdown's default view and search share
       * one endpoint, so the frontend needn't make two requests.
       */
      q: z.string().max(24).optional(),
      /**
       * Names specific contracts (comma-separated unified symbols), for the
       * watchlist tab. When given, **q is ignored**: that tab wants "these,
       * in the order I gave", a different thing from searching.
       *
       * The cap matches the watchlist cap (WATCHLIST_MAX); the length cap is
       * computed as "24-char symbol + comma", blocking the route of turning
       * cache lookups into CPU cost with an overlong string.
       */
      symbols: z
        .string()
        .max(WATCHLIST_MAX * 25)
        .optional(),
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description:
        '合约选择下拉的数据源：按 24h 成交额降序。' +
        `无 q 时给前 ${PERP_CONTRACT_TOP_N} 条，有 q 时在该所全部合约里搜、最多 ${PERP_CONTRACT_MAX_MATCHES} 条。` +
        '已过滤下架/暂停与币本位（反向）合约',
      content: { 'application/json': { schema: z.array(perpContract) } },
    },
    502: {
      description: '上游交易所不可用（含该所未接入全市场行情）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Candles: the chart data source. Interval and count are set by the frontend
 * (only it knows how long a stretch the chart needs); capped at 300 — more
 * can't be drawn anyway and slows first paint, and the param is an
 * anonymously reachable amplification surface.
 */
const candlesRoute = createRoute({
  method: 'get',
  path: '/candles',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      symbol: perpSymbol,
      interval: candleInterval,
      limit: z.coerce.number().int().min(1).max(300).optional(),
      /**
       * Backward pagination cursor (ms): only candles whose open time is
       * **strictly earlier** are returned. Pass the earliest ts in hand; no
       * duplicates. Used by TradingView getBars when dragging left into
       * history. With a cursor, fewer than limit may come back (Bitget at
       * most 100 per page, only 90 for daily); only an empty array means the
       * end.
       */
      before: z.coerce.number().int().positive().optional(),
      /**
       * Price basis (#1054): defaults to `last` trade price; `mark` mark
       * price and `index` index price exist only for exchanges in
       * REFERENCE_CANDLE_EXCHANGES, others return 400. These two have no
       * volume; volume is always '0'.
       */
      priceType: candlePriceType.optional(),
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description:
        'K 线（按时间升序；不带 before 时最后一根为未收口的当前 K 线；到头返回空数组）',
      content: { 'application/json': { schema: z.array(candle) } },
    },
    400: {
      description: '该所没有这种价格的 K 线（priceType=mark / index）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用（含该所未接入 K 线）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * RTH daily bars of a TradFi perp (#1927): the chart's RTH view at 1D and
 * above (weekly / monthly are folded from these on the web, exactly). Its own
 * endpoint rather than `session=regular` on /candles: the answer has another
 * shape (`backfilling` / `genesis` beside the bars), `interval` would not
 * apply (always 1D), and its cost profile differs — stored rows plus a
 * background backfill instead of one upstream page. Only contracts whose
 * underlying has a session spec with distinct RTH; others 404, so the symbol
 * can't be used to make the api page through arbitrary history.
 */
const rthDailyRoute = createRoute({
  method: 'get',
  path: '/candles/rth-daily',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      symbol: perpSymbol,
      /** Session days, newest last; 3000 ≈ 12 years of US-stock days */
      limit: z.coerce.number().int().min(1).max(3000).optional(),
      /** Only bars opening strictly earlier (ms), as /candles */
      before: z.coerce.number().int().positive().optional(),
      priceType: candlePriceType.optional(),
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description: 'RTH 日线（升序）；backfilling=还在补更早的天，genesis=到头',
      content: { 'application/json': { schema: rthDailyCandles } },
    },
    400: {
      description: '该所没有这种价格的 K 线（priceType=mark / index）',
      content: { 'application/json': { schema: upstreamError } },
    },
    404: {
      description: '合约不存在，或标的没有区分 RTH 的时段表',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所或数据库不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const instrumentRoute = createRoute({
  method: 'get',
  path: '/instrument',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      symbol: perpSymbol,
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description: '合约交易规则（价格步进、数量步进、最小下单量、最大杠杆）',
      content: { 'application/json': { schema: instrumentMeta } },
    },
    404: {
      description: '该交易所没有这个合约（已下架或 symbol 不存在）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const instrumentsRoute = createRoute({
  method: 'get',
  path: '/instruments',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      /**
       * Comma-separated unified symbol list, at most MAX_SYMBOLS (counted
       * after dedupe)
       */
      symbols: z.string().max(24 * MAX_SYMBOLS + MAX_SYMBOLS),
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description:
        '多合约交易规则（行情列表/持仓表按各自 tickSize 显示价格）。查不到的 symbol 直接缺席，不占位',
      content: { 'application/json': { schema: z.array(instrumentMeta) } },
    },
    400: {
      description: 'symbols 为空、超出条数上限或格式非法',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const accountRoute = createRoute({
  method: 'get',
  path: '/account',
  middleware: [requireAuth, accountReadRateLimit] as const,
  request: {
    query: z.object({ exchange: exchangeId, accountId: tradeAccountId }),
  },
  responses: {
    200: {
      description:
        '下单账户摘要（可用保证金、总权益）。error 有值时余额字段缺省——' +
        'UI 必须区分「余额为 0」与「没取到余额」',
      content: { 'application/json': { schema: perpAccountSummary } },
    },
  },
});

/**
 * Rate-limit tier for panel lists: local reads don't hit the exchange, the
 * limit only guards against script abuse, much looser than
 * accountReadRateLimit (the tier that reads the exchange live each time).
 * When data is stale, the read endpoints run a background sync themselves.
 */
const panelReadRateLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  methods: ['GET'],
});

/**
 * The panel's four list endpoints **take no exchange param**:
 * orders/positions/conditional orders are account-level, cross-exchange
 * data; the panel shows rows for all active accounts (each row carries its
 * exchange), independent of the page's selected trading exchange.
 * That's also what makes pagination possible — cross-exchange merging is done
 * in SQL, giving a global order and a unified cursor.
 */
const positionsRoute = createRoute({
  method: 'get',
  path: '/positions',
  middleware: [requireAuth, panelReadRateLimit] as const,
  responses: {
    200: {
      description:
        '当前永续持仓（读本地快照，跨全部活跃账户，经三路同步与交易所对账）。' +
        '仓位天然有界故不分页；error 有值时 positions 恒为空，' +
        'UI 据此区分「没有持仓」与「没取到持仓」',
      content: { 'application/json': { schema: perpPositionsResult } },
    },
  },
});

const syncRoute = createRoute({
  method: 'post',
  path: '/sync',
  // Manual sync hits the exchange (one request each for orders / positions /
  // conditional orders / fills); limit tighter than polling, looser than
  // placing orders
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 30, methods: ['POST'] }),
  ] as const,
  // No input: one sync covers all the user's syncable accounts (the panel is
  // a cross-exchange view; the button doesn't pick an exchange)
  responses: {
    200: {
      description:
        '同步完成（本地委托/仓位/条件单/成交已与交易所对账；error 有值时未成功）',
      content: { 'application/json': { schema: perpSyncResult } },
    },
  },
});

/**
 * Recent fills: buy/sell markers on the candles. The window is given by
 * `sinceTs` (the left edge of the chart's visible range), default 24h.
 * Omitted symbol means no filter — no extra endpoint needed when the panel
 * looks across contracts.
 */
const fillsRoute = createRoute({
  method: 'get',
  path: '/fills',
  middleware: [requireAuth, chartFillsRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      accountId: tradeAccountId,
      symbol: perpSymbol.optional(),
      sinceTs: z.coerce.number().int().nonnegative().optional(),
    }),
  },
  responses: {
    200: {
      description: '该账户近期成交（读失败时 fills 为空且带 error）',
      content: { 'application/json': { schema: perpFillsResult } },
    },
  },
});

/**
 * Lot ledger rows for bar replay (#1252): the chart works out the position
 * and its ledger average cost at the replay cursor. Read-only, local tables
 * only; resolved to one account row (ownership + accountId), rate limited at
 * the panel list tier like the amendment audit below
 */
const replayLotsRoute = createRoute({
  method: 'get',
  path: '/lots',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: perpReplayLotsQuery },
  responses: {
    200: {
      description:
        '该账户该合约在区间内有效过的持仓台账批次及其平仓记录（error 有值时 lots 恒为空）',
      content: { 'application/json': { schema: perpReplayLotsResult } },
    },
  },
});

/**
 * TP/SL amendment audit (Issue #392): read-only, local tables only, rate
 * limited at the panel list tier.
 *
 * Three endpoints answer three questions: history (troubleshooting how many
 * times a contract was amended), "last one before T" (support arriving with
 * a trigger time), and asking directly by claimed child order (the entry
 * from a history order row in the UI).
 * The first two resolve via "the exchange's currently bound account row",
 * the third via the child order row's own account row — basis and reasons
 * in lib/perp-tpsl-amendments-query.
 *
 * `outcome='ack_unknown'` is returned as is: it can only be read as "to be
 * verified", never as "changed to".
 */
const tpslAmendmentsRoute = createRoute({
  method: 'get',
  path: '/tpsl-amendments',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: perpTpslAmendmentsQuery },
  responses: {
    200: {
      description:
        '该账户的永续原生止盈止损改单记录（新的在前；error 有值时列表恒为空）',
      content: { 'application/json': { schema: perpTpslAmendmentsResult } },
    },
  },
});

const tpslAmendmentsLatestRoute = createRoute({
  method: 'get',
  path: '/tpsl-amendments/latest',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: perpTpslAmendmentsLatestQuery },
  responses: {
    200: {
      description:
        '每条腿在 atTs（含）之前最后一次改单，每条腿至多一行；没改过即为空',
      content: { 'application/json': { schema: perpTpslAmendmentsResult } },
    },
  },
});

const tpslAmendmentsAtOrderRoute = createRoute({
  method: 'get',
  path: '/tpsl-amendments/at-order',
  middleware: [requireAuth, panelReadRateLimit] as const,
  request: { query: perpTpslAmendmentsAtOrderQuery },
  responses: {
    200: {
      description:
        '交易所代发子单触发前每条腿最后一次改单（atTs = 子单在交易所侧的创建时刻）',
      content: { 'application/json': { schema: perpTpslAmendmentsResult } },
    },
    404: {
      description: '没有这张单（或不是调用者的）',
      content: {
        'application/json': { schema: z.object({ error: z.string() }) },
      },
    },
  },
});

const orderRoute = createRoute({
  method: 'post',
  path: '/orders',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: { content: { 'application/json': { schema: perpOrderRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '下单成功（Broker Code 归因注入；模板止盈止损随主单挂到交易所）。' +
        '请求带非空 note 时回执带 noteSaved：false = 单已受理但交易理由没存上' +
        '（可在委托表里补），绝不影响下单本身',
      content: {
        'application/json': {
          schema: perpOrderResult.extend(tradeNoteAckField),
        },
      },
    },
    409: conflictOrderErrorResponse,
    422: {
      description:
        '业务拒绝：未绑定可交易账户、数量/价格非法、杠杆超上限、余额不足、' +
        '策略形态无法原生挂出（staged_execution / trailing_execution / ' +
        'breakeven_requires_platform）等',
      content: { 'application/json': { schema: orderError } },
    },
    500: internalOrderErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入（当前仅 OKX）',
      content: { 'application/json': { schema: orderError } },
    },
    502: {
      description:
        '上游交易所不可用；ackUnknown=true 时为「已受理但结果未知」，' +
        '单已按 pending 留待对账，不要直接重下',
      content: { 'application/json': { schema: orderError } },
    },
  },
});

const cancelRoute = createRoute({
  method: 'post',
  path: '/orders/cancel',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: cancelPerpOrderRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '撤单成功（交易所已受理撤销）',
      content: {
        'application/json': { schema: z.object({ canceled: z.literal(true) }) },
      },
    },
    409: conflictErrorResponse,
    422: {
      description: '业务拒绝：委托已成交/已撤销（order_gone）、账户不可用等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const amendRoute = createRoute({
  method: 'post',
  path: '/orders/amend',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: amendPerpOrderRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '改单已受理（改后状态由查单/私有流同步）',
      content: {
        'application/json': { schema: z.object({ amended: z.literal(true) }) },
      },
    },
    409: conflictErrorResponse,
    422: {
      description: '业务拒绝：委托已成交/已撤销、新价新量非法等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所不支持改单，或永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: amendUpstreamErrorResponse(orderError),
  },
});

/**
 * Chase: amend an in-flight limit order's price to the same-side top of book
 * (buy → best bid / sell → best ask) and hand it to engine to keep
 * following. The first hop happens here synchronously (the user needs to see
 * the price move or get a reject reason right away); subsequent following is
 * in engine order-chasing (3s DB sweep + ticker event driven).
 */
const chaseRoute = createRoute({
  method: 'post',
  path: '/orders/chase',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: chasePerpOrderRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '已对齐到盘口首档并开始跟随（price 为本次对齐到的价）',
      content: { 'application/json': { schema: chasePerpOrderResult } },
    },
    409: conflictErrorResponse,
    422: {
      description:
        '业务拒绝：order_not_local（不是本平台下的单）、order_not_chaseable（市价单）、' +
        'order_gone（已成交/已撤销）、book_unavailable（盘口取不到）等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所不支持改单，或永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Stop chasing: only deletes the local marker; the order stays at the last
 * chased price (not a cancel)
 */
const chaseStopRoute = createRoute({
  method: 'post',
  path: '/orders/chase/stop',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: chasePerpOrderRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '已停止跟随（本就没在追同样按成功收）',
      content: {
        'application/json': { schema: z.object({ chasing: z.literal(false) }) },
      },
    },
    409: conflictErrorResponse,
    422: {
      description: 'order_not_local（不是本平台下的单）',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '永续交易尚未接入该交易所',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Change the TP/SL declared with an in-flight order (add / amend / remove).
 * Goes through **amending the main order** (OKX amend-order attachAlgoOrds /
 * Bitget modify-order preset fields), not cancel-and-replace — reasons and
 * criteria in lib/perp-order-tpsl.ts.
 */
const orderTpslRoute = createRoute({
  method: 'post',
  path: '/orders/tpsl',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: amendPerpOrderTpslRequest },
      },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '交易所已受理；legs 是改后该委托申报的保护腿（含回读核实的 registered 三态）',
      content: {
        'application/json': {
          schema: z.object({
            amended: z.literal(true),
            legs: z.array(perpTpslLeg),
          }),
        },
      },
    },
    409: {
      description:
        '同一张委托的另一次改单正在进行（amend_in_progress）——本地冻结腿是整组' +
        '覆盖写的，并发两次会让它与交易所分叉，故串行',
      content: { 'application/json': { schema: upstreamError } },
    },
    422: {
      description:
        '业务拒绝：order_not_found（非本平台委托）、order_gone、' +
        'tpsl_carrier_platform（该单的保护由本平台监控，请到条件单改）、' +
        'tpsl_reduce_only_unsupported、tp_trigger_side_invalid / sl_trigger_side_invalid' +
        '（触发价落在委托价的错误一侧）、no_changes、trigger_source_not_supported 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description:
        '该交易所不支持在途委托改附带止盈止损（amend_attached_not_supported）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: amendUpstreamErrorResponse(orderError),
    503: {
      description:
        '获取改单锁失败（Redis 不可用），请稍后重试（lock_unavailable）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const closeRoute = createRoute({
  method: 'post',
  path: '/positions/close',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: closePerpPositionRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '平仓/减仓已提交（恒以 reduceOnly 下单；市价走 IOC，不留残单，' +
        '且下单前撤掉同合约的本人反向在途委托防交易所自成交保护——撤单清单随回执）',
      content: { 'application/json': { schema: perpCloseReceipt } },
    },
    409: conflictOrderErrorResponse,
    422: {
      description:
        '业务拒绝：无对应持仓（no_position）、同合约平仓处理中' +
        '（close_in_progress）、数量非法等；失败前已撤掉的冲突挂单随错误体带回',
      content: { 'application/json': { schema: closeOrderError } },
    },
    500: internalOrderErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: orderError } },
    },
    502: {
      description:
        '上游交易所不可用（ackUnknown 语义同下单）；失败前已撤掉的冲突挂单随错误体带回',
      content: { 'application/json': { schema: closeOrderError } },
    },
  },
});

const reverseRoute = createRoute({
  method: 'post',
  path: '/positions/reverse',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: reversePerpPositionRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '反手已处理。**200 不等于「已反手」**：平仓腿恒有（close），反向腿只在' +
        '平仓确认全部成交后才有（open）；未开出时 skipped 给出原因' +
        '（零成交 / 部分成交 / 成交量未知 / 开仓失败），UI 必须据此如实告知用户' +
        '此刻手里是什么仓位',
      content: { 'application/json': { schema: perpReverseResult } },
    },
    409: conflictOrderErrorResponse,
    422: {
      description:
        '业务拒绝：无对应持仓（no_position，反手成功后重放会命中这条）、同合约' +
        '平仓处理中（close_in_progress）、行情熔断中（exchange_market_unavailable）' +
        '等。**平仓腿已经上手之后失败的那些**（数量非法/上游拒单）同样落这条，' +
        '故与平仓端点同口径：失败前已撤掉的冲突挂单随错误体带回',
      content: { 'application/json': { schema: closeOrderError } },
    },
    500: internalOrderErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: orderError } },
    },
    502: {
      description:
        '上游交易所不可用（ackUnknown 语义同下单）；失败前已撤掉的冲突挂单随错误体带回',
      content: { 'application/json': { schema: closeOrderError } },
    },
  },
});

/**
 * Leverage readback: the panel's default multiplier. Same path as the POST
 * below, different method — one reads the exchange-side state, the other
 * writes back what the user chose.
 *
 * Always 200: when unreadable (Key invalid, upstream flakiness, portfolio
 * margin cross not queryable) leverage is omitted and the panel falls back
 * to its own default and places orders as usual; no reason to make it an
 * error response.
 */
const leverageInfoRoute = createRoute({
  method: 'get',
  path: '/leverage',
  middleware: [requireAuth, accountReadRateLimit] as const,
  request: { query: perpLeverageQuery },
  responses: {
    200: {
      description:
        '该合约在交易所侧当前的杠杆倍数（按 mgnMode 分）。leverage 缺省 = 没读到或上游没给',
      content: { 'application/json': { schema: perpLeverageInfo } },
    },
  },
});

/**
 * The exchange's own max openable size (the base for the order panel's 100%
 * button, #460). Always 200: when it can't be asked, an empty object comes
 * back and the panel falls back to a local estimate (see getPerpMaxOpen).
 */
const maxOpenRoute = createRoute({
  method: 'get',
  path: '/max-open',
  middleware: [requireAuth, accountReadRateLimit] as const,
  request: { query: perpMaxOpenRequest },
  responses: {
    200: {
      description:
        '按给定保证金模式/委托类型/价格/多空杠杆的最大可开量（base 计）。某边缺省 = 问不出来',
      content: { 'application/json': { schema: perpMaxOpenInfo } },
    },
  },
});

/**
 * This account's taker fee rate on the contract (#2225): the web's TP/SL and
 * draft-SL fee estimates and the fee-inclusive risk sizing. Always 200; when
 * unreadable the field is absent and the web estimates at the default tier.
 */
const feeRateRoute = createRoute({
  method: 'get',
  path: '/fee-rate',
  middleware: [requireAuth, accountReadRateLimit] as const,
  request: { query: perpFeeRateQuery },
  responses: {
    200: {
      description:
        '该账户在此合约上的 taker 费率（小数，正数 = 收费）。takerFeeRate 缺省 = 没读到，前端按默认费率估',
      content: { 'application/json': { schema: perpFeeRateInfo } },
    },
  },
});

const leverageRoute = createRoute({
  method: 'post',
  path: '/leverage',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: setPerpLeverageRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '杠杆与保证金模式已设置（交易所侧合约级设置）',
      content: {
        'application/json': { schema: z.object({ ok: z.literal(true) }) },
      },
    },
    409: conflictErrorResponse,
    422: {
      description:
        '业务拒绝：超出该合约最大杠杆、持仓中不可改模式、该模式下多空分不开' +
        '（per_side_leverage_unsupported）等。特别地，多空分设时多头已写入交易所而' +
        '空头失败回 leverage_partially_applied：交易所侧已是新的多头倍数 + 旧的' +
        '空头倍数，调用方必须重读 GET /perps/leverage 而不能当成「没生效」',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Adjust isolated position margin. Same shape as setting leverage: an
 * exchange-side write, success returns only ok, failure a business code;
 * there's no local ledger to write (margin balance is exchange-side fact,
 * visible on the panel's next position fetch).
 */
const marginRoute = createRoute({
  method: 'post',
  path: '/margin',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: adjustPerpMarginRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '保证金已调整（逐仓仓位级；增加从可用余额划入，减少划回账户）',
      content: {
        'application/json': { schema: z.object({ ok: z.literal(true) }) },
      },
    },
    409: conflictErrorResponse,
    422: {
      description:
        '业务拒绝：仓位不存在、超过最大可调整数量、仓位上有平仓挂单、余额不足等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入，或该所没有逐仓保证金的概念',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const accountModeRoute = createRoute({
  method: 'post',
  path: '/account/mode',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: switchPerpAccountModeRequest },
      },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '账户模式已切到能做永续的最低档（OKX：合约模式 acctLv=2）。' +
        '已经是合规模式时同样回 200（幂等）',
      content: {
        'application/json': { schema: z.object({ ok: z.literal(true) }) },
      },
    },
    409: conflictErrorResponse,
    422: {
      description:
        '业务拒绝：预检查即已判不可代切（按原因类别回下面两个码之一，' +
        '认不出类别时回 account_mode_switch_blocked）、切换时被交易所以业务条件拒绝' +
        '（ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP：先平掉新模式不支持的持仓；' +
        'ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE：未完成合约风险测评、子账户受主账户' +
        '管辖等）、Key 无交易权限、未绑定账户等。这几类都应引导用户自己去' +
        '交易所处理，不是上游故障',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description:
        '该交易所永续交易尚未接入，或该所不支持由 API 切换账户模式' +
        '（account_mode_switch_not_supported）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const planOrderRoute = createRoute({
  method: 'post',
  path: '/plan-orders',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: { content: { 'application/json': { schema: perpPlanOrderRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '计划委托已挂到交易所（原生触发单：到价由交易所侧触发，' +
        '触发方向按创建时触发价与现价的相对位置推断）。' +
        '请求带非空 note 时回执带 noteSaved（同 POST /orders）',
      content: {
        'application/json': {
          schema: perpPlanOrderResult.extend(tradeNoteAckField),
        },
      },
    },
    409: conflictOrderErrorResponse,
    422: {
      description:
        '业务拒绝：触发价/数量非法、策略无法随触发单挂出' +
        '（plan_tpsl_not_supported）、Bitget 经典账户（ACCOUNT_MODE_UNSUPPORTED）等',
      content: { 'application/json': { schema: orderError } },
    },
    500: internalOrderErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: orderError } },
    },
    502: {
      description:
        '上游交易所不可用；ackUnknown=true 时为「已提交但结果未知」，' +
        '请到计划委托列表确认，不要直接重下',
      content: { 'application/json': { schema: orderError } },
    },
  },
});

/**
 * Standalone trailing order (Trail Stop / Trail Stop Limit): puts a trailing
 * close leg not tied to a template on an existing position (reduceOnly,
 * executed by engine's platform-side conditional orders — no resting order
 * is visible on the exchange, so the frontend always shows the "platform
 * monitored" badge). Cancel via the conditional order cancel endpoint.
 */
const trailOrderRoute = createRoute({
  method: 'post',
  path: '/trail-orders',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: perpTrailOrderRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '已受理（平台侧条件单已落库并开始监控）；immediateActivation=true 表示' +
        '激活条件挂单时已满足、挂上即开始跟踪（未传激活价，或传了一个已被越过的价）',
      content: { 'application/json': { schema: perpTrailOrderResult } },
    },
    409: {
      description: '同一 Idempotency-Key 换了请求内容（idempotency_conflict）',
      content: { 'application/json': { schema: upstreamError } },
    },
    422: {
      description:
        '业务拒绝：no_position、position_side_required、margin_mode_required、' +
        'invalid_quantity、inverse_contract_not_supported 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    502: {
      description: '参照价不可用（reference_price_unavailable）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const planCancelRoute = createRoute({
  method: 'post',
  path: '/plan-orders/cancel',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: cancelPerpPlanOrderRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '计划委托已撤销（交易所已受理）',
      content: {
        'application/json': {
          schema: z.object({
            canceled: z.literal(true),
            /**
             * When the cancelled order belongs to an OCO group, the number of
             * sibling legs in the group **still resting** (audit H1:
             * cancelling one leg no longer cancels the other with it; the
             * group dissolves in place).
             * The UI uses it to say "stop-loss still active"; otherwise the
             * user would have to count in the list.
             */
            ocoSiblingsKept: z.number().int().optional(),
          }),
        },
      },
    },
    409: conflictErrorResponse,
    422: {
      description: '业务拒绝：触发单已触发/已撤销（order_gone）、账户不可用等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const planAmendRoute = createRoute({
  method: 'post',
  path: '/plan-orders/amend',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: amendPerpPlanOrderRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '计划委托已改（交易所已受理）。triggerPrice = 实际送出的触发价（按现价' +
        '定向对齐 tick 之后；只在改了触发价时出现）',
      content: {
        'application/json': {
          schema: z.object({
            amended: z.literal(true),
            triggerPrice: z.string().optional(),
          }),
        },
      },
    },
    409: conflictErrorResponse,
    422: {
      description:
        '业务拒绝：order_gone（已触发/已撤销/不在本地快照）、no_changes' +
        '（对齐 tick 之后与原值相同）、trigger_price_at_market、' +
        'plan_execution_not_amendable（给一张市价执行的单送委托价、又没说要改成' +
        '限价）、plan_limit_price_required（改成限价却没给委托价）、' +
        'amend_not_supported 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: amendUpstreamErrorResponse(orderError),
  },
});

/**
 * Amend the trigger price of the TP/SL **attached** to an in-flight plan
 * order (OKX amend-algos attachAlgoOrds). Reasons for keeping it separate
 * from the one above are in schemas' `amendPerpPlanOrderTpslRequest`: one
 * request changes one thing.
 * Naming a leg the order doesn't have yet adds it; removing legs isn't done
 * here (cancel and re-place).
 */
const planTpslAmendRoute = createRoute({
  method: 'post',
  path: '/plan-orders/tpsl/amend',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: amendPerpPlanOrderTpslRequest },
      },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '附带止盈止损已改（交易所已受理）',
      content: {
        'application/json': { schema: z.object({ amended: z.literal(true) }) },
      },
    },
    // 409: conflicts during account resolution (same as /plan-orders/amend;
    // source is resolveOptionAccount)
    409: conflictErrorResponse,
    422: {
      description:
        '业务拒绝：plan_tpsl_amend_not_supported（该所计划委托挂不出附带保护）、' +
        'order_gone（已触发/已撤销）、' +
        'tp_trigger_side_invalid / sl_trigger_side_invalid' +
        '（触发价落在触发后成交价的错误一侧）、no_changes 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: amendUpstreamErrorResponse(orderError),
  },
});

/**
 * Amend the position-level protective order resting on the exchange right
 * now (not the same kind of order as the one above: that's a plan order for
 * entry/attach; this is a protective leg declared with the main order or
 * placed by the user in the exchange's App).
 */
const positionTpslAmendRoute = createRoute({
  method: 'post',
  path: '/positions/tpsl/amend',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: amendPerpPositionTpslRequest },
      },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '保护腿已改（交易所已受理）',
      content: {
        'application/json': { schema: z.object({ amended: z.literal(true) }) },
      },
    },
    422: {
      description:
        '业务拒绝：order_gone（该保护单已触发/已撤销）、tpsl_leg_not_found' +
        '（点名的那条腿当前不存在——只改不增减）、tp_trigger_side_invalid /' +
        'sl_trigger_side_invalid（触发价落在会立刻触发的那一侧）、' +
        'tp_order_price_required / sl_order_price_required（改成限价执行却没给' +
        '委托价）、tp_execution_not_amendable / sl_execution_not_amendable' +
        '（给一条市价腿送委托价）、no_changes 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    409: {
      description:
        '同一张保护单的另一次改单正在进行（amend_in_progress），请等结果出来再改；' +
        '或读交易所太慢、改单锁在送出改单前已失守（lock_lost，什么都没改，可重试）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: amendUpstreamErrorResponse(orderError),
    503: {
      description:
        '获取或续期改单锁时 Redis 不可用，请稍后重试（lock_unavailable，什么都没改）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Cancel the position-level protective order resting on the exchange right
 * now. Not the same kind of order `/plan-orders/cancel` cancels (that's plan
 * orders); the ack must truthfully report **legs that went with it** — an
 * oco order carries both TP and SL, and the user clicked one row.
 */
const positionTpslCancelRoute = createRoute({
  method: 'post',
  path: '/positions/tpsl/cancel',
  middleware: [requireAuth, tradeRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: cancelPerpPositionTpslRequest },
      },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '保护单已撤（交易所已受理）',
      content: {
        'application/json': {
          schema: z.object({
            canceled: z.literal(true),
            /**
             * Legs gone along with this cancel (an oco order's two go
             * together)
             */
            canceledLegs: z.array(z.enum(['takeProfit', 'stopLoss'])),
          }),
        },
      },
    },
    422: {
      description:
        '业务拒绝：order_gone（该保护单已触发/已撤销）、trade_permission_missing 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * The perp position **protection set editor** (#957, epic #954): changes this
 * position's protection (legs resting on the three carriers + newly added
 * rules) to the target shape in one go — amend what's amended, cancel what's
 * cancelled, add what's added; where a carrier change is needed, place the
 * platform stand-in first, then cancel the original leg. All under the close
 * lock, with per-item acks.
 *
 * PUT: replaying the same `idempotencyKey` returns the previous ack without
 * placing again.
 */
const positionProtectionRoute = createRoute({
  method: 'put',
  path: '/positions/protection',
  description:
    '只删腿（`legs` 为空）时 `breakeven` 被忽略：兜底按剩余各腿自己的保本重算（#1548），不会按这个值关掉剩余止损的保本；回执的 `targetCarrier` 此时没有意义（#1596）',
  middleware: [requireAuth, protectionSetRateLimit] as const,
  request: {
    body: {
      content: { 'application/json': { schema: perpProtectionSetRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '编排已执行；`ok:false` 时逐条看 items（已成功的保留，失败后撤销步不执行）',
      content: { 'application/json': { schema: perpProtectionSetReceipt } },
    },
    409: {
      description:
        'protection_stale（点名的腿别处改过 / 已不在，刷新后重做）、close_in_progress、idempotency_conflict、lock_lost',
      content: {
        'application/json': {
          schema: z.union([perpProtectionSetConflict, upstreamError]),
        },
      },
    },
    422: {
      description:
        '业务拒绝：no_position、breakeven_without_tp、qty_exceeds_position、qty_off_grid、qty_below_min_size、duplicate_leg_price、carrier_conflict_*、trigger_price_crossed、sl_beyond_liquidation 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    503: {
      description: '读不到交易所现状 / 锁服务不可用（可重试）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * The **in-flight protection set** (#1666): the whole TP/SL set of a resting
 * limit order or an untriggered plan order in one submission — add / change
 * / remove legs, split a TP into tiers, merge them back. Single-tier native
 * sets stay on the order's attachments; anything else lands on platform legs
 * bound to the source order (native → platform only: stand-ins first, then
 * the native legs come off). Design, migration order and failure semantics:
 * `lib/perp-inflight-protection-set.ts`.
 *
 * Shares the per-order TP/SL lock with `/orders/tpsl`. The request names
 * every current leg (a change made elsewhere is 409 `protection_stale`);
 * `idempotencyKey` (#1674, optional while pre-#1674 web is still out) makes
 * a same-key retry get the first answer's receipt instead of reading its own
 * change as "changed elsewhere".
 */
const orderProtectionRoute = createRoute({
  method: 'put',
  path: '/orders/protection',
  middleware: [requireAuth, protectionSetRateLimit] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: perpInflightProtectionSetRequest },
      },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '编排已执行；`ok:false` 时逐条看 items（migrate_failed：原生腿没撤下，本次新挂的平台腿已撤回；migrate_unknown：撤原生腿结果未知，平台腿保留）',
      content: {
        'application/json': { schema: perpInflightProtectionSetReceipt },
      },
    },
    409: {
      description:
        'protection_stale（点名的腿别处改过 / 已不在，或有当前腿没点名；刷新后重做）、amend_in_progress、idempotency_conflict（同一幂等键换了内容）',
      content: {
        'application/json': {
          schema: z.union([perpInflightProtectionSetConflict, upstreamError]),
        },
      },
    },
    422: {
      description:
        '业务拒绝：order_not_found、order_gone、source_partially_filled、source_triggered、tp/sl_trigger_side_invalid、breakeven_*、qty_below_min_size、carrier_conflict_*、trigger_source_not_supported 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用 / 读不到计划委托现状',
      content: { 'application/json': { schema: upstreamError } },
    },
    503: {
      description: '锁服务不可用（可重试）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Cancel **all protection in this direction** of a position (all three
 * carriers together).
 *
 * Its relation to the one above (cancel one) isn't "a convenience entry":
 * attaching is per lot, so one market open sweeping 10 book levels = 10 lots
 * = 20 orders (40 for a staged template). Cancelling one by one hits
 * `/perps/plan-orders/cancel`'s 60s/20 rate limit at the 21st, and meanwhile
 * the position's protection is half cancelled. **One request = one rate-limit
 * count**; the whole batch runs inside one close lock.
 */
const positionTpslCancelAllRoute = createRoute({
  method: 'post',
  path: '/positions/tpsl/cancel-all',
  middleware: [
    requireAuth,
    // One call cancels at most 40 legs; rate limit same as attach (tighter
    // than ordinary cancel: it's a batch by nature)
    rateLimit({ windowMs: 60_000, max: 10, methods: ['POST'] }),
  ] as const,
  request: {
    body: {
      content: {
        'application/json': { schema: cancelAllPerpPositionTpslRequest },
      },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '逐条的成败清单（批量入口不只回一个总数）。ok=false 的条目带原因码：' +
        'order_gone（该腿已触发/已撤销，不是故障）、lock_lost / lock_unavailable（续期时锁丢了 / Redis 不可用）、上游文案等；' +
        'truncated=true 表示还有腿没处理完（撞上单次上限或时间预算），需再调一次',
      content: {
        'application/json': { schema: perpPositionTpslCancelAllResult },
      },
    },
    409: {
      description: '该合约有平仓在途（close_in_progress）',
      content: { 'application/json': { schema: upstreamError } },
    },
    422: {
      description:
        '业务拒绝：position_side_required（双向持仓或快照里推不出方向时必须指认）、' +
        '账户不可用等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所永续交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    503: {
      description: '获取平仓锁失败（Redis 不可用），请稍后重试',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

function upstreamMessage(e: unknown): string {
  return e instanceof NormalizedError ? e.message : 'exchange upstream error';
}

/**
 * Audit M1: client idempotency key request header `Idempotency-Key`
 * (optional), same semantics as option orders.
 * Likewise deliberately not declared in createRoute's request.headers — that
 * would make the hono RPC client treat the header as required and break the
 * web side's call signatures (see the matching comment in
 * routes/options.ts).
 */
const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

function readIdempotencyKey(c: {
  req: { header: (name: string) => string | undefined };
}): string | undefined | 'invalid' {
  const raw = c.req.header('idempotency-key');
  if (raw === undefined) return undefined;
  return idempotencyKeySchema.safeParse(raw).success ? raw : 'invalid';
}

/**
 * Order book depth: the page uses the book in place of candles, and 10 levels
 * are needed to serve "see the depth" (with 6, both sides total only 12 rows,
 * and you can't tell where a slightly larger order is stacked).
 * Same basis as DEPTH in the frontend's perps.tsx: extra levels would be cut
 * by the frontend, wasting upstream bandwidth.
 */
const BOOK_DEPTH = 10;

/**
 * Symbol parsing for /instruments: dedupe + count cap + per-item format check
 * (audit L-5). Missing any of the three allows amplifying the response.
 * Returns null when the input should get a 400.
 */
function parseSymbols(symbols: string): string[] | null {
  const wanted = [...new Set(symbols.split(',').filter(Boolean))];
  if (wanted.length === 0 || wanted.length > MAX_SYMBOLS) return null;
  if (wanted.some((s) => !perpSymbol.safeParse(s).success)) return null;
  return wanted;
}

/**
 * All-market contract rules (in-process cache 60s): single-contract
 * /instrument and batch /instruments share one upstream fetch — the adapter's
 * getInstruments fetches the whole table in one go anyway, and caching per
 * symbol would degrade a batch query into N whole-table requests.
 *
 * The cache key holds only "exchange × environment", not symbol: unknown
 * symbols therefore create no cache entry at all. Symbols can be synthesized,
 * and caching misses too would give anonymous requests a channel to fill the
 * in-process cache (same basis as audit L4).
 */
function perpInstruments(exchange: ExchangeId, simulated: boolean) {
  return cached(
    `perp:inst-list:${exchange}${marketEnvTag(exchange, simulated)}`,
    60_000,
    () => getPublicClient(exchange, { simulated }).getInstruments('perp'),
  );
}

/**
 * All-market tickers (in-process cache 3s): the price and turnover source for
 * the contract list /contracts.
 * The cache is short because prices in the list should tick too; the key
 * holds only "exchange × environment" — upstream fetches the whole table in
 * one go anyway, and bucketing by symbol would only degrade it into N
 * whole-table requests.
 */
function perpTickers(exchange: ExchangeId, simulated: boolean) {
  return cached(
    `perp:tickers:${exchange}${marketEnvTag(exchange, simulated)}`,
    3_000,
    () => getPublicClient(exchange, { simulated }).getTickers('perp'),
  );
}

/**
 * Field vocabulary for perp routes: zod issue path segment → a name users
 * understand.
 * Only fields **actually reachable from frontend forms**; whether internal
 * fields are translated doesn't affect users fixing their input.
 */
const FIELD_LABEL: Record<string, string> = {
  exchange: '交易所',
  symbol: '合约',
  side: '方向',
  type: '委托类型',
  price: '委托价',
  quantity: '数量',
  timeInForce: '有效期类型',
  marginMode: '保证金模式',
  leverage: '杠杆',
  reduceOnly: '只减仓',
  templateId: '止盈止损模板',
  templateVersion: '模板版本',
  ttlMinutes: '有效期',
  // Protective legs / plan orders
  attached: '随单止盈止损',
  carrier: '载体',
  legs: '保护腿',
  rules: '规则',
  leg: '腿',
  triggerPrice: '触发价',
  orderPrice: '委托价',
  source: '触发价格源',
  trailing: '移动止盈止损',
  ratioPct: '平仓比例',
  stageIndex: '阶梯档位',
  planOrderId: '计划委托 ID',
  clientOrderId: '客户端订单号',
  orderId: '订单号',
};

/**
 * Perpetuals: market data is public, unauthenticated; account, positions and
 * trading require login
 */
const router = new OpenAPIHono<AuthEnv>({
  // Same as options.ts: validation failures must say "which field failed",
  // otherwise the frontend can only print generic copy (#317). Reasons and
  // boundaries in lib/validation-error.ts
  defaultHook: validationDefaultHook(FIELD_LABEL),
});

export const perpsRoutes = router
  .openapi(marketRoute, async (c) => {
    const { exchange, symbol, simulated: sim } = c.req.valid('query');
    const simulated = sim === 'true';
    const ref = { exchange, marketType: 'perp' as const, symbol };
    try {
      const snapshot = await cached(
        `perp:market:${exchange}${marketEnvTag(exchange, simulated)}:${symbol}`,
        1_500,
        async () => {
          const client = getPublicClient(exchange, { simulated });
          const [t, book, funding] = await Promise.all([
            client.getTicker(ref),
            client.getOrderBook(ref, BOOK_DEPTH),
            client.getFundingRate(ref),
          ]);
          return { ticker: t, orderBook: book, fundingRate: funding };
        },
      );
      return c.json(snapshot, 200);
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(contractsRoute, async (c) => {
    const { exchange, q, symbols, simulated: sim } = c.req.valid('query');
    const simulated = sim === 'true';
    try {
      // What's cached is the **whole list**; only a few rows are returned:
      // the search term stays out of the cache key, or every prefix would
      // take a cache entry (anonymously reachable = a channel to fill the
      // in-process cache, same basis as audit L4).
      // 10s rather than following the ticker's 3s: dropdown prices aren't a
      // basis for orders; what must be live is the one selected contract,
      // which uses /market's 1.5s snapshot
      const all = await cached(
        `perp:contracts:${exchange}${marketEnvTag(exchange, simulated)}`,
        10_000,
        async () => {
          const [tickers, instruments] = await Promise.all([
            perpTickers(exchange, simulated),
            perpInstruments(exchange, simulated),
          ]);
          return rankPerpContracts(tickers, instruments);
        },
      );
      if (symbols !== undefined) {
        // Truncate within the cap rather than 400: a watchlist is built up
        // slowly by the user, and even when over the cap it should still show
        // the first WATCHLIST_MAX, not leave the whole dropdown unopenable
        const wanted = symbols
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
          .slice(0, WATCHLIST_MAX);
        return c.json(pickPerpContracts(all, wanted), 200);
      }
      const limit = q?.trim() ? PERP_CONTRACT_MAX_MATCHES : PERP_CONTRACT_TOP_N;
      return c.json(searchPerpContracts(all, q ?? '', limit), 200);
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(candlesRoute, async (c) => {
    const {
      exchange,
      symbol,
      interval,
      limit,
      before,
      priceType = 'last',
      simulated: sim,
    } = c.req.valid('query');
    if (!supportsCandlePriceType(exchange, priceType)) {
      return c.json({ error: 'candle_price_type_unsupported' }, 400);
    }
    const simulated = sim === 'true';
    const count = limit ?? 300;
    try {
      // TTL see candlesCacheTtlMs; key (incl. price basis) see candlesCacheKey
      const rows = await cached(
        candlesCacheKey({
          exchange,
          simulated,
          symbol,
          interval,
          count,
          before,
          priceType,
        }),
        candlesCacheTtlMs(interval, before, Date.now()),
        () =>
          fetchPerpCandles(
            getPublicClient(exchange, { simulated }),
            { exchange, symbol },
            interval,
            count,
            before,
            priceType,
          ),
      );
      return c.json(rows, 200);
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(rthDailyRoute, async (c) => {
    const {
      exchange,
      symbol,
      limit,
      before,
      priceType = 'last',
      simulated: sim,
    } = c.req.valid('query');
    if (!supportsCandlePriceType(exchange, priceType)) {
      return c.json({ error: 'candle_price_type_unsupported' }, 400);
    }
    const simulated = sim === 'true';
    try {
      const meta = (await perpInstruments(exchange, simulated)).find(
        (i) => i.ref.symbol === symbol,
      );
      // Same rule as the web (lib/trading-sessions): a TradFi underlying by
      // the asset class when the exchange gives one, else the session table,
      // whose bases equal the web's TradFi table (a test holds them equal);
      // BTC / ETH borrow their US spot ETF's hours (#1950)
      const spec = meta
        ? ((meta.assetClass !== 'crypto'
            ? sessionSpecOfBase(meta.base)
            : null) ?? etfSessionSpecOfBase(meta.base))
        : null;
      if (!spec || !hasDistinctRth(spec)) {
        return c.json({ error: 'rth_not_available' }, 404);
      }
      const out = await rthDailyBars({
        exchange,
        simulated,
        symbol,
        priceType,
        spec,
        before,
        limit: limit ?? 300,
      });
      return c.json(out, 200);
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(instrumentRoute, async (c) => {
    const { exchange, symbol, simulated: sim } = c.req.valid('query');
    const simulated = sim === 'true';
    try {
      const meta = (await perpInstruments(exchange, simulated)).find(
        (i) => i.ref.symbol === symbol,
      );
      if (!meta) return c.json({ error: 'contract_not_found' }, 404);
      return c.json(meta, 200);
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(instrumentsRoute, async (c) => {
    const { exchange, symbols, simulated: sim } = c.req.valid('query');
    const simulated = sim === 'true';
    const wanted = parseSymbols(symbols);
    if (wanted === null) return c.json({ error: 'invalid_symbols' }, 400);
    try {
      const all = await perpInstruments(exchange, simulated);
      const bySymbol = new Map(all.map((i) => [i.ref.symbol, i]));
      // Unknown symbols are absent rather than placeholders: the caller
      // (price decimals) already has a fallback for "no rules"; returning a
      // half-empty shell would make it check each field again
      return c.json(
        wanted.flatMap((sym) => bySymbol.get(sym) ?? []),
        200,
      );
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(accountRoute, async (c) => {
    const { exchange, accountId } = c.req.valid('query');
    const user = await ensureUser(c.get('privyDid'));
    return c.json(
      await getPerpAccountSummary(user.id, exchange, accountId),
      200,
    );
  })
  .openapi(positionsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await listLocalPerpPositions(user.id), 200);
  })
  .openapi(syncRoute, async (c) => {
    // Manual sync (the panel's "同步" (Sync) button, plus refreshes after a
    // successful place/cancel/amend/close): force bypasses throttling and
    // reconciles all syncable accounts with the exchange immediately.
    // Business failures come back with 200 and a reason code
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await syncAllPerpActivity(user.id), 200);
  })
  .openapi(fillsRoute, async (c) => {
    const { exchange, accountId, symbol, sinceTs } = c.req.valid('query');
    const user = await ensureUser(c.get('privyDid'));
    return c.json(
      await listPerpChartFills(user.id, exchange, {
        accountId,
        symbol,
        sinceTs,
      }),
      200,
    );
  })
  .openapi(replayLotsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await listPerpReplayLots(user.id, c.req.valid('query')), 200);
  })
  .openapi(tpslAmendmentsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(
      await listPerpTpslAmendments(user.id, c.req.valid('query')),
      200,
    );
  })
  .openapi(tpslAmendmentsLatestRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(
      await latestPerpTpslAmendments(user.id, c.req.valid('query')),
      200,
    );
  })
  .openapi(tpslAmendmentsAtOrderRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await perpTpslAmendmentsAtOrder(
      user.id,
      c.req.valid('query').localOrderId,
    );
    if (!result) return c.json({ error: 'order_not_found' }, 404);
    return c.json(result, 200);
  })
  .openapi(orderRoute, async (c) => {
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey === 'invalid') {
      return c.json({ error: 'invalid_idempotency_key' }, 422);
    }
    const user = await ensureUser(c.get('privyDid'));
    // The trade reason is not part of the order (#1981): off the body before
    // placing, so it never enters the idempotency digest, and stored only
    // once the order is accepted — see saveNoteForPlacement
    const { note, ...req } = c.req.valid('json');
    const result = await placePerpOrder(user.id, req, {
      idempotencyKey,
    });
    if (!result.ok) {
      return c.json(
        {
          error: result.error,
          ...(result.ackUnknown ? { ackUnknown: true } : {}),
        },
        result.status,
      );
    }
    const noteSaved = await saveNoteForPlacement(
      user.id,
      { orderId: result.result.orderId },
      note,
    );
    return c.json(
      {
        ...result.result,
        ...(noteSaved !== undefined ? { noteSaved } : {}),
      },
      200,
    );
  })
  .openapi(cancelRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await cancelPerpOrder(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ canceled: true as const }, 200);
  })
  .openapi(amendRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await amendPerpOrder(user.id, c.req.valid('json'));
    if (!result.ok) return c.json(amendErrorBody(result), result.status);
    return c.json({ amended: true as const }, 200);
  })
  .openapi(chaseRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await chasePerpOrder(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(
      {
        chasing: true as const,
        price: result.price,
        amended: result.amended,
      },
      200,
    );
  })
  .openapi(chaseStopRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await stopChasePerpOrder(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ chasing: false as const }, 200);
  })
  .openapi(orderTpslRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await amendPerpOrderTpsl(user.id, c.req.valid('json'));
    if (!result.ok) return c.json(amendErrorBody(result), result.status);
    return c.json({ amended: true as const, legs: result.legs }, 200);
  })
  .openapi(closeRoute, async (c) => {
    // Audit M1: optional Idempotency-Key passed through — retries of a
    // partial close must converge on one order
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey === 'invalid') {
      return c.json({ error: 'invalid_idempotency_key' }, 422);
    }
    const user = await ensureUser(c.get('privyDid'));
    const result = await closePerpPosition(user.id, c.req.valid('json'), {
      idempotencyKey,
      // Our exchange-side TP/SL plan orders of a side this close flattened
      // go at once, not after the reaper's two sync rounds (#1653)
      onSideFlat: cancelPlanLegsAfterPositionClosed,
    });
    if (!result.ok) {
      return c.json(
        {
          error: result.error,
          ...(result.ackUnknown ? { ackUnknown: true } : {}),
          // Audit L15 basis: conflicting resting orders already really
          // cancelled before the failure must be reported truthfully
          ...(result.canceledConflicts !== undefined
            ? { canceledConflicts: result.canceledConflicts }
            : {}),
          ...(result.canceledConflictOrders
            ? { canceledConflictOrders: result.canceledConflictOrders }
            : {}),
        },
        result.status,
      );
    }
    return c.json(result.result, 200);
  })
  .openapi(reverseRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await reversePerpPosition(user.id, c.req.valid('json'), {
      // The reversed side's plan orders, as after a close
      onSideFlat: cancelPlanLegsAfterPositionClosed,
    });
    if (!result.ok) {
      return c.json(
        {
          error: result.error,
          ...(result.ackUnknown ? { ackUnknown: true } : {}),
          // Audit L15 basis, word for word as the close endpoint: the reverse
          // flip's close leg goes through doClosePerp, which likewise cancels
          // the user's same-contract opposite in-flight orders before sending
          // the IOC. The cancels really happened (not restored); if the close
          // still fails and only error comes back, the user is left with
          // missing resting orders without knowing it.
          ...(result.canceledConflicts !== undefined
            ? { canceledConflicts: result.canceledConflicts }
            : {}),
          ...(result.canceledConflictOrders
            ? { canceledConflictOrders: result.canceledConflictOrders }
            : {}),
        },
        result.status,
      );
    }
    return c.json(result.result, 200);
  })
  .openapi(leverageInfoRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await getPerpLeverage(user.id, c.req.valid('query')), 200);
  })
  .openapi(maxOpenRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await getPerpMaxOpen(user.id, c.req.valid('query')), 200);
  })
  .openapi(feeRateRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await getPerpFeeRate(user.id, c.req.valid('query')), 200);
  })
  .openapi(leverageRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await setPerpLeverage(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ ok: true as const }, 200);
  })
  .openapi(marginRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await adjustPerpMargin(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ ok: true as const }, 200);
  })
  .openapi(accountModeRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await switchPerpAccountMode(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ ok: true as const }, 200);
  })
  .openapi(planOrderRoute, async (c) => {
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey === 'invalid') {
      return c.json({ error: 'invalid_idempotency_key' }, 422);
    }
    const user = await ensureUser(c.get('privyDid'));
    // Same as POST /orders: the note rides beside the plan order, anchored
    // to its ledger row once placed
    const { note, ...req } = c.req.valid('json');
    const result = await placePerpPlanOrder(user.id, req, {
      idempotencyKey,
    });
    if (!result.ok) return c.json(amendErrorBody(result), result.status);
    const noteSaved = await saveNoteForPlacement(
      user.id,
      { planClientOrderId: result.result.clientOrderId },
      note,
    );
    return c.json(
      {
        ...result.result,
        ...(noteSaved !== undefined ? { noteSaved } : {}),
      },
      200,
    );
  })
  .openapi(trailOrderRoute, async (c) => {
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey === 'invalid') {
      return c.json({ error: 'invalid_idempotency_key' }, 422);
    }
    const user = await ensureUser(c.get('privyDid'));
    const result = await placePerpTrailOrder(user.id, c.req.valid('json'), {
      idempotencyKey,
    });
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.result, 200);
  })
  .openapi(planCancelRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await cancelPerpPlanOrder(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(
      result.ocoSiblingsKept
        ? { canceled: true as const, ocoSiblingsKept: result.ocoSiblingsKept }
        : { canceled: true as const },
      200,
    );
  })
  .openapi(planAmendRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await amendPerpPlanOrder(user.id, c.req.valid('json'));
    if (!result.ok) return c.json(amendErrorBody(result), result.status);
    return c.json(
      {
        amended: true as const,
        ...(result.triggerPrice !== undefined
          ? { triggerPrice: result.triggerPrice }
          : {}),
      },
      200,
    );
  })
  .openapi(planTpslAmendRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await amendPerpPlanOrderTpsl(user.id, c.req.valid('json'));
    if (!result.ok) return c.json(amendErrorBody(result), result.status);
    return c.json({ amended: true as const }, 200);
  })
  .openapi(positionTpslAmendRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await amendPerpPositionTpsl(user.id, c.req.valid('json'));
    if (!result.ok) return c.json(amendErrorBody(result), result.status);
    return c.json({ amended: true as const }, 200);
  })
  .openapi(positionTpslCancelRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await cancelPerpPositionTpsl(user.id, c.req.valid('json'));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(
      { canceled: true as const, canceledLegs: result.canceledLegs },
      200,
    );
  })
  .openapi(positionProtectionRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await setPerpPositionProtection(
      user.id,
      c.req.valid('json'),
    );
    if (!result.ok) {
      if (result.error === 'protection_stale') {
        return c.json(
          {
            error: 'protection_stale' as const,
            stale: result.stale ?? [],
            gone: result.gone ?? [],
          },
          409,
        );
      }
      return c.json({ error: result.error }, result.status);
    }
    return c.json(result.receipt, 200);
  })
  .openapi(orderProtectionRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await setPerpInflightProtection(
      user.id,
      c.req.valid('json'),
    );
    if (!result.ok) {
      if (result.error === 'protection_stale') {
        return c.json(
          {
            error: 'protection_stale' as const,
            stale: result.stale ?? [],
            gone: result.gone ?? [],
          },
          409,
        );
      }
      return c.json({ error: result.error }, result.status);
    }
    return c.json(result.receipt, 200);
  })
  .openapi(positionTpslCancelAllRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await cancelAllPerpPositionTpsl(
      user.id,
      c.req.valid('json'),
    );
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(
      {
        ok: true as const,
        items: result.items,
        ...(result.truncated ? { truncated: true as const } : {}),
      },
      200,
    );
  });
