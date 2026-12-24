import { z } from 'zod';
import { decimal, timestampMs } from './common';
import { instrumentRef } from './exchange';

export const orderStatus = z.enum([
  'pending',
  'open',
  'partiallyFilled',
  'filled',
  'canceled',
  'rejected',
  'expired',
]);
export type OrderStatus = z.infer<typeof orderStatus>;

export const normalizedRejectReason = z.enum([
  'INSUFFICIENT_BALANCE',
  'MIN_SIZE_NOT_MET',
  /**
   * Single order quantity exceeds the contract's cap (Bitget instruments'
   * `maxOrderQty` / market orders' `maxMarketOrderQty`; `0` means
   * unlimited). Symmetric to MIN_SIZE_NOT_MET, kept separate because the
   * user's action is opposite: one adds size, the other splits the order.
   */
  'MAX_SIZE_EXCEEDED',
  'QTY_NOT_REPRESENTABLE',
  'PRICE_OUT_OF_RANGE',
  'LEVERAGE_EXCEEDED',
  'REDUCE_ONLY_CONFLICT',
  /**
   * This account can't place **reduce-only plan orders** right now (#718).
   * Under OKX net mode (net_mode), `ordType: trigger` doesn't accept
   * `reduceOnly` (the plan order section of the docs has no such parameter;
   * measured 51205 on demo trading), and without it what gets placed isn't
   * protection — once the position is gone it would open the reverse. Kept
   * separate from CONFLICT: that one is "quantity exceeded", this one is
   * "this kind of order doesn't exist under this account mode".
   */
  'REDUCE_ONLY_UNSUPPORTED',
  'INSTRUMENT_SUSPENDED',
  /**
   * **No such contract** in the current trading environment (#221): OKX demo
   * trading's contract list is shorter than live (daily expiries etc.), or
   * the contract has expired and been delisted. Kept separate from SUSPENDED
   * (contract exists, trading paused) because the user's action differs —
   * wait for resumption vs pick another contract / switch to a live account.
   */
  'INSTRUMENT_NOT_FOUND',
  /**
   * Inverse (coin-margined) contracts: quantity basis differs from linear
   * contracts and the chain isn't wired end to end, so always rejected
   */
  'INVERSE_NOT_SUPPORTED',
  'DUPLICATE_CLIENT_ORDER_ID',
  /**
   * Account mode doesn't support this trading chain (e.g. a Bitget classic
   * account calling v3 UTA trading endpoints)
   */
  'ACCOUNT_MODE_UNSUPPORTED',
  /**
   * **Retired** (2026-09-08): once, per the docs, Bitget plan orders were
   * judged to lack a marginMode parameter and isolated requests were rejected
   * fail-closed, but demo trading showed the endpoint accepts the parameter
   * and echoes it back on read. The enum value is kept because historical
   * order rows still contain it, and parsing old data must recognize it.
   */
  'PLAN_MARGIN_MODE_UNSUPPORTED',
  /**
   * Amend parameters identical before and after (neither price nor quantity
   * changed): the exchange rejects no-op amends (Bitget 25571)
   */
  'AMEND_NO_CHANGE',
  /**
   * Switching account mode was rejected by the exchange on business
   * conditions; two codes kept separate — **the user's action differs**:
   * the former means closing positions the new mode doesn't support (OKX
   * 59134; measured, the blocker was isolated option positions), the latter
   * means the account itself doesn't qualify (OKX 51070: contract risk
   * assessment not completed, sub-account governed by the master, etc.),
   * only fixable in the exchange app as prompted. Folded into one code, users
   * can only guess.
   */
  'ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP',
  'ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE',
  /**
   * TP/SL trigger price on the wrong side of the current price (triggers on
   * acceptance), rejected by the exchange (OKX 51277–51280).
   *
   * Separate from PRICE_OUT_OF_RANGE: that one is "price outside the
   * exchange's price band", where the user should move the price into the
   * band; this one is "wrong direction", where they should switch sides.
   * Folding it into UNKNOWN is worse — branches outside UNKNOWN land it as
   * ExchangeUnavailable(502), the frontend treats it as "upstream fault,
   * retryable", and retrying ten thousand times gets the same rejection
   * (audit T2).
   */
  'TRIGGER_PRICE_INVALID',
  /**
   * The exchange account never enabled option trading (OKX 51198). **An
   * account-level one-time threshold**, unrelated to key permissions — the
   * user has to tap any contract once on the exchange app's options page to
   * activate it; rebinding the key a hundred times won't help.
   *
   * Must be separate from UNKNOWN: UNKNOWN leaves only "下单被拒绝（UNKNOWN）"
   * (Order rejected (UNKNOWN)) in the frontend, while the exchange already
   * spelled out exactly what to do in sMsg; and this is a deterministic
   * rejection, so landing on the "upstream fault, retryable" path would only
   * lure users into really resending orders again and again (same basis as
   * TRIGGER_PRICE_INVALID).
   */
  'OPTION_TRADING_NOT_ACTIVATED',
  /**
   * Three deterministic rejections of adjusting isolated margin, **each
   * mapping to a different user action**:
   * - `POSITION_NOT_FOUND`: the specified position no longer exists (OKX
   *   59300 / Bitget 40802) — most likely just closed or liquidated; the
   *   right move is to refresh positions, not retry;
   * - `MARGIN_ADJUST_EXCEEDED`: the reduction exceeds the exchange's maximum
   *   reducible (OKX 59301 / Bitget 40801) — the panel's "最多可减少" (Max
   *   reducible) is a platform estimate, and the exchange computing a lower
   *   cap by its own tiered risk control is normal; the right move is a
   *   smaller amount;
   * - `MARGIN_ADJUST_BLOCKED_BY_ORDERS`: close orders rest on the position,
   *   and the exchange doesn't allow touching margin then (OKX 59302) — the
   *   right move is to cancel those orders first.
   * Folding into UNKNOWN or INSUFFICIENT_BALANCE would point users to the
   * wrong action.
   */
  'POSITION_NOT_FOUND',
  'MARGIN_ADJUST_EXCEEDED',
  'MARGIN_ADJUST_BLOCKED_BY_ORDERS',
  'UNKNOWN',
]);
export type NormalizedRejectReason = z.infer<typeof normalizedRejectReason>;

/**
 * The **nature** of a fill/order — "how this happened", labeled by the
 * exchange itself, not inferred by us.
 *
 * Why it must be its own dimension: the panel used to draw liquidations, ADL
 * reductions, expiry deliveries and closes the user clicked as identical
 * rows. When users asked "how did my position disappear", we couldn't answer
 * — the data was in the reports all along (OKX fills' `subType`, orders'
 * `category`; Bitget orders' `delegateType`), just never mapped.
 *
 * **Two orthogonal dimensions** with "attribution" (fills.source = hoko /
 * external): a liquidation may happen on an order placed through Hoko or on
 * a position the user opened themselves.
 *
 * - `normal`      — regular order fill (orders placed actively by the user /
 *                   platform)
 * - `trigger`     — exchange-side conditional order triggered (plan order /
 *                   TP/SL / trailing TP/SL)
 * - `liquidation` — forced liquidation / forced reduction
 * - `adl`         — auto-deleveraging (reduced by the system when a
 *                   counterparty goes bankrupt)
 * - `delivery`    — expiry delivery / exercise
 *
 * **Omitted = upstream didn't say**, not `normal`: writing "unknown" as
 * "normal" would have the panel tell users "you closed this yourself" about
 * a liquidation, far worse than leaving it empty (same handling as the
 * registered three states).
 */
export const execKind = z.enum([
  'normal',
  'trigger',
  'liquidation',
  'adl',
  'delivery',
]);
export type ExecKind = z.infer<typeof execKind>;

/**
 * Whether this fill opened or closed (exchange basis: OKX fills' `subType`,
 * Bitget's `tradeSide`).
 *
 * **Only for consistency checks and display, never driving the lot ledger's
 * FIFO under the netting model**: there "offset opposite lots first, open a
 * new lot with the remainder" is a deterministic rule (see position-lots.ts);
 * trusting this column instead, the ledger would silently go wrong the day
 * upstream changes its basis. Its value: when the projection disagrees with
 * it, that's reported immediately, instead of waiting for users to notice
 * review numbers are off.
 *
 * The one exception is **hedge mode**, where no netting rule exists: the
 * same sell either opens a short or closes a long, and only the exchange can
 * say which. For fills without a local order row the api derives the fill's
 * reduce-only flag from this column there (perp-activity's
 * externalFillReduceOnly); otherwise every such close is booked with PnL
 * unknown.
 */
export const positionEffect = z.enum(['open', 'close']);
export type PositionEffect = z.infer<typeof positionEffect>;

export const order = z.object({
  ref: instrumentRef,
  orderId: z.string(), // exchange order ID
  clientOrderId: z.string(), // generated by the platform, idempotency key
  side: z.enum(['buy', 'sell']),
  type: z.enum(['market', 'limit']),
  price: decimal.optional(),
  quantity: decimal,
  filledQuantity: decimal,
  avgFillPrice: decimal.optional(),
  status: orderStatus,
  rejectReason: normalizedRejectReason.optional(),
  reduceOnly: z.boolean(),
  /**
   * Which margin mode's position this order lands on (OKX order read-back's
   * `tdMode`, Bitget's `marginMode`). Omitted = the exchange's order
   * read-back lacks this dimension or gave an unknown value (Deribit is
   * always cross).
   *
   * The fill endpoint doesn't return this dimension, so it's read from the
   * order for the lot ledger (#586: which bucket a fill closed): backfilling
   * other-client fills, and claimed child orders with no parent to inherit
   * from — a position TP/SL's execution order (see claimedChildOrderRow).
   */
  marginMode: z.enum(['cross', 'isolated']).optional(),
  createdTs: timestampMs,
  updatedTs: timestampMs,
  /**
   * Client-defined id of the **strategy order** that triggered this order
   * (OKX's `algoClOrdId`: sent with `attachAlgoClOrdId` when placing, and
   * backfilled by the exchange onto the child order when the strategy
   * triggers).
   *
   * The **only key** for claiming "child orders placed by the exchange" back
   * to Hoko: when attached TP/SL and plan orders trigger, the exchange
   * generates an execution order itself, which is neither in our orders table
   * nor has a `clientOrderId` — without this column, that close would be an
   * unexplained other-client fill in-app, while it's exactly the SL the user
   * set in Hoko.
   *
   * Omitted = not a strategy-triggered child order, or the exchange doesn't
   * give this field (Bitget pairs via `clientOrderId` with the plan-order
   * ledger; see perp-plan's dual-key check).
   */
  algoClientOrderId: z.string().optional(),
  /**
   * Exchange-side id of the **strategy order that triggered this order**
   * (OKX's `algoId`: empty unless an algo order placed it). Unlike
   * `algoClientOrderId` it is there for strategies Hoko never named — a
   * position-level stop the user set or moved in the OKX app has no
   * `algoClOrdId`, but its id is what the position's TP/SL leg reads back as
   * `orderId`.
   *
   * Use: naming **which leg** an OKX child order came from (OKX doesn't say
   * TP or SL on the child, see `triggerLeg`): the api matches this id
   * against the legs it saw resting on the position before the trigger
   * (`perp_tpsl_leg_sightings`). Omitted = not a strategy child, or the
   * exchange doesn't give it.
   */
  algoOrderId: z.string().optional(),
  /**
   * Order nature labeled by the exchange (liquidation/ADL/delivery…);
   * omitted = upstream didn't say, see execKind
   */
  kind: execKind.optional(),
  /**
   * **Which protection leg** (TP / SL) triggered this order. Only the
   * exchange itself can tell: Bitget distinguishes finely in `delegateType`
   * (`pos_loss_market` / `stop_profit_limit`…, see bitgetTriggerLeg), while
   * OKX child orders lack this dimension (both legs of an attached TP/SL
   * share one `attachAlgoClOrdId`), so omission is common.
   *
   * Only one use: a claimed child order must tell users "an SL took out your
   * position" or "TP banked profit" — two completely different things to the
   * user, and blurring them as "conditional order triggered" says nothing.
   * When omitted, callers may degrade to inferring by price (see api's
   * inferClaimedLeg), but **never** write "unknown" as one side.
   *
   * On activity rows (the panel's order lists) the api also fills it for
   * orders **engine placed when a Hoko-monitored leg triggered**, from that
   * leg's kind (`triggerLegsByOrder`) — a fact we hold, not a guess. Its
   * use there: a limit-execution stop whose order rests unfilled must read
   * as "止损已触发", not as a plain reduce-only limit (2026-12-19).
   */
  triggerLeg: z.enum(['tp', 'sl']).optional(),
});
export type Order = z.infer<typeof order>;

/**
 * Fill report: the core data structure for fee-share attribution and copy
 * trading signals
 */
export const fill = z.object({
  ref: instrumentRef,
  fillId: z.string(),
  orderId: z.string(),
  clientOrderId: z.string().optional(),
  side: z.enum(['buy', 'sell']),
  price: decimal,
  quantity: decimal,
  fee: decimal, // fee → broker fee-share attribution
  feeCurrency: z.string(),
  liquidity: z.enum(['maker', 'taker']),
  ts: timestampMs,
  /**
   * How this fill happened (liquidation / ADL / delivery / conditional
   * trigger…); omitted = upstream didn't say
   */
  kind: execKind.optional(),
  /**
   * Open or close (exchange basis); omitted = upstream didn't say. **Doesn't
   * drive the ledger**, see positionEffect
   */
  effect: positionEffect.optional(),
  /**
   * This fill's realized PnL by the exchange's basis (OKX `fillPnl` / Bitget
   * `execPnl`), present only on close fills. **Takes no part in our own PnL
   * computation** — the ledger computes from lot cost prices, a different
   * basis (the exchange uses the position average price). Kept for two
   * things: instruments where we can't compute USD PnL, like coin-margined,
   * at least get a number from the exchange; and reconciliation can point
   * out "where ours differs from the exchange's".
   */
  realizedPnl: decimal.optional(),
  /** Currency of `realizedPnl`; always present when realizedPnl is */
  realizedPnlCurrency: z.string().optional(),
  /**
   * The underlying's USD index price at the moment of the fill (OKX
   * `fillIdxPx` / Deribit `index_price`; both exchanges officially define it
   * as "the index price at trade execution").
   *
   * Use: coin-margined option premiums and fees are in BTC/ETH, and review
   * statistics convert them to USD at the **index price at close** (#774).
   * Omitted = upstream didn't give it (Bitget fills; OKX returns an empty
   * string for some instruments), in which case that PnL is truthfully left
   * unknown, **never substituting the "current" index price** — that's a
   * price from another moment.
   */
  indexPrice: decimal.optional(),
});
export type Fill = z.infer<typeof fill>;
