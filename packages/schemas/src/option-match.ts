import { z } from 'zod';
import {
  CONDITIONAL_LIMIT_TTL_MINUTES,
  decimal,
  positiveDecimal,
  timestampMs,
} from './common';
import {
  exchangeId,
  instrumentRef,
  optionSettle,
  optionUnderlying,
  tradeAccountId,
} from './exchange';
import { orderStatus } from './order';
import { storedOptionStrategy, templateMode } from './tpsl-template';
import { tradeNoteOrderField } from './trade-note';

/**
 * Simple-mode automatic contract matching (PRD P0): expiry mapping →
 * liquidity filter → delta tier screening → scoring tiebreak
 */

/** Three style tiers: steady / balanced / aggressive */
export const styleTier = z.enum(['steady', 'balanced', 'aggressive']);
export type StyleTier = z.infer<typeof styleTier>;

/** Target delta range per tier */
export const DELTA_RANGE_BY_TIER: Record<
  StyleTier,
  { min: string; max: string }
> = {
  steady: { min: '0.45', max: '0.55' },
  balanced: { min: '0.30', max: '0.45' },
  aggressive: { min: '0.20', max: '0.30' },
};

/**
 * Expiry choices; "今天" (Today) is shown only when more than 4 hours remain
 * before the same-day expiry
 */
export const expiryChoice = z.enum([
  'today',
  '1d',
  '2d',
  '3d',
  '4d',
  '5d',
  '7d',
]);
export type ExpiryChoice = z.infer<typeof expiryChoice>;

/**
 * Default tier floats with expiry: today/1d → steady; 2d–7d → balanced;
 * aggressive is never the default
 */
export const DEFAULT_TIER_BY_EXPIRY: Record<ExpiryChoice, StyleTier> = {
  today: 'steady',
  '1d': 'steady',
  '2d': 'balanced',
  '3d': 'balanced',
  '4d': 'balanced',
  '5d': 'balanced',
  '7d': 'balanced',
};

export const noviceMatchRequest = z.object({
  // Matching stays within the chosen exchange; no cross-exchange auto-pick
  exchange: exchangeId,
  accountId: tradeAccountId,
  underlying: optionUnderlying,
  /**
   * Settlement (derived from the frontend's budget unit): two independent
   * contract families with different expiries and quote bases
   */
  settle: optionSettle,
  direction: z.enum(['up', 'down']), // bullish → call; bearish → put
  /**
   * Real expiry (ms): the frontend picks from GET /options/expiries' quick
   * options (not limited to 7 days — weekly/monthly contracts beyond the
   * dailies often have better liquidity); the server fetches the chain by it
   * and checks it's still tradable.
   */
  expiryTs: timestampMs,
  tier: styleTier,
  /**
   * Budget + currency: for coin, the server converts to USD at the chain's
   * current price before the pipeline. Conversion is on the server to keep
   * request parameters stable (if the frontend converted, every quote tick
   * would change the request body under coin-margined settlement, breaking
   * polling caches and audit dedup entirely).
   */
  // Positive + finite constraint (audit L-3): unconstrained, a huge string
  // overflows to Infinity via Number(), and matching's
  // qty = floor(Infinity / …) would produce a match card with quantity
  // "Infinity"
  budget: positiveDecimal,
  budgetCcy: z.enum(['usd', 'coin']),
});
export type NoviceMatchRequest = z.infer<typeof noviceMatchRequest>;

/**
 * No-match reason categories (the system doesn't auto-downgrade; it offers
 * clickable adjustment suggestions by reason)
 */
export const matchRejectionReason = z.enum([
  'BUDGET_BELOW_MIN_SIZE', // budget can't buy the minimum lot
  'LIQUIDITY_FILTER_FAILED', // spread/depth/freshness/open interest failed
  // After liquidity filtering, no contract within the tier's delta range
  // (incl. tolerance band)
  'TIER_FILTER_FAILED',
  'BREAKEVEN_CHECK_FAILED', // breakeven move > ~1.5× implied expected move
  'NO_EXPIRY_AVAILABLE', // no tradable contracts left at the chosen expiry
]);
export type MatchRejectionReason = z.infer<typeof matchRejectionReason>;

/** Match result card (money fields in USD unless noted) */
export const noviceMatchCard = z.object({
  ref: instrumentRef,
  strike: decimal,
  expiryTs: timestampMs,
  delta: decimal, // absolute value
  spreadPct: decimal,
  openInterest: decimal,
  quantity: decimal, // contracts buyable
  baseQty: decimal, // underlying coins (quantity × contractMultiplier)
  unitPremium: decimal, // premium per contract (fillable now at best ask)
  estPremium: decimal, // total premium
  // Fee est. (conservative tier: 0.03% of notional, capped at 12.5% of
  // premium)
  feeEst: decimal,
  maxLoss: decimal, // = total premium (the buyer's max loss)
  /**
   * Leverage = notional ÷ premium (same basis as the OKX app, but using the
   * best ask actually paid rather than mark price)
   */
  leverage: decimal,
  /**
   * Lambda (Ω) = |delta| × leverage: % instant change in option value per 1%
   * move in the underlying
   */
  lambda: decimal,
  breakevenPrice: decimal,
  breakevenMovePct: decimal, // move to break even (signed: negative for put)
  riskLevel: z.enum(['low', 'medium', 'high']),
  // One line of "why this contract" (key grounds: delta, spread, open
  // interest, …)
  rationale: z.string(),
});
export type NoviceMatchCard = z.infer<typeof noviceMatchCard>;

export const noviceMatchResult = z.discriminatedUnion('matched', [
  z.object({
    matched: z.literal(true),
    spot: decimal, // chain underlying spot price (basis of this match)
    /**
     * Implied expected move % (ATM straddle approximation), presented against
     * breakevenMovePct
     */
    impliedExpectedMovePct: decimal.optional(),
    /**
     * [0] is the best recommendation, followed by alternatives closer to ATM /
     * further OTM (at most 3)
     */
    cards: z.array(noviceMatchCard).min(1).max(3),
    auditId: z.uuid(),
  }),
  z.object({
    matched: z.literal(false),
    spot: decimal.optional(),
    impliedExpectedMovePct: decimal.optional(),
    reason: matchRejectionReason,
    /**
     * For BUDGET_BELOW_MIN_SIZE: USD needed for the minimum lot (rounded up)
     */
    minBudget: decimal.optional(),
    /**
     * Clickable adjustment suggestions (re-match after the user actively
     * confirms; the system must never silently change parameters)
     */
    suggestions: z.array(
      z.object({
        kind: z.enum([
          'increase_budget',
          'change_expiry',
          'change_tier',
          'switch_exchange',
        ]),
        label: z.string(),
      }),
    ),
    auditId: z.uuid(),
  }),
]);
export type NoviceMatchResult = z.infer<typeof noviceMatchResult>;

/**
 * Order price options: best bid by default; chasing at the best ask is
 * implemented by engine
 */
export const novicePriceOption = z.enum(['ask_chase', 'best', 'bid', 'custom']);

/**
 * Audit E3: priceOption=custom ⇒ customPrice is required and > 0.
 * When omitted, the server could only make up a price (or place at price 0),
 * so it must be rejected at the schema layer; api's custom_price_required
 * fallback is only a second gate.
 */
const customPriceFilled = (req: {
  priceOption?: string | undefined;
  customPrice?: string | undefined;
}) => {
  // priceOption is optional in pro mode (forbidden for the market tab / plan
  // orders with market execution) — with no price mode chosen this refine is
  // moot, and priceOptionRequired below takes over
  if (req.priceOption !== 'custom') return true;
  const n = Number(req.customPrice);
  return req.customPrice !== undefined && Number.isFinite(n) && n > 0;
};
const customPriceIssue = {
  message: '选择自定义价格时需填写大于 0 的委托价',
  path: ['customPrice'],
};

export const noviceOrderRequest = z
  .object({
    match: noviceMatchRequest,
    auditId: z.uuid(), // links the match audit record (replay/complaints)
    /**
     * Symbol of the candidate card the user confirmed: must be one of the
     * cards that audit record returned (may be other than the top
     * recommendation)
     */
    symbol: z.string(),
    priceOption: novicePriceOption,
    /**
     * Same basis as /options/book quotes: coin ratio for coin-margined
     * (0.0155), absolute USD price for USD-margined
     */
    customPrice: decimal.optional(),
    /**
     * Non-chase options must set an order TTL (minutes); unfilled at expiry,
     * it's canceled automatically with a notification
     */
    ttlMinutes: z.number().int().positive().optional(),
    templateId: z.uuid().optional(), // default/recommended TP/SL template
    /**
     * The trade reason written with the order (#1981); taken off before
     * placing, stored once accepted (see the ack's `noteSaved`)
     */
    ...tradeNoteOrderField,
  })
  .refine(customPriceFilled, customPriceIssue);
export type NoviceOrderRequest = z.infer<typeof noviceOrderRequest>;

/**
 * Pro-mode order price options: ask/bid/mark follow the market (the server
 * takes the latest book/chain mark price when placing, same basis as the
 * frontend display), custom is the user's fixed limit price. Pro mode has no
 * match audit — users pick the contract explicitly, so the server instead
 * checks on the chain that the symbol is still tradable.
 */
export const proPriceOption = z.enum(['ask', 'bid', 'mark', 'custom']);

/**
 * Order type (**the tab the user chose**): limit = limit / advanced limit
 * (differing only by timeInForce; advanced limit isn't its own value); market
 * = **market-limit order** — a GTC limit at the current best opposite price
 * (buy = best ask), filling what can fill immediately, with **the remainder
 * resting on the book at that price**, not an IOC sweep-and-void.
 *
 * Name mapping hardcoded in one place (three layers, two names; don't
 * "unify" them):
 * - Request/ack layer: `orderType` (the tab the user chose)
 * - DB column: `orders.order_intent` (product-level order shape)
 * - Exchange layer: `orders.type` always `'limit'` (a market-limit order is
 *   still a limit order on the exchange)
 */
export const proOrderType = z.enum(['limit', 'market']);
export type ProOrderType = z.infer<typeof proOrderType>;

/**
 * The three advanced-limit mechanisms (default gtc); postOnly = maker only,
 * rejected/canceled if it would fill immediately
 */
export const proTimeInForce = z.enum(['gtc', 'ioc', 'fok', 'postOnly']);
export type ProTimeInForce = z.infer<typeof proTimeInForce>;

/**
 * Trigger source of plan orders (entry triggers), one of four at the request
 * layer: index = underlying index price, last = underlying last trade price
 * (per the corresponding perp's last trade price), premium = **option mark
 * price** (the option's own fair premium; "premium" in the name is
 * historical, and engine prefers mark price with trade price as fallback, see
 * audit H9), premium_last = **option last price** (the option's own last
 * trade price, no fallback to mark price).
 *
 * There used to be a fifth, `mark` (= the corresponding perp's mark price):
 * the name didn't match — users saw "标记价" (Mark price) on the option panel,
 * while it actually moved the underlying's track. #298 first removed it from
 * the dropdown while the request layer kept accepting it; it was meant to be
 * removed after "share in analytics at 0 for 7 consecutive days", but on
 * 2026-09-20 the user decided to remove it early (reason: once off the
 * dropdown it could only arrive via hand-crafted requests, and keeping it
 * meant maintaining a branch with no UI and nobody verifying it). **This
 * doesn't affect existing orders**: what's persisted is the
 * `(source:'perp', basis:'mark')` pair, and both engine evaluation and
 * frontend display go through that layer, which shares the name with this
 * request-layer enum but isn't the same field.
 *
 * On persist it maps to the snapshot layer's `ConditionalTrigger.source`
 * (mapping table ENTRY_SOURCE_MAP in apps/api/src/lib/conditional-orders.ts,
 * the only place).
 */
export const entryTriggerSource = z.enum([
  'index',
  'premium',
  'premium_last',
  'last',
]);
export type EntryTriggerSource = z.infer<typeof entryTriggerSource>;

/**
 * Execution after a plan order triggers: limit = place a limit by the price
 * mode; market = place a GTC limit at the then best ask (same semantics as a
 * market-limit order)
 */
export const entryTriggerExecution = z.enum(['limit', 'market']);
export type EntryTriggerExecution = z.infer<typeof entryTriggerExecution>;

/**
 * Entry trigger condition.
 *
 * The trigger source used to be called `basis` (only index|mark); after
 * expanding to four sources the name no longer fit and was renamed `source`;
 * during the rollout window both coexisted and the server entry normalized
 * them once. The removal criterion was originally, like `mark`'s, to wait for
 * analytics; on 2026-09-20 it was removed early together with it (production
 * web had long only sent `source`).
 *
 * **`strictObject` isn't incidental**: zod by default **silently strips**
 * extra keys, so with `basis` merely deleted from the shape,
 * `{ basis:'mark', source:'index' }` would become an order "by underlying
 * index price" instead of a 422 — an old client thinks it chose mark price,
 * while the order rests on another price track, with nothing visibly wrong in
 * the UI. Better to reject the whole thing so the caller sees it.
 */
export const proEntryTrigger = z.strictObject({
  source: entryTriggerSource,
  price: positiveDecimal,
  /** Execution after trigger (default limit) */
  execution: entryTriggerExecution.optional(),
});
export type ProEntryTrigger = z.infer<typeof proEntryTrigger>;

/**
 * Default TTL (minutes) of market-limit orders. **Must live on the server**:
 * an unfilled remainder resting at the best ask becomes the best bid on the
 * book, and with option spreads of 5–15% that hands counterparties a free
 * option to "fill at the worst end of the spread", and it's the first to be
 * hit when the market drops. Putting it only in the frontend means any call
 * bypassing the UI (idempotent replays, a future public API, old clients)
 * places a never-expiring order.
 */
export const MARKET_LIMIT_DEFAULT_TTL_MINUTES = 3;

/**
 * **The single criterion** for "is this order a market-limit order", shared
 * by both producing paths: ① the market tab (orderType='market'); ② plan
 * orders with market execution (entryTrigger.execution='market', persisted by
 * engine and never going through api's order path at all). Missing ② leaves
 * a batch of never-expiring resting orders.
 */
export function effectiveMarketLimit(req: {
  orderType?: ProOrderType | undefined;
  entryTrigger?: { execution?: EntryTriggerExecution | undefined } | undefined;
}): boolean {
  return req.orderType === 'market' || req.entryTrigger?.execution === 'market';
}

/**
 * TTL normalization: `undefined` (not passed) gets a per-path default, `null`
 * (the user explicitly wants no TTL) is kept as is. The two must be
 * distinguishable — otherwise the digest would compute different digests for
 * "not passed" and "explicitly 3" yet produce the same order, and retries
 * would be misjudged as 409.
 *
 * Two default tiers:
 * - Market-limit orders (incl. plan orders with market execution) →
 *   MARKET_LIMIT_DEFAULT_TTL_MINUTES;
 * - Plan orders with limit execution → CONDITIONAL_LIMIT_TTL_MINUTES (#792).
 *   Previously no default, so the placed order stayed GTC until contract
 *   expiry: triggering might happen days later when the user no longer
 *   watches, and a buy queued at best bid/mark price would tie up premium
 *   indefinitely. The same number as GTC limit orders placed after TP/SL
 *   platform legs trigger — two kinds of "limit orders engine places on the
 *   user's behalf" shouldn't each have their own lifetime.
 *
 * Plain limit/advanced limit get no default: the user is looking at the book
 * at the moment of submitting, and leaving it empty for "no TTL" is their own
 * choice.
 */
export function effectiveTtlMinutes(req: {
  orderType?: ProOrderType | undefined;
  ttlMinutes?: number | null | undefined;
  entryTrigger?: { execution?: EntryTriggerExecution | undefined } | undefined;
}): number | null | undefined {
  if (req.ttlMinutes !== undefined) return req.ttlMinutes;
  if (effectiveMarketLimit(req)) return MARKET_LIMIT_DEFAULT_TTL_MINUTES;
  return req.entryTrigger ? CONDITIONAL_LIMIT_TTL_MINUTES : undefined;
}

export const proOrderRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    underlying: optionUnderlying,
    settle: optionSettle,
    /**
     * Chosen contract's expiry (ms): the server fetches the chain by it,
     * validates the symbol and reads multiplier/mark price
     */
    expiryTs: timestampMs,
    symbol: z.string(),
    /**
     * Order price mode. **Optional**: both the market tab and plan orders with
     * market execution forbid it (without optional, the frontend could only
     * stuff in a fake value, and the "forbidden" refine could never fire).
     * Required for limit/advanced limit and "plan order + limit execution".
     */
    priceOption: proPriceOption.optional(),
    /**
     * Required when priceOption=custom; same basis as /options/book quotes
     * (coin ratio for coin-margined)
     */
    customPrice: decimal.optional(),
    /**
     * Order quantity (contracts): the server converts to baseQty with the
     * chain's contract multiplier
     */
    quantity: decimal,
    /** Order type (tab), default limit */
    orderType: proOrderType.optional(),
    /**
     * Advanced-limit mechanism, default gtc; forbidden for the market tab and
     * plan orders
     */
    timeInForce: proTimeInForce.optional(),
    /**
     * Order TTL (minutes). `undefined` = not passed (the server fills in
     * MARKET_LIMIT_DEFAULT_TTL_MINUTES on the market-limit path), `null` = the
     * user explicitly wants no TTL.
     */
    ttlMinutes: z.number().int().positive().nullable().optional(),
    templateId: z.uuid().optional(), // TP/SL template (mode ∈ {pro, all})
    /**
     * Entry trigger price: when set, no immediate order; a conditional order
     * is persisted and sent only when the price is hit (executed by engine's
     * conditional order monitoring).
     */
    entryTrigger: proEntryTrigger.optional(),
    /**
     * Timed close time (ms): at that time the order's position is closed at
     * market; must not be later than contract expiry
     */
    closeAt: timestampMs.optional(),
    /**
     * Self-trade prevention: when "own sell orders on the same contract whose
     * prices would cross this order" exist, whether to cancel them before
     * placing. **Default false** — canceling means tearing down the user's own
     * close/TP orders, which must be chosen explicitly by the user in the
     * confirm dialog. The server only cancels crossing ones (price ≤ this
     * order's buy price) and skips protection child orders placed by engine.
     */
    cancelConflicts: z.boolean().optional(),
    /**
     * The trade reason written with the order (#1981); taken off before
     * placing, stored once accepted (see the ack's `noteSaved`)
     */
    ...tradeNoteOrderField,
  })
  .refine(customPriceFilled, customPriceIssue) // audit E3
  // Market tab: price is taken from the best ask by the server; price mode /
  // custom price / TIF are all forbidden (explicit 422, not silently ignored)
  .refine(
    (r) =>
      r.orderType !== 'market' ||
      (r.priceOption === undefined &&
        r.customPrice === undefined &&
        r.timeInForce === undefined),
    {
      message: '市价委托不接受价格模式/自定义价/有效机制',
      path: ['orderType'],
    },
  )
  // ioc/fok terminate immediately, so a TTL is meaningless
  .refine(
    (r) =>
      !(
        (r.timeInForce === 'ioc' || r.timeInForce === 'fok') &&
        r.ttlMinutes !== undefined &&
        r.ttlMinutes !== null
      ),
    { message: 'IOC/FOK 委托不设有效期', path: ['ttlMinutes'] },
  )
  // Plan orders are always limit: whether market is expressed by
  // entryTrigger.execution; two fields must not each say it
  .refine((r) => !(r.entryTrigger && r.orderType === 'market'), {
    message: '计划委托的市价执行请用 entryTrigger.execution',
    path: ['orderType'],
  })
  // entryOrderSnapshot has no timeInForce field and engine always places GTC
  // at trigger: accepting and dropping it = the user chose it but it didn't
  // take effect
  .refine((r) => !(r.entryTrigger && r.timeInForce !== undefined), {
    message: '计划委托不支持有效机制（到价代发恒 GTC）',
    path: ['timeInForce'],
  })
  // Plan orders with market execution likewise forbid price mode / custom
  // price
  .refine(
    (r) =>
      r.entryTrigger?.execution !== 'market' ||
      (r.priceOption === undefined && r.customPrice === undefined),
    {
      message: '市价执行不接受价格模式/自定义价',
      path: ['priceOption'],
    },
  )
  // Conversely: limit paths must give a price mode
  .refine(
    (r) =>
      effectiveMarketLimit(r) ||
      r.orderType === 'market' ||
      r.priceOption !== undefined,
    { message: '需选择委托价格模式', path: ['priceOption'] },
  );
export type ProOrderRequest = z.infer<typeof proOrderRequest>;

/**
 * TP/SL legs already placed on the exchange with the main order (prices on
 * the same basis as the order price)
 */
export const noviceOrderTpslLeg = z.object({
  leg: z.enum(['takeProfit', 'stopLoss']),
  triggerPrice: decimal,
  orderPrice: decimal.optional(), // omitted = market execution after trigger
});

/**
 * Why template rules couldn't be placed natively with the main order
 * (engine's platform-side monitoring fills in; returned truthfully to the
 * frontend for display):
 * cross_instrument_source: spot/perp/underlying price trigger sources;
 * premium_last trigger source (option last price, Discussion #294): same
 * axis as premium, but a native attached leg's trigger price type is decided
 * by the exchange, which has no "by the option's own trade price" option;
 * placing it as premium would silently switch tracks — the whole leg goes to
 * engine (which reads only lastTradePrice and doesn't fall back to mark
 * price);
 * staged/trailing: no native attached form;
 * sl_beyond_max_loss: SL size ≥100% (premium to zero = the buyer's max loss,
 * no order needed);
 * native_attach_unsupported: the exchange silently drops attached TP/SL
 * (measured on OKX options, confirmed by lookup after placing) — never claim
 * protection is in effect just because placement succeeded;
 * market_execution: the template requires "market execution" (audit M2-8):
 * OKX options have no market orders, and if api degraded to a limit at the
 * trigger price, on a gap the limit above market would never fill, so the
 * whole leg goes to engine's IOC sweeping executor;
 * breakeven_requires_platform: the template enables the breakeven ratchet
 * (audit M6): the ratchet needs to rewrite the sl trigger price after tp
 * fills, which only works when both legs are in engine's hands; half native,
 * half platform means breakeven waits forever;
 * carrier_exclusive: both legs of one template must land on the same carrier
 * (audit M2, 2026-09-02): the most common "limit TP + market SL" used to mix
 * inevitably — the limit leg attached natively to the exchange, the market
 * leg handed to engine, the two carriers unaware of each other: after the
 * exchange-side TP fills and closes the whole position, engine's SL leg only
 * closes out once it triggers itself and finds no position; conversely after
 * engine closes the position, the exchange's TP still rests as is and later
 * closes a new same-side position the user opens. The perp side has long had
 * a carrier field for exclusivity; the option side never did. Tightening
 * direction: if any leg must be deferred, the whole set is deferred;
 * entry_trigger_order: entry trigger orders: the main order itself is placed
 * by engine when the price is hit, with no "placed with the main order"
 * moment, so both legs are always created platform-side after the fill;
 * post_attach: attached **after** placing: the order is already on the
 * exchange, with no "attached with the main order" moment, and this phase has
 * no OKX algo reconciliation (the attached legs' exchangeStatus can't be
 * read), so attach always goes to platform-side conditional orders.
 *
 * The last two are **protection genuinely missing** (all the ones above are
 * taken over by engine's platform-side monitoring, so protection is still in
 * place), and the frontend must treat them differently (audit A1):
 * rule_unusable: the rule can't be converted into an executable conditional
 * order (out-of-range sizes in existing dirty data computing a trigger price
 * ≤0, cross-contract trigger sources with no reference price, etc.) —
 * previously just one console.error line, while the user's ack said
 * "无法随单挂到交易所" (Couldn't be placed with the order on the exchange),
 * suggesting the platform took over while the leg actually didn't exist;
 * platform_create_failed: persisting the conditional order failed (the main
 * order is already on the exchange, not rolled back) — likewise must be said
 * truthfully.
 */
export const noviceOrderTpslDeferred = z.object({
  leg: z.enum(['takeProfit', 'stopLoss']),
  reason: z.enum([
    'cross_instrument_source',
    'premium_last_source',
    /**
     * The rule's trigger price was entered **as an absolute price**
     * (`tpslRule.triggerPrice`, Issue #492): a native attached leg's trigger
     * price is converted from the order price, while a price level the user
     * typed is independent of the order price and shouldn't be re-anchored to
     * the average fill either — the whole leg goes to engine's platform side
     * (the planner writes it as is into trigger.price).
     */
    'absolute_trigger_price',
    'staged_execution',
    'trailing_execution',
    'sl_beyond_max_loss',
    'native_attach_unsupported',
    'market_execution',
    'breakeven_requires_platform',
    'carrier_exclusive',
    'entry_trigger_order',
    'post_attach',
    'rule_unusable',
    'platform_create_failed',
  ]),
});

/**
 * One stage of a staged leg that was **skipped while the leg's other stages
 * were stored** (Issue #1479). The whole-leg case is already reported via
 * `deferred` / `unusable` (audit A1); a single skipped stage used to surface
 * only as an `[ALERT]` log line, so the ack said "placed" while a tier was
 * missing. Deliberately not a whole-order reject — the other tiers are valid
 * and monitored — just stated.
 *
 * `stage` is **1-based in the order the user entered the stages**, not the
 * stored stageIndex (that one is re-sorted by distance from the anchor).
 * `price_crossed`: an absolute stage price already on the wrong side of the
 * reference / current premium; `invalid_price`: a percentage stage that
 * computes to a trigger price ≤ 0.
 */
export const tpslSkippedStage = z.object({
  leg: z.enum(['takeProfit', 'stopLoss']),
  stage: z.number().int().positive(),
  reason: z.enum(['price_crossed', 'invalid_price']),
});
export type TpslSkippedStage = z.infer<typeof tpslSkippedStage>;

/**
 * Whether this deferred reason means "this leg has platform-side monitoring
 * executing it". false = protection missing, watch the position yourself
 * (sl_beyond_max_loss is an intentional no-op, listed separately).
 */
export function isTpslLegProtected(
  reason: z.infer<typeof noviceOrderTpslDeferred>['reason'],
): boolean {
  return reason !== 'rule_unusable' && reason !== 'platform_create_failed';
}

/**
 * TP/SL strategy snapshot on the order row (the hoko.orders.tpsl column).
 *
 * Why not keep just templateId@version: templates increment versions in place
 * (editing = version + 1, no history table), so looking up by id@version
 * afterwards only yields the template's **current** rules; after soft delete
 * or rename it can't be found at all. Attribution, complaints and replays
 * need "which rules this order's protection was placed by at the time", so
 * the rules are frozen whole on the order row.
 *
 * Division of labor with the two neighbors:
 * - orders.templateId / templateVersion: indexable attribution foreign keys
 *   (stats/joins use these two columns);
 * - conditional_orders.spec: the **executable spec** of platform-side legs
 *   (absolute trigger price; engine executes by it);
 * - This column: the rule text at placement + where each leg finally landed
 *   (exchange / platform side / missing).
 */
/**
 * Order-level TP/SL trail entry (`orders.tpsl.amendments`, append-only).
 *
 * Division of labor with `conditional_orders.spec_history`: that records how
 * **one leg**'s spec changed; this records what **this order**'s protection
 * went through as a whole (attached later, canceled, strategy switched,
 * changed by template propagation). The panel's "已设置 / 已取消 / 已修改"
 * (Set / Canceled / Edited) decisions read this layer.
 */
export const orderTpslAmendment = z.object({
  at: timestampMs,
  kind: z.enum([
    'tpsl_attached_later', // attached after placing
    'leg_amended', // user amended a leg
    'leg_canceled', // a leg was canceled
    'tpsl_canceled', // TP/SL unset (the whole order leaves protection)
    'template_rebound', // template rebound (incl. to:'custom')
    'anchor_recomputed', // re-anchored after fill progress
    'template_edited_sync', // propagated after a template edit
    'exchange_side_canceled', // exchange-side leg canceled (reconciliation)
  ]),
  actor: z.enum(['user', 'system']),
  templateId: z.uuid().optional(),
  templateVersion: z.number().int().optional(),
  /** Rebind target: template id or 'custom' */
  to: z.union([z.uuid(), z.literal('custom')]).optional(),
  /** Legs involved */
  legIds: z.array(z.uuid()).optional(),
  /**
   * Placed child orders canceled (when unsetting TP/SL, done legs only have
   * their child orders canceled, status unchanged)
   */
  childOrderIds: z.array(z.string()).optional(),
  /**
   * Template propagation run and versions (order-level idempotency: skip if
   * the same runId already exists)
   */
  runId: z.uuid().optional(),
  fromVersion: z.number().int().optional(),
  toVersion: z.number().int().optional(),
  reason: z.string().optional(),
});
export type OrderTpslAmendment = z.infer<typeof orderTpslAmendment>;

export const orderTpslSnapshot = z.object({
  /**
   * Template attribution. **Orders with custom rules have no template row**
   * (custom doesn't insert a template: attribution is
   * `currentTemplate='custom'` + `currentRules`), so these two fields are
   * optional: orders attached directly with custom rules have no templateId
   * from the start, and attribution lies entirely in
   * `currentTemplate='custom'` + `currentRules` (consistent with the
   * `orders.template_id` column being null).
   *
   * "Exactly one of them" is written on `orderTpslSnapshotChecked` — that's
   * **the writer's contract** (pinned by unit tests), not a runtime gate: the
   * `orders.tpsl` column only has a `$type<>` annotation and isn't parsed by
   * zod on read (existing rows include pre-migration shapes, and a real
   * parsing gate would take down the read endpoints entirely). The base stays
   * a refine-free ZodObject (others extend/partial it), so it isn't written
   * here.
   */
  templateId: z.uuid().optional(),
  templateVersion: z.number().int().optional(),
  /**
   * Frozen strategy name (the template may later be renamed or soft-deleted;
   * display only)
   */
  name: z.string().optional(),
  mode: templateMode.optional(),
  /**
   * Frozen rule text (same structure as the template row, execution-relevant
   * fields only): the option rule list (`optionRules`, written since #1491
   * phase ②) or the legacy single legs. Read it whole through
   * `planStoredOptionStrategy` / `optionRuleListVerdict`, not field by field.
   */
  rules: storedOptionStrategy,
  /**
   * Conversion anchor (opening order price), same basis as
   * conditional_orders.spec.anchorPremium
   */
  anchorPremium: decimal,
  /**
   * direct = placed immediately from the panel; entry_trigger = placed by
   * engine after an entry trigger order's price is hit; post_attach =
   * attached **after** placing (this order had no strategy when placed).
   *
   * The third value is deliberately **not called `attached`**: this object
   * already has an `attached` field (the exchange-side leg array), and one
   * name with two meanings is bound to confuse readers — especially "attached
   * is non-empty", which would read as saying both things at once.
   */
  origin: z.enum(['direct', 'entry_trigger', 'post_attach']),
  /**
   * The **source** of the trigger price conversion anchor: `avg_fill` =
   * orders with fills use the average fill price, `order_price` = in-flight
   * orders with zero fill use the order price.
   *
   * Optional + refine "required when origin='post_attach'": existing snapshots
   * lack this field, and making it required would fail parsing for every
   * historical row; historical rows can't be post_attach, so the constraint
   * hits nothing wrongly. Old snapshots are read **by inference from origin**
   * (direct / entry_trigger → order_price); inference is only for display and
   * re-anchor decisions, **never backfilled** — backfilling would rewrite a
   * frozen snapshot.
   */
  anchorSource: z.enum(['avg_fill', 'order_price']).optional(),
  /**
   * Evolution trail (append-only): the frozen rules/attached/deferred text is
   * never altered; everything after placement (attach, leg amend, unset,
   * rebind, template propagation) is appended here.
   */
  amendments: z.array(orderTpslAmendment).optional(),
  /**
   * **Current-state** attribution (the only basis allowed to update in place;
   * the frozen rules text stays): rebinding to another template gives
   * `{id, version}`, switching to custom rules gives `'custom'`. An explicit
   * union, not a bare string — the two meanings must be separable at the type
   * level.
   *
   * Kept **exactly consistent** with the `orders.templateId/templateVersion`
   * columns (written in the same transaction when template propagation
   * succeeds): with two version numbers diverging long-term, attribution
   * would have two sources of truth.
   */
  currentTemplate: z
    .union([
      z.object({ id: z.uuid(), version: z.number().int() }),
      z.literal('custom'),
    ])
    .optional(),
  /**
   * Custom rule text (present when currentTemplate='custom'; customizing the
   * same order again overwrites it)
   */
  currentRules: storedOptionStrategy.optional(),
  /**
   * **Final** landing of both legs, consistent with the place ack: attached
   * are on the exchange, deferred are taken over by engine's platform side
   * (or truthfully marked as missing protection). When placement is rejected
   * or the outcome is unknown both are empty — no protection leg landed,
   * which isn't "no strategy set" (templateId is still there).
   */
  attached: z.array(noviceOrderTpslLeg),
  deferred: z.array(noviceOrderTpslDeferred),
});
export type OrderTpslSnapshot = z.infer<typeof orderTpslSnapshot>;

/**
 * Validation entry for the compatibility union:
 * - With `origin='post_attach'`, `anchorSource` is required (newly written
 *   attach snapshots always carry it; historical rows can't be post_attach,
 *   so nothing is hit wrongly);
 * - Snapshots without `templateId` must carry **current-state attribution**
 *   (`currentTemplate`), and when current state is custom also the
 *   `currentRules` text — with both empty, the snapshot can't tell which
 *   rules this order's legs were built by, and the panel can only show an
 *   unattributed "已设置" (Set).
 *
 *   The question here is "can attribution be read", not "is the top-level
 *   templateId present": **snapshots built by custom attach have no top-level
 *   templateId in the first place** (there was no template to write then);
 *   when later rebound/reattached to a template, the frozen part isn't
 *   backfilled (frozen is frozen), and attribution lies entirely in
 *   `currentTemplate`. Requiring a top-level templateId would judge this
 *   normal evolution path illegal.
 *
 * A separate schema with refines, leaving `orderTpslSnapshot` itself alone —
 * the latter must remain a ZodObject so others can extend/partial it.
 *
 * **Who runs it**: currently only unit tests (see option-tpsl-attach.test.ts).
 * The `orders.tpsl` read path doesn't go through zod — existing rows include
 * pre-migration shapes, and adding a parsing gate would take down the read
 * endpoints entirely. So these two refines are a contract for writers + an
 * executable spec, not a runtime backstop; when adding a write site, build
 * snapshots by it, and don't count on anyone stopping you at runtime.
 */
export const orderTpslSnapshotChecked = orderTpslSnapshot
  .refine((s) => s.origin !== 'post_attach' || s.anchorSource !== undefined, {
    message: '补挂快照必须记录锚点来源',
    path: ['anchorSource'],
  })
  .refine(
    (s) =>
      s.templateId !== undefined ||
      (s.currentTemplate !== undefined &&
        (s.currentTemplate !== 'custom' || s.currentRules !== undefined)),
    {
      message: '无模板归因的快照必须记录当前态归因（自定义还须带规则原文）',
      path: ['currentTemplate'],
    },
  );

/**
 * Anchor source inference for old snapshots (**only for display and
 * re-anchor decisions, never backfilled**). New writes always fill
 * `anchorSource` explicitly; the fallback inference only lives on for
 * historical rows from before the migration.
 */
export function anchorSourceOf(
  snapshot: Pick<OrderTpslSnapshot, 'origin' | 'anchorSource'>,
): 'avg_fill' | 'order_price' {
  return snapshot.anchorSource ?? 'order_price';
}

/**
 * Own in-flight orders canceled/skipped in STP preprocessing (per-order list
 * in the ack)
 */
export const conflictOrderRef = z.object({
  exchangeOrderId: z.string(),
  price: decimal.optional(),
  /** Unfilled remainder (base quantity) */
  remnant: decimal.optional(),
  /**
   * true = protection child order placed by an engine conditional order (TP/SL
   * order)
   */
  protective: z.boolean().optional(),
});
export type ConflictOrderRef = z.infer<typeof conflictOrderRef>;

export const noviceOrderResult = z.object({
  orderId: z.uuid(), // platform order ID (hoko.orders)
  clientOrderId: z.string(), // business idempotency key (without Broker prefix)
  exchangeOrderId: z.string(),
  ref: instrumentRef,
  // Always buy for simple/pro orders; the opposite side for position close
  // acks
  side: z.enum(['buy', 'sell']),
  type: z.literal('limit'), // OKX options don't support market main orders
  price: decimal, // same basis as exchange quotes (coin ratio if coin-margined)
  quantity: decimal, // contracts
  baseQty: decimal, // equivalent underlying coin quantity
  status: orderStatus,
  simulated: z.boolean(), // demo orders must be clearly marked in the UI
  /**
   * Actual filled quantity from the terminal lookup of a market close (IOC),
   * same basis as quantity (contracts). IOC matching completes immediately;
   * after acceptance the server looks it up once, fills this in and syncs
   * status to terminal — "order accepted" isn't "close succeeded" (measured:
   * zero fill also returns 200). Omitted when the lookup fails, and the
   * frontend falls back to "已提交，以当前仓位为准" (Submitted; refer to the
   * current position).
   */
  filledQuantity: decimal.optional(),
  /**
   * Actual average fill price of a market close (same basis as order price);
   * omitted with no fill or a failed lookup
   */
  avgFillPrice: decimal.optional(),
  /**
   * Number of own opposite in-flight orders on the same contract
   * auto-canceled before a market close to avoid self-trade. An IOC close
   * hitting one's own opposite resting order triggers the exchange's
   * self-trade prevention (STP cancels both sides), silently turning the
   * close into a zero fill, so the server cancels conflicting orders first,
   * then prices and places.
   */
  canceledConflicts: z.number().int().nonnegative().optional(),
  /**
   * **Per-order list** of canceled conflicting orders (a count alone is too
   * thin — for an operation like "tearing down user protection", complaints
   * can't establish what was canceled). The open path only cancels sells
   * that would cross this order (price ≤ this order's buy price).
   */
  canceledConflictOrders: z.array(conflictOrderRef).optional(),
  /**
   * engine-placed protection child orders deliberately **skipped, not
   * canceled** (triggered TP/SL orders): canceling them would bulldoze active
   * protection. The frontend uses this to note "本单可能被 STP 影响，或先手动
   * 处理该止盈委托" (This order may be affected by STP, or handle that TP order
   * manually first).
   */
  skippedProtective: z.array(conflictOrderRef).optional(),
  /**
   * Order type echo (panel/ack badges: a market-limit order is still limit on
   * the exchange layer, distinguished by this)
   */
  orderType: proOrderType.optional(),
  timeInForce: proTimeInForce.optional(),
  ttlMinutes: z.number().int().positive().optional(),
  tpsl: z
    .object({
      templateId: z.uuid(),
      templateVersion: z.number().int(),
      attached: z.array(noviceOrderTpslLeg),
      deferred: z.array(noviceOrderTpslDeferred),
      /**
       * Stages skipped while their leg's other stages were stored (#1479);
       * absent = none. Only on the live ack, not in the persisted snapshot,
       * so an idempotent replay omits it.
       */
      skippedStages: z.array(tpslSkippedStage).optional(),
    })
    .optional(),
});
export type NoviceOrderResult = z.infer<typeof noviceOrderResult>;
export type NoviceOrderTpslLeg = z.infer<typeof noviceOrderTpslLeg>;
export type NoviceOrderTpslDeferred = z.infer<typeof noviceOrderTpslDeferred>;
