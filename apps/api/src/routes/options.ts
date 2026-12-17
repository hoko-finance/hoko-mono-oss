import { NormalizedError } from '@hoko/exchange-adapters';
import {
  type ConflictOrderRef,
  candle,
  chartInterval,
  conflictOrderRef,
  decimal,
  exchangeId,
  instrumentMeta,
  isOptionListed,
  type MatchRejectionReason,
  type NoviceMatchRequest,
  type NoviceMatchResult,
  noviceMatchRequest,
  noviceMatchResult,
  noviceOrderRequest,
  noviceOrderResult,
  type OptionChain,
  optionCandleIntervals,
  optionCandlePriceType,
  optionChain,
  optionPanelPosition,
  optionProtectionSetConflict,
  optionProtectionSetReceipt,
  optionProtectionSetRequest,
  optionSettle,
  optionUnderlying,
  orderBook,
  positiveDecimal,
  proOrderRequest,
  proOrderScheduledResult,
  supportsOptionCandlePriceType,
  tradeAccountId,
  tradeNoteAckField,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  amendErrorBody,
  amendUpstreamErrorResponse,
} from '../lib/amend-route-error';
import { fetchRefPrices } from '../lib/conditional-orders';
import {
  cached,
  candlesCacheKey,
  candlesCacheTtlMs,
  fetchOptionCandles,
  getPublicClient,
  marketEnvTag,
  optionChainCacheKey,
} from '../lib/market';
import {
  listLocalOptionPositions,
  syncAllOptionActivity,
} from '../lib/option-activity';
import {
  decimalString as dec,
  persistMatchAudit,
  runNoviceMatch,
} from '../lib/option-match';
import {
  amendOptionOrder,
  cancelOptionOrder,
  closeOptionPosition,
  isOptionTradeExchange,
  OPTION_BOOK_DEPTH,
  optionMaxAvailable,
  optionTradingEligibility,
  placeNoviceOptionOrder,
  placeProOptionOrder,
  resolveMarketSimulated,
} from '../lib/option-order';
import { setOptionPositionProtection } from '../lib/option-protection-set';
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
 * Business error body for order/close endpoints: besides error, carries the
 * context needed on failure.
 * - ackUnknown (audit M2): the exchange-side result is unknown (timeout /
 *   network / rate limit) and the order may have been accepted; kept locally
 *   as pending and closed out by reconciliation. The frontend must say
 *   "submitted, result to be confirmed" and not steer the user to re-place
 *   immediately.
 * - canceledConflicts (audit L15): the number of the user's own opposite
 *   in-flight orders actually cancelled before a market close failed (not
 *   restored); must be reported truthfully.
 * - premium (audit M3): on price_moved, the total premium recorded on the
 *   audit card and the total premium recomputed at live prices (USD); the
 *   frontend uses them to guide re-matching.
 */
const orderError = z.object({
  error: z.string(),
  ackUnknown: z.boolean().optional(),
  canceledConflicts: z.number().int().nonnegative().optional(),
  /**
   * Per-order list of resting orders actually cancelled (always present when
   * STP clearing fails). "Protection was torn down and the order wasn't
   * placed either" must not be glossed over by generic copy — the user
   * wouldn't know their resting orders are gone.
   */
  canceledConflictOrders: z.array(conflictOrderRef).optional(),
  /**
   * Protective child orders placed on the user's behalf that block pricing
   * and were deliberately left uncancelled (explains self_cross_unresolved)
   */
  skippedProtective: z.array(conflictOrderRef).optional(),
  premium: z.object({ previous: z.string(), current: z.string() }).optional(),
});

/**
 * Business error body (with context) → route response: Fail's optional
 * fields are passed through as is
 */
function errorBody(r: {
  error: string;
  ackUnknown?: boolean;
  canceledConflicts?: number;
  canceledConflictOrders?: ConflictOrderRef[];
  skippedProtective?: ConflictOrderRef[];
  premium?: { previous: string; current: string };
}): z.infer<typeof orderError> {
  return {
    error: r.error,
    ...(r.ackUnknown ? { ackUnknown: true } : {}),
    ...(r.canceledConflicts !== undefined
      ? { canceledConflicts: r.canceledConflicts }
      : {}),
    ...(r.canceledConflictOrders?.length
      ? { canceledConflictOrders: r.canceledConflictOrders }
      : {}),
    ...(r.skippedProtective?.length
      ? { skippedProtective: r.skippedProtective }
      : {}),
    ...(r.premium ? { premium: r.premium } : {}),
  };
}

/**
 * Two meanings of 409 (frontend copy must keep them apart):
 * - `idempotency_conflict`: the same Idempotency-Key with different request
 *   content (another contract / quantity / TP/SL template…). **Not** a
 *   "duplicate order" but "this key already belongs to another order";
 * - `self_cross_unresolved`: the user asked for clearing
 *   (cancelConflicts=true) but it couldn't be fully cleared and the best ask
 *   is still the user's own resting order. The body carries the per-order
 *   list of cancelled orders (possibly empty = none cancelled) and the
 *   blocking protective orders; **this order was not placed**.
 */
/**
 * As above, for endpoints whose error body has only error (cancel/amend:
 * Fail's status union includes 409, which never actually occurs)
 */
const conflictErrorResponse = {
  description:
    '请求与既有状态冲突（本端点当前不产生，随共用的 Fail 状态联合声明）',
  content: { 'application/json': { schema: upstreamError } },
};

const conflictOrderErrorResponse = {
  description:
    '请求与既有状态冲突：idempotency_conflict（同 Idempotency-Key 换了请求内容，不是重复下单）、self_cross_unresolved（清障后仍与自家挂单交叉，本单未下单，响应体带已撤清单）',
  content: { 'application/json': { schema: orderError } },
};

/**
 * Audit M1: client idempotency key request header `Idempotency-Key`
 * (optional). The same key + same user always yields the same clientOrderId;
 * replayed requests converge on one order via the orders.clientOrderId unique
 * constraint (see executeOptionOrder in lib/option-order).
 * Charset/length are narrowed to what clientOrderId can hold (exchanges
 * restrict clOrdId characters).
 *
 * Deliberately not declared in createRoute's request.headers: that would make
 * the hono RPC client treat the header as a **required** parameter, forcing
 * every frontend call site to change (out of scope for this change).
 * So the handler reads and validates it itself, with the same semantics as
 * schema validation (invalid → rejected, not silently ignored — silently
 * ignoring would let the client believe it has idempotency protection when
 * it doesn't).
 */
const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * undefined = not sent; 'invalid' = sent but invalid (caller rejects with
 * 422)
 */
function readIdempotencyKey(c: {
  req: { header: (name: string) => string | undefined };
}): string | undefined | 'invalid' {
  const raw = c.req.header('idempotency-key');
  if (raw === undefined) return undefined;
  return idempotencyKeySchema.safeParse(raw).success ? raw : 'invalid';
}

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
 * Settlement basis: omitted means coin-margined (inverse family), compatible
 * with existing pro-mode calls
 */
const settleQuery = optionSettle.optional().default('coin');

/**
 * Market environment: 'true' = read the public data of that exchange's demo
 * environment (passed by the frontend based on the bound account of the
 * selected trading exchange; omitted = live). Market data must be from the
 * same environment as the trading account — both integrated exchanges' demo
 * environments are separate matching books (with different instrument
 * lists too), and placing a demo order off live quotes hits counter prices
 * that don't exist.
 * Which exchanges have separate environments and how to switch is decided in
 * one place, getPublicClient (→ core/market-env).
 * Query strings are strings only, hence a literal enum rather than
 * z.coerce.boolean ('false' would coerce to true).
 */
const simulatedQuery = z.enum(['true', 'false']).optional();

/**
 * Public market-data routes (expiries/chain/book/instrument) are rate
 * limited per IP (audit M-2): they're unauthenticated and the cache key is
 * composed from request params, so without a limit an anonymous script could
 * bypass the cache and hit the exchange directly.
 * The quota leaves ample headroom over frontend polling (order book every
 * 1.5~2s + several panels at once ≈ a few dozen per minute).
 */
const marketDataRateLimit = publicRateLimit({ windowMs: 60_000, max: 240 });

/**
 * Reference prices for cross-instrument trigger sources (Discussion #260):
 * the TP/SL edit dialog needs, for **non-premium** legs, exactly the numbers
 * the order / attach paths use to anchor legs, to compute "trigger price ↔
 * percentage" and to check "triggers as soon as placed" — so this reuses
 * `fetchRefPrices` directly. Both sides share one basis: the reference
 * price the user sees in the dialog comes from the same fetch the server
 * actually anchors the leg with after submit. Missing keys stay missing
 * (upstream didn't answer); the frontend marks that tier as "reference price
 * unavailable" and must not make up a number.
 */
const refPricesRoute = createRoute({
  method: 'get',
  path: '/ref-prices',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      underlying: optionUnderlying,
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description:
        '标的指数价（underlying/spot 同一个数）、永续最新价（perp）、永续标记价（perp_mark）；取不到的键缺省',
      content: {
        'application/json': {
          schema: z.object({
            underlying: decimal.optional(),
            spot: decimal.optional(),
            perp: decimal.optional(),
            perp_mark: decimal.optional(),
          }),
        },
      },
    },
  },
});

const expiriesRoute = createRoute({
  method: 'get',
  path: '/expiries',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      underlying: optionUnderlying,
      settle: settleQuery,
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description: '可选到期日（ms 时间戳），到期日映射的输入',
      content: { 'application/json': { schema: z.array(z.number()) } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const chainRoute = createRoute({
  method: 'get',
  path: '/chain',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      underlying: optionUnderlying,
      expiryTs: z.coerce.number().int().positive(),
      settle: settleQuery,
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description: '期权链（报价、IV、Greeks、流动性）— 专业版',
      content: { 'application/json': { schema: optionChain } },
    },
    422: {
      description:
        '该所不开放这个标的/本位（option_not_listed，见 schemas 的 OPTION_SETTLES_BY_EXCHANGE）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Unified option symbol: BTC-27MAR26-70000-C (coin-margined); USD-margined
 * has an underscore in the first segment, BTC_USD-… on OKX, BTC_USDC-… on
 * Deribit.
 * The length cap stops synthetic symbols from blowing up the cache key space
 * (audit M-2); the longest live one is about 26 chars, 40 leaves headroom for
 * future US-stock underlyings.
 */
const optionSymbol = z
  .string()
  .max(40)
  .regex(/^[A-Z0-9]+(_USD[A-Z]*)?-\d{2}[A-Z]{3}\d{2}-\d+(\.\d+)?-[CP]$/);

const bookRoute = createRoute({
  method: 'get',
  path: '/book',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      symbol: optionSymbol,
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description: '单一期权合约盘口（买/卖各 10 档，size 为 base 数量）',
      content: { 'application/json': { schema: orderBook } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Candles of one option contract (#1369, the pro options "K 线" tab). Same
 * contract as `/perps/candles` (ascending, `before` strictly-less, only an
 * empty array means the end, cap 300), only for option symbols on the option
 * exchanges. `priceType` defaults to `last`; `mark` exists only where
 * `OPTION_MARK_CANDLE_EXCHANGES` says (OKX) — Deribit keeps no mark-price
 * history, so it's 400 there rather than a trade-price chart labeled mark.
 */
const candlesRoute = createRoute({
  method: 'get',
  path: '/candles',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      symbol: optionSymbol,
      interval: chartInterval,
      limit: z.coerce.number().int().min(1).max(300).optional(),
      before: z.coerce.number().int().positive().optional(),
      priceType: optionCandlePriceType.optional(),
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
      description:
        '该所不做期权，或没有这种价格 / 周期的期权 K 线（Deribit 无标记价格 K 线；周期表见 optionCandleIntervals）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Trading rules for a single option contract (tickSize price step, lotSize
 * quantity step, minimum order size, contract multiplier). Order/close forms
 * must validate price and quantity against the exchange's rules rather than
 * each page guessing a step from the settlement basis — tickSz differs even
 * across contract families on the same exchange (OKX coin-margined 0.0005,
 * USD-margined separately), and guessing wrong means the exchange silently
 * adjusts the price or rejects outright.
 */
const instrumentRoute = createRoute({
  method: 'get',
  path: '/instrument',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      symbol: optionSymbol,
      simulated: simulatedQuery,
    }),
  },
  responses: {
    200: {
      description: '合约交易规则（精度、步进、最小下单量、合约乘数）',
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

/**
 * The **exchange's own** max-buy figure. Authenticated: the quota is account
 * data, and environment and account are resolved server side, not taken from
 * frontend input (the same rule as novice-match).
 *
 * `available` in the response may be absent — the exchange doesn't support
 * this capability (Deribit), or didn't answer this time. The frontend then
 * falls back to the approximation from "settlement currency balance row" and
 * **must not** treat absent as 0.
 */
const maxAvailResult = z.object({
  /**
   * Settlement-currency quota available for this contract (coin-margined
   * BTC/ETH; USD-margined that exchange's stablecoin)
   */
  available: decimal.optional(),
});

const maxAvailRoute = createRoute({
  method: 'get',
  path: '/max-avail',
  // Hits a private exchange endpoint, but the server-side 3s cache +
  // single-flight already converge it; rate limit at the polling tier
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 120, methods: ['GET'] }),
  ] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      accountId: tradeAccountId,
      symbol: optionSymbol,
    }),
  },
  responses: {
    200: {
      description:
        '该合约可用于下单的结算币额度（交易所口径）；available 缺省 = 问不出来，调用方回落',
      content: { 'application/json': { schema: maxAvailResult } },
    },
  },
});

/**
 * Whether the account can trade options (account-level gate, independent of
 * any contract, hence no symbol).
 *
 * **Always 200, always fail-open**: `eligible: false` appears only when the
 * exchange explicitly says "not activated"; anything unreadable is true (see
 * optionTradingEligibility). Callers use it to stop orders that would surely
 * fail **early**, not as a permission system.
 */
const eligibilityResult = z.object({
  /**
   * false = the exchange explicitly says option trading isn't activated for
   * this account (OKX opAuth=0)
   */
  eligible: z.boolean(),
});

const eligibilityRoute = createRoute({
  method: 'get',
  path: '/eligibility',
  // Hits a private exchange endpoint, but the server-side 60s cache +
  // single-flight already converge it; rate limit at the polling tier
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 120, methods: ['GET'] }),
  ] as const,
  request: {
    query: z.object({ exchange: exchangeId, accountId: tradeAccountId }),
  },
  responses: {
    200: {
      description:
        '该账户的期权交易资格（交易所口径）；读不到一律 eligible=true，不可当权限系统用',
      content: { 'application/json': { schema: eligibilityResult } },
    },
  },
});

const noviceMatchRoute = createRoute({
  method: 'post',
  path: '/novice-match',
  // Frontend polls every 5s + refreshes on every param change; generous
  // limit (only guards against script abuse)
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 120, methods: ['POST'] }),
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: noviceMatchRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '简版自动匹配结果（候选卡片或无匹配原因 + 调整建议）',
      content: { 'application/json': { schema: noviceMatchResult } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

const orderRoute = createRoute({
  method: 'post',
  path: '/orders',
  // Placing orders is a strong side effect; limit far stricter than polling
  // endpoints; guards against double clicks / scripted duplicate orders
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 20, methods: ['POST'] }),
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: noviceOrderRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '下单成功（简版：买方限价单，Broker Code 归因注入，模板止盈止损随单挂出）。' +
        '请求带非空 note 时回执带 noteSaved：false = 单已受理但交易理由没存上',
      content: {
        'application/json': {
          schema: noviceOrderResult.extend(tradeNoteAckField),
        },
      },
    },
    422: {
      description:
        '业务拒绝：审计过期/参数不一致（audit_expired/audit_mismatch）、审计卡已用于下单（audit_already_used，审计 M1）、报价已变动致总权利金超出确认金额（price_moved，随 premium 带新旧金额，审计 M3）、买价与自家同合约在途卖单交叉（stp_conflict，审计 R5：会触发交易所自成交保护把两边一起撤，未下单也未撤单，挡路挂单随 skippedProtective 逐单返回——先撤该卖单或改用专业版的清障下单）、未绑定可交易账户、模板不适用、余额不足、Idempotency-Key 不合法（invalid_idempotency_key）等',
      content: { 'application/json': { schema: orderError } },
    },
    409: conflictOrderErrorResponse,
    500: internalOrderErrorResponse,
    501: {
      description: '交易所暂未支持下单（已接入 OKX / Deribit）',
      content: { 'application/json': { schema: orderError } },
    },
    502: {
      description:
        '上游交易所不可用；ackUnknown=true 时为「已受理但结果未知」（超时/网络），单已按 pending 留待对账，不要直接重下',
      content: { 'application/json': { schema: orderError } },
    },
  },
});

/**
 * Current positions result: same basis as open orders (local snapshot +
 * syncedAt freshness marker)
 */
const optionPositionsResult = z.object({
  // Position rows carry the protection tri-state and coverage detail (computed
  // in base qty; "张" (contracts) only converted on output)
  positions: z.array(optionPanelPosition),
  simulated: z.boolean().optional(),
  syncedAt: z.number().optional(),
  syncError: z.string().optional(),
  /** Same as above (see openOrdersResult.syncErrorDetail) */
  syncErrorDetail: z.string().optional(),
  error: z.string().optional(),
});

const positionsRoute = createRoute({
  method: 'get',
  path: '/positions',
  // Same tier as open-orders: local read, limit only guards against script
  // abuse
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 120, methods: ['GET'] }),
  ] as const,
  // Same as open-orders: positions span exchanges and don't change with the
  // page's selected trading exchange
  responses: {
    200: {
      description:
        '当前期权仓位（读本地快照，跨全部活跃账户，经手动/定时同步与交易所对账）',
      content: { 'application/json': { schema: optionPositionsResult } },
    },
    409: conflictErrorResponse,
    500: internalErrorResponse,
  },
});

/**
 * Manual sync result: success returns the sync time; business failures (not
 * bound / Key invalid) come back with 200 and a reason code
 */
const syncResult = z.object({
  syncedAt: z.number().optional(),
  simulated: z.boolean().optional(),
  error: z.string().optional(),
  /** Deterministic failure subcode (see openOrdersResult.syncErrorDetail) */
  errorDetail: z.string().optional(),
});

const syncRoute = createRoute({
  method: 'post',
  path: '/sync',
  // Manual sync hits the exchange (one request each for orders and
  // positions); limit tighter than polling, looser than placing orders
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 30, methods: ['POST'] }),
  ] as const,
  // No input: one sync covers all the user's syncable accounts (the panel is
  // a cross-exchange view; the button doesn't pick an exchange)
  responses: {
    200: {
      description:
        '同步完成（全部可同步账户的本地委托/仓位已与交易所对账；error 有值时未同步成功）',
      content: { 'application/json': { schema: syncResult } },
    },
    409: conflictErrorResponse,
    500: internalErrorResponse,
  },
});

/**
 * Cancel target identified by the exchange-side ordId (panel rows come from
 * open-orders and naturally hold that id)
 */
const cancelOrderRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: optionSymbol,
  orderId: z.string().min(1).max(64),
});

const cancelOrderRoute = createRoute({
  method: 'post',
  path: '/orders/cancel',
  // Same tier as placing orders: strong side effect, guards against double
  // clicks / script abuse
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 20, methods: ['POST'] }),
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: cancelOrderRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '撤单成功（交易所已受理撤销，本地订单状态同步为已撤销）',
      content: {
        'application/json': { schema: z.object({ canceled: z.literal(true) }) },
      },
    },
    422: {
      description: '业务拒绝：委托已成交/已撤销/不存在、未绑定可交易账户等',
      content: { 'application/json': { schema: upstreamError } },
    },
    409: conflictErrorResponse,
    500: internalErrorResponse,
    501: {
      description: '交易所暂未支持撤单（已接入 OKX / Deribit）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: {
      description: '上游交易所不可用',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Amend target uses the same basis as cancel (exchange-side ordId); at least
 * one of newPrice/newQuantity.
 * newQuantity is in base (same unit as the panel row's quantity); base →
 * contracts conversion happens in the adapter.
 */
const amendOrderRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: optionSymbol,
    orderId: z.string().min(1).max(64),
    // Audit L3: the inline regex had no digit cap, so '9'.repeat(400)
    // overflowed to Infinity via Number() and still passed > 0. Now uses
    // @hoko/schemas' positiveDecimal (max(64) + finite + > 0), consistent
    // with other inputs
    newPrice: positiveDecimal.optional(),
    newQuantity: positiveDecimal.optional(),
  })
  .refine((v) => v.newPrice !== undefined || v.newQuantity !== undefined, {
    message: 'newPrice or newQuantity required',
  });

const amendOrderRoute = createRoute({
  method: 'post',
  path: '/orders/amend',
  // Same tier as place/cancel: strong side effect, guards against double
  // clicks / script abuse
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 20, methods: ['POST'] }),
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: amendOrderRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description: '改单成功（交易所已受理，改后挂单以下一轮委托轮询为准）',
      content: {
        'application/json': { schema: z.object({ amended: z.literal(true) }) },
      },
    },
    422: {
      description:
        '业务拒绝：委托已成交/已撤销/不存在、价格超限、数量不合网格、与当前委托完全相同（no_changes，审计 T5：口径同永续改单）、未绑定可交易账户等',
      content: { 'application/json': { schema: upstreamError } },
    },
    409: conflictErrorResponse,
    500: internalErrorResponse,
    501: {
      description: '交易所暂未支持改单（已接入 OKX / Deribit）',
      content: { 'application/json': { schema: upstreamError } },
    },
    502: amendUpstreamErrorResponse(orderError),
  },
});

/**
 * Close request: positionSide is the position direction (the server places
 * on the opposite side). Quantity is in base from the position snapshot;
 * contracts is only for acks/logs. marginMode passes through the position
 * row's tdMode. For a partial close, send baseQty/contracts below the
 * position size. All these fields are only the client's view: before
 * placing, the server checks the live exchange position and clamps the
 * quantity (no matching position → 422 no_position), and any excess over
 * the closable amount never becomes a reverse open (see
 * closeOptionPosition).
 */
const closePositionRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: optionSymbol,
  positionSide: z.enum(['long', 'short']),
  // Audit L3: same as amend — the inline regex had no digit cap, so a huge
  // string overflowed to Infinity via Number(); unified on positiveDecimal
  // (max(64) + finite + > 0)
  baseQty: positiveDecimal,
  /**
   * Audit L24: the server no longer trusts this field (ack contract counts
   * are always computed from the live position row); kept for compatibility
   * only
   */
  contracts: positiveDecimal.optional(),
  marginMode: z.enum(['cross', 'isolated']).optional(),
  /**
   * Custom close price (same basis as exchange quotes); defaults to the
   * counter price. Ignored when execution=market
   */
  price: positiveDecimal.optional(),
  /**
   * limit (default): resting limit order, shown in open orders, cancellable
   * and amendable;
   * market: an IOC order sweeping the book, filled immediately with the
   * unfilled remainder auto-cancelled (OKX options have no market main
   * order).
   */
  execution: z.enum(['limit', 'market']).optional(),
});

const closePositionRoute = createRoute({
  method: 'post',
  path: '/positions/close',
  // Same tier as place/cancel: strong side effect, guards against double
  // clicks / script abuse
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 20, methods: ['POST'] }),
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: closePositionRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '平仓单已受理（限价：持仓反向侧限价单，出现在当前委托、可撤可改；市价：吃穿盘口的 IOC 单，未成交部分自动撤销，回执带终态回查的实际成交量 filledQuantity/avgFillPrice——受理成功不等于平仓成交）。限价与市价都会先撤同合约的本人反向在途委托以避免自成交（审计 R5），撤了几笔随回执 canceledConflicts 告知',
      content: { 'application/json': { schema: noviceOrderResult } },
    },
    422: {
      description:
        '业务拒绝：无对应持仓（no_position）、可平数量被在途平仓委托占满（no_closable_quantity）、盘口无对手价、对手价落在交易所限价带外（price_band_blocked：此刻没有既合法又能成交的价）、未绑定可交易账户、Idempotency-Key 不合法（invalid_idempotency_key）等；市价路径失败时随 canceledConflicts 告知已为避免自成交而撤销的反向挂单笔数（审计 L15）',
      content: { 'application/json': { schema: orderError } },
    },
    409: conflictOrderErrorResponse,
    500: internalOrderErrorResponse,
    501: {
      description: '交易所暂未支持平仓（已接入 OKX / Deribit）',
      content: { 'application/json': { schema: orderError } },
    },
    502: {
      description:
        '上游交易所不可用（同带 canceledConflicts）；ackUnknown=true 时为「已受理但结果未知」，单已按 pending 留待对账',
      content: { 'application/json': { schema: orderError } },
    },
  },
});

const proOrderRoute = createRoute({
  method: 'post',
  path: '/pro-orders',
  // Same tier as simple-mode orders: strong side effect, guards against
  // double clicks / scripted duplicate orders
  middleware: [
    requireAuth,
    rateLimit({ windowMs: 60_000, max: 20, methods: ['POST'] }),
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: proOrderRequest } } },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '下单成功（专业版：买方限价单，合约经链上校验，Broker Code 归因注入，模板止盈止损随单挂出）；设置入场触发价时为「到价才发」受理回执（scheduled）',
      content: {
        'application/json': {
          schema: z.union([
            noviceOrderResult.extend(tradeNoteAckField),
            proOrderScheduledResult.extend(tradeNoteAckField),
          ]),
        },
      },
    },
    422: {
      description:
        '业务拒绝：合约不存在/已到期、未绑定可交易账户、模板不适用、余额不足、Idempotency-Key 不合法（invalid_idempotency_key）、priceOption=custom 但缺 customPrice（custom_price_required，入场触发单同样先校验，审计 E3）等',
      content: { 'application/json': { schema: orderError } },
    },
    409: conflictOrderErrorResponse,
    500: internalOrderErrorResponse,
    501: {
      description: '交易所暂未支持下单（已接入 OKX / Deribit）',
      content: { 'application/json': { schema: orderError } },
    },
    502: {
      description:
        '上游交易所不可用；ackUnknown=true 时为「已受理但结果未知」，单已按 pending 留待对账，不要直接重下',
      content: { 'application/json': { schema: orderError } },
    },
  },
});

/**
 * Adjustment suggestions when nothing matches (server's view, returned with
 * the audit; the frontend combines them with local state — input unit,
 * available expiry list — into clickable actions, and re-matches only after
 * user confirmation).
 */
function matchSuggestions(
  req: NoviceMatchRequest,
  reason: MatchRejectionReason,
  minBudgetUsd?: number,
) {
  const suggestions: {
    kind:
      | 'increase_budget'
      | 'change_expiry'
      | 'change_tier'
      | 'switch_exchange';
    label: string;
  }[] = [];
  if (reason === 'BUDGET_BELOW_MIN_SIZE' && minBudgetUsd !== undefined) {
    suggestions.push({
      kind: 'increase_budget',
      label: `把投入金额提高到 $${minBudgetUsd}（最小一手）`,
    });
  }
  if (req.tier !== 'steady') {
    suggestions.push({
      kind: 'change_tier',
      label: '切换「稳健档」（平值合约点差更低）',
    });
  }
  suggestions.push(
    { kind: 'change_expiry', label: '换更远的到期日再试（流动性更好）' },
    { kind: 'switch_exchange', label: '换另一家交易所试试' },
  );
  return suggestions;
}

function upstreamMessage(e: unknown): string {
  return e instanceof NormalizedError ? e.message : 'exchange upstream error';
}

/**
 * Audit L4: internal marker for a nonexistent contract — uses the exception
 * path to skip cached's write (misses aren't cached)
 */
class InstrumentNotFound extends Error {}

/**
 * The option position **protection set editor** (#1492): changes the
 * position's TP / SL legs to the target shape in one go — add, change,
 * remove — as one position-level group, under the close lock, with per-item
 * acks. Platform carrier only. Order-scoped legs the request names are
 * adopted into the position set (their order leaves template propagation).
 *
 * PUT: replaying the same `idempotencyKey` returns the previous ack without
 * writing again.
 */
const positionProtectionRoute = createRoute({
  method: 'put',
  path: '/positions/protection',
  description:
    '只删腿（`legs` 为空）时 `breakeven` 被忽略：兜底按剩余各腿自己的保本重算（#1548），不会按这个值关掉剩余止损的保本；回执的 `targetCarrier` 此时没有意义（#1596）',
  middleware: [
    requireAuth,
    // PUT, not POST: a limiter declared for POST lets this method through
    // untouched (methods filter, middleware/rate-limit.ts)
    rateLimit({ windowMs: 60_000, max: 20, methods: ['PUT'] }),
  ] as const,
  request: {
    body: {
      content: { 'application/json': { schema: optionProtectionSetRequest } },
    },
  },
  responses: {
    400: validationErrorResponse,
    200: {
      description:
        '编排已执行；`ok:false` 时逐条看 items（已成功的保留，失败后撤销步不执行）',
      content: { 'application/json': { schema: optionProtectionSetReceipt } },
    },
    409: {
      description:
        'protection_stale（点名的腿别处改过 / 已不在 / 撤销的腿已触发，刷新后重做）、close_in_progress、idempotency_conflict、lock_lost',
      content: {
        'application/json': {
          schema: z.union([optionProtectionSetConflict, upstreamError]),
        },
      },
    },
    422: {
      description:
        '业务拒绝：position_gone、short_position_unsupported、leg_not_adoptable（点名的腿在途 / 未激活 / 开仓单仍在成交）、trigger_source_not_amendable、leg_kind_not_amendable、qty_exceeds_position、qty_off_grid、qty_below_min_size、duplicate_leg_price、mixed_trigger_sources、breakeven_*、trigger_price_crossed、hard_stop_crossed 等',
      content: { 'application/json': { schema: upstreamError } },
    },
    500: internalErrorResponse,
    501: {
      description: '该交易所期权交易尚未接入',
      content: { 'application/json': { schema: upstreamError } },
    },
    503: {
      description:
        '读不到仓位 / 触发价源的现价（trigger_reference_unavailable）/ 锁服务不可用（可重试）',
      content: { 'application/json': { schema: upstreamError } },
    },
  },
});

/**
 * Field vocabulary for option routes: zod issue path segment → a name users
 * understand.
 * Only fields **actually reachable from frontend forms**; whether internal
 * fields are translated doesn't affect users fixing their input.
 */
const FIELD_LABEL: Record<string, string> = {
  exchange: '交易所',
  underlying: '标的',
  settle: '本位',
  expiryTs: '到期日',
  symbol: '合约',
  quantity: '数量',
  priceOption: '委托价模式',
  customPrice: '自定义委托价',
  orderType: '委托类型',
  timeInForce: '有效期类型',
  ttlMinutes: '有效期',
  templateId: '止盈止损模板',
  entryTrigger: '入场触发',
  closeAt: '定时平仓时间',
  cancelConflicts: '先撤再下',
  // Sub-fields of entryTrigger (plan order)
  source: '触发价格源',
  price: '触发价',
  execution: '触发后执行方式',
  // Attached / added-later TP/SL
  takeProfit: '止盈',
  stopLoss: '止损',
  legs: '保护腿',
  rules: '规则',
  optionRules: '规则',
  triggerPrice: '触发价',
  orderPrice: '委托价',
  leg: '腿',
  // Position protection set (#1492)
  qty: '数量',
  trigger: '触发价',
  callback: '回撤幅度',
  exec: '执行方式',
  src: '触发价格源',
  remove: '删除的腿',
};

/**
 * Market-data endpoints (expiries/chain) are public data, unauthenticated;
 * placing orders and matching require login
 */
const router = new OpenAPIHono<AuthEnv>({
  // Validation failures return `{error:'validation_failed', message}` —
  // without this hook the framework's raw ZodError body comes back, the
  // frontend reads it as a reject code and prints "交易所暂时不可用
  // （[object Object]）" (Exchange temporarily unavailable) (#317). Reasons
  // and boundaries in lib/validation-error.ts
  defaultHook: validationDefaultHook(FIELD_LABEL),
});

export const optionsRoutes = router
  .openapi(refPricesRoute, async (c) => {
    const { exchange, underlying, ...q } = c.req.valid('query');
    const simulated = q.simulated === 'true';
    const prices = await fetchRefPrices(
      exchange,
      simulated,
      underlying,
      new Set(['underlying', 'perp', 'perp_mark']),
    );
    return c.json(prices, 200);
  })
  .openapi(expiriesRoute, async (c) => {
    const { exchange, underlying, settle, ...q } = c.req.valid('query');
    const simulated = q.simulated === 'true';
    try {
      const expiries = await cached(
        `opt:expiries:${exchange}${marketEnvTag(exchange, simulated)}:${underlying}:${settle}`,
        60_000,
        () =>
          getPublicClient(exchange, { simulated }).getOptionExpiries(
            underlying,
            settle,
          ),
      );
      return c.json(expiries, 200);
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(chainRoute, async (c) => {
    const { exchange, underlying, expiryTs, settle, ...q } =
      c.req.valid('query');
    const simulated = q.simulated === 'true';
    // Combinations outside the list (OKX SOL, Deribit SOL coin-margined) are
    // stopped here: let through, OKX would build a `SOL-USD` family and hit
    // 51000, reported as 502 "upstream unavailable" — calling "no such
    // product" "the exchange is down"
    if (!isOptionListed(exchange, underlying, settle)) {
      return c.json({ error: 'option_not_listed' }, 422);
    }
    try {
      const chain = await cached(
        optionChainCacheKey(exchange, simulated, underlying, settle, expiryTs),
        3_000,
        () =>
          getPublicClient(exchange, { simulated }).getOptionChain(
            underlying,
            expiryTs,
            settle,
          ),
      );
      return c.json(chain, 200);
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(bookRoute, async (c) => {
    const { exchange, symbol, ...q } = c.req.valid('query');
    const simulated = q.simulated === 'true';
    try {
      // Shares the cache key with the executable book used for order/close
      // pricing (lib/option-order execBook)
      const book = await cached(
        `opt:book:${exchange}${marketEnvTag(exchange, simulated)}:${symbol}`,
        1_500,
        () =>
          getPublicClient(exchange, { simulated }).getOrderBook(
            { exchange, marketType: 'option', symbol },
            OPTION_BOOK_DEPTH,
          ),
      );
      return c.json(book, 200);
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
    if (!isOptionTradeExchange(exchange)) {
      return c.json({ error: 'option_exchange_unsupported' }, 400);
    }
    if (!supportsOptionCandlePriceType(exchange, priceType)) {
      return c.json({ error: 'candle_price_type_unsupported' }, 400);
    }
    // Each exchange documents a fixed interval set per price basis (no
    // endpoint lists them); outside it, 400 here rather than an upstream
    // error dressed as 502
    if (!optionCandleIntervals(exchange, priceType).includes(interval)) {
      return c.json({ error: 'candle_interval_unsupported' }, 400);
    }
    const simulated = sim === 'true';
    const count = limit ?? 300;
    try {
      const rows = await cached(
        candlesCacheKey({
          marketType: 'option',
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
          fetchOptionCandles(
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
  .openapi(instrumentRoute, async (c) => {
    const { exchange, symbol, ...q } = c.req.valid('query');
    const simulated = q.simulated === 'true';
    try {
      // The adapter already caches the whole list per contract family; this
      // adds an in-process cache so "one lookup per close dialog opened"
      // doesn't go through the adapter's search every time.
      // Audit L4: only hits are cached. The symbol can be synthesized (any
      // strike combination within the regex); caching "not found" nulls for
      // 60s too would hand anonymous requests the cheapest channel to fill
      // the 2000-entry in-process cache shared with order pricing (opt:book
      // TTL is only 1.5s, so it gets evicted first). A miss returns 404
      // directly without caching.
      const meta = await cached(
        `opt:inst:${exchange}${marketEnvTag(exchange, simulated)}:${symbol}`,
        60_000,
        async () => {
          const found = (
            await getPublicClient(exchange, { simulated }).getInstruments(
              'option',
            )
          ).find((i) => i.ref.symbol === symbol);
          // Throw rather than return null: cached only writes when fn
          // returns successfully
          if (!found) throw new InstrumentNotFound();
          return found;
        },
      );
      return c.json(meta, 200);
    } catch (e) {
      if (e instanceof InstrumentNotFound) {
        return c.json({ error: 'contract_not_found' }, 404);
      }
      return c.json({ error: upstreamMessage(e) }, 502);
    }
  })
  .openapi(maxAvailRoute, async (c) => {
    // Implemented in lib/option-order.ts: resolve account → adapter
    // capability probe → exchange-basis quota.
    // Fail-soft throughout (see optionMaxAvailable's comment), so 200 is the
    // only exit here.
    const { exchange, accountId, symbol } = c.req.valid('query');
    // Exchanges without the private option path (binance/bybit/…) share the
    // "couldn't ask" exit: the frontend can't place orders there anyway, and
    // falling back to the balance row is harmless and consistent
    if (!isOptionTradeExchange(exchange)) return c.json({}, 200);
    const user = await ensureUser(c.get('privyDid'));
    const r = await optionMaxAvailable(user.id, exchange, accountId, symbol);
    return c.json(r ?? {}, 200);
  })
  .openapi(eligibilityRoute, async (c) => {
    // Implemented in lib/option-order.ts, fail-open throughout, so 200 is the
    // only exit here
    const { exchange, accountId } = c.req.valid('query');
    // Exchanges without the private option path: the frontend can't place
    // orders there anyway; same exit as "couldn't ask"
    if (!isOptionTradeExchange(exchange))
      return c.json({ eligible: true }, 200);
    const user = await ensureUser(c.get('privyDid'));
    return c.json(
      await optionTradingEligibility(user.id, exchange, accountId),
      200,
    );
  })
  .openapi(noviceMatchRoute, async (c) => {
    // The pipeline lives in lib/option-match.ts (liquidity filter → delta
    // tier filter → budget feasibility → scoring tiebreak), with the whole
    // process persisted to option_match_records; no automatic downgrade on
    // no match — clickable adjustment suggestions are returned by reason.
    // The breakeven check is a "strong hint": breakevenMovePct and implied
    // expected volatility both come back with the card for the frontend to
    // compare.
    const req = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    // The chain used for matching must come from the same environment the
    // user trades on at this exchange: a card matched on live quotes for a
    // demo account wouldn't line up with test order-book pricing at order
    // time (this endpoint is authenticated; environment is resolved server
    // side, not taken from frontend input)
    const simulated = await resolveMarketSimulated(
      user.id,
      req.exchange,
      req.accountId,
    );
    let chain: OptionChain;
    try {
      // Shares the cache key with GET /chain: polling match requests
      // converge into low-frequency exchange requests
      chain = await cached(
        optionChainCacheKey(
          req.exchange,
          simulated,
          req.underlying,
          req.settle,
          req.expiryTs,
        ),
        3_000,
        () =>
          getPublicClient(req.exchange, { simulated }).getOptionChain(
            req.underlying,
            req.expiryTs,
            req.settle,
          ),
      );
    } catch (e) {
      return c.json({ error: upstreamMessage(e) }, 502);
    }

    const comp = runNoviceMatch(chain, req);
    // Audit R4-10: cards are taken from **the copy persisted in the audit**
    // (when an old audit is reused within the window, the old cards), always
    // identical to the order path's source of truth; comp.cards is used only
    // for persistence / dedupe decisions
    const { auditId, cards } = await persistMatchAudit(user.id, req, comp);
    const shared = {
      spot: comp.spot > 0 ? dec(comp.spot, 2) : undefined,
      impliedExpectedMovePct:
        comp.impliedExpectedMovePct !== undefined
          ? dec(comp.impliedExpectedMovePct, 4)
          : undefined,
      auditId,
    };
    const result: NoviceMatchResult = comp.rejection
      ? {
          matched: false,
          ...shared,
          reason: comp.rejection.reason,
          minBudget:
            comp.rejection.minBudgetUsd !== undefined
              ? dec(comp.rejection.minBudgetUsd, 0)
              : undefined,
          suggestions: matchSuggestions(
            req,
            comp.rejection.reason,
            comp.rejection.minBudgetUsd,
          ),
        }
      : {
          matched: true,
          ...shared,
          spot: dec(comp.spot, 2),
          cards,
        };
    return c.json(result, 200);
  })
  .openapi(orderRoute, async (c) => {
    // Orchestrated in lib/option-order.ts: audit validation → account
    // credentials → order book pricing (simple mode defaults to best ask,
    // what you see is what you pay; see the basis-alignment item in the
    // internal TODO log) → template TP/SL conversion → persist → submit.
    // ask_chase price chasing and ttl expiry cancel are persisted with the
    // order first, consumed once engine is wired in.
    // The trade reason is not part of the order (#1981): off the body before
    // placing (never in the idempotency digest), stored once accepted
    const { note, ...req } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    // Audit M1: optional Idempotency-Key passed through; replayed requests
    // converge on one order
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey === 'invalid') {
      return c.json({ error: 'invalid_idempotency_key' }, 422);
    }
    const r = await placeNoviceOptionOrder(user.id, req, { idempotencyKey });
    if (!r.ok) return c.json(errorBody(r), r.status);
    const noteSaved = await saveNoteForPlacement(
      user.id,
      { orderId: r.result.orderId },
      note,
    );
    return c.json(
      { ...r.result, ...(noteSaved !== undefined ? { noteSaved } : {}) },
      200,
    );
  })
  .openapi(positionsRoute, async (c) => {
    // Orchestrated in lib/option-activity.ts: reads the local position
    // snapshot; staleness triggers a background sync, as above
    const user = await ensureUser(c.get('privyDid'));
    const result = await listLocalOptionPositions(user.id);
    return c.json(result, 200);
  })
  .openapi(syncRoute, async (c) => {
    // Manual sync (the panel's "同步" (Sync) button): force bypasses
    // throttling and reconciles all syncable accounts with the exchange
    // immediately. Business failures come back with 200 and a reason code;
    // a credential decrypt failure is a server fault and reports 500
    const user = await ensureUser(c.get('privyDid'));
    const result = await syncAllOptionActivity(user.id);
    if (result.error === 'internal_error') {
      return c.json({ error: 'internal_error' }, 500);
    }
    return c.json(result, 200);
  })
  .openapi(cancelOrderRoute, async (c) => {
    // Orchestrated in lib/option-order.ts: resolve account credentials →
    // exchange cancel → sync final state to the local orders table.
    // "Order no longer in flight" returns order_gone, so the frontend
    // refreshes the list instead of showing an error
    const req = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await cancelOptionOrder(user.id, req);
    if (!r.ok) return c.json({ error: r.error }, r.status);
    return c.json({ canceled: true as const }, 200);
  })
  .openapi(amendOrderRoute, async (c) => {
    // Orchestrated in lib/option-order.ts: resolve account credentials →
    // exchange amend → sync the new price to the local orders table.
    // "Order no longer in flight" returns order_gone, so the frontend
    // refreshes the list instead of showing an error
    const req = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await amendOptionOrder(user.id, req);
    if (!r.ok) return c.json(amendErrorBody(r), r.status);
    return c.json({ amended: true as const }, 200);
  })
  .openapi(closePositionRoute, async (c) => {
    // Orchestrated in lib/option-order.ts: pricing (custom price / counter
    // price / market sweeping the book) → the reverse order is submitted via
    // the shared execution chain. Whether it fills is up to open-orders /
    // positions polling; this endpoint only guarantees "the close order was
    // accepted"
    const req = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    // Audit M1: same as placing orders, optional Idempotency-Key passed
    // through
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey === 'invalid') {
      return c.json({ error: 'invalid_idempotency_key' }, 422);
    }
    const r = await closeOptionPosition(user.id, req, { idempotencyKey });
    // Audit L15: the failure response carries the count of conflicting
    // resting orders already cancelled (passed through by errorBody)
    if (!r.ok) return c.json(errorBody(r), r.status);
    return c.json(r.result, 200);
  })
  .openapi(proOrderRoute, async (c) => {
    // Orchestrated in lib/option-order.ts: validate contract on the chain →
    // account credentials → pricing (ask/bid book, mark = chain mark price,
    // custom limit) → template TP/SL conversion → persist → submit.
    // With an entry trigger price set, nothing is placed immediately: a
    // conditional order is persisted (engine places it when price is hit)
    // and the ack carries scheduled
    const { note, ...req } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    // Audit M1: same as simple-mode orders, optional Idempotency-Key passed
    // through
    const idempotencyKey = readIdempotencyKey(c);
    if (idempotencyKey === 'invalid') {
      return c.json({ error: 'invalid_idempotency_key' }, 422);
    }
    const r = await placeProOptionOrder(user.id, req, { idempotencyKey });
    if (!r.ok) return c.json(errorBody(r), r.status);
    // A scheduled entry (entry trigger) has no order row yet — engine places
    // it on trigger — so a note sent with it has nothing to anchor to:
    // noteSaved=false, and the user adds it on the order once it's placed
    const noteSaved = await saveNoteForPlacement(
      user.id,
      'scheduled' in r
        ? { none: 'scheduled_entry' }
        : { orderId: r.result.orderId },
      note,
    );
    const ack = noteSaved !== undefined ? { noteSaved } : {};
    return c.json(
      'scheduled' in r ? { ...r.scheduled, ...ack } : { ...r.result, ...ack },
      200,
    );
  })
  .openapi(positionProtectionRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await setOptionPositionProtection(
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
  });
