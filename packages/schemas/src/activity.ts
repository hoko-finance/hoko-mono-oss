import { z } from 'zod';
import { historyRangeQuery, timestampMs } from './common';
import { conditionalOrderView } from './conditional-order';
import { marketType } from './exchange';
import { optionPanelTpslSummary } from './option-panel';
import { execKind, fill, order, positionEffect } from './order';
import { perpLeverage, perpPlanOrder, perpTpslLeg } from './perp';
import { tradeNoteView } from './trade-note';

/**
 * The cross-product **activity feed** contract (orders / fills / conditional
 * orders), shared by the position management page and both the perp and
 * option trading panels.
 *
 * ## Why it can be unified
 * `orders` and `fills` were **single tables partitioned by market_type** from
 * the start, not two sets of tables. There used to be two sets of endpoints
 * (`/perps/open-orders` and `/options/open-orders`) only because they grew on
 * two product lines, each writing nearly identical SQL; the option half
 * consequently **had no order-history/fill-history endpoints at all** — not
 * missing data, just nobody wrote the query.
 *
 * After unifying: one query, one pagination semantics, one attribution basis,
 * with product type just an optional predicate on `WHERE market_type`.
 * Option history comes for free.
 *
 * ## But semantics can't be unified with it
 * "Conditional orders" are **three different tables** in the backend, with
 * different cancel paths, failure modes, and answers to "does it still count
 * if this platform's process is down":
 * - `orders` (regular orders)             — rest on the exchange, matched by
 *                                            the exchange;
 * - `perp_plan_orders` (plan orders)      — rest on the exchange, triggered
 *                                            **on the exchange side**;
 * - `conditional_orders` (strategy legs)  — exist only on this platform,
 *                                            **placed by engine after it
 *                                            judges the trigger**.
 *
 * So `/positions/trigger-orders` returns **two arrays** rather than one
 * flattened list: merging can only merge the view (the frontend interleaves
 * by submission time and labels each row's "executor"), not the semantics.
 * The moment it's flattened into one table, the cancel button can no longer
 * tell users what exactly it's canceling.
 */

/**
 * Product filter: omitted = both (the position management page's "全部"
 * (All))
 */
export const activityMarketFilter = marketType.optional();

/**
 * List query. Pagination semantics identical to `perpListQuery` (opaque
 * cursor, passed back as is), plus two optional filter dimensions.
 *
 * `marketType` being optional is **intentional** and the position management
 * page's default: cross-product is this module's reason to exist, and making
 * it required would delete the "全部" (All) view from the contract. The two
 * trading panels each pass a fixed value — the filtered half is exactly what
 * they want.
 */
export const activityListQuery = z.object({
  /**
   * Page size. Default 50; max 200 — beyond that, use export rather than
   * paging
   */
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().max(128).optional(),
  /** Only one product type; omitted = perps ∪ options */
  marketType: activityMarketFilter,
  /** Only one contract (unified-format symbol) */
  symbol: z.string().max(64).optional(),
});
export type ActivityListQuery = z.infer<typeof activityListQuery>;

/**
 * **Attribution basis** of the fill list.
 *
 * `hoko` (default) = fills of orders placed through this platform; `all` =
 * plus fills of orders the user placed from other clients like the exchange
 * app (`fills.source='external'`, persisted truthfully since the lot ledger
 * landed).
 *
 * An explicit parameter rather than a fixed choice: both bases are right, but
 * **it determines the denominator of every statistic on the page**, so the
 * caller (ultimately the user) must decide; it can't hide in a server
 * constant. The default is still `hoko` — the two trading panels' existing
 * basis is "only responsible for orders we sent", and changing the default
 * would make their fill-history tabs suddenly grow extra rows after some
 * release with no warning.
 */
export const fillAttribution = z.enum(['hoko', 'all']);
export type FillAttribution = z.infer<typeof fillAttribution>;

export const activityFillsQuery = activityListQuery.extend({
  attribution: fillAttribution.optional(),
  /** By fill time (see historyRangeQuery) */
  ...historyRangeQuery,
});

/**
 * Order-history query string. `includeConditionals` also merges **terminated
 * conditional orders** into this page (see
 * activityOrderHistoryResult.conditionals); opt-in rather than default-on
 * because it hits one more table — only callers that actually render these
 * rows should pay for it.
 */
export const activityOrderHistoryQuery = activityListQuery.extend({
  includeConditionals: z.stringbool().optional(),
  /**
   * By creation time — the list's sort key, so a range is one contiguous
   * slice of the same stream (see historyRangeQuery)
   */
  ...historyRangeQuery,
});
export type ActivityOrderHistoryQuery = z.infer<
  typeof activityOrderHistoryQuery
>;

/**
 * Conditional-order list query string. For `includeTerminated` see
 * activityTriggerOrdersResult.terminatedSide
 */
export const activityTriggerOrdersQuery = activityListQuery
  .pick({ marketType: true, symbol: true })
  .extend({ includeTerminated: z.stringbool().optional() });
export type ActivityTriggerOrdersQuery = z.infer<
  typeof activityTriggerOrdersQuery
>;
export type ActivityFillsQuery = z.infer<typeof activityFillsQuery>;

/**
 * Common part of list responses. Same basis as `perpListMeta`, but
 * `syncedAt` / `syncError` are taken **across two sync pipelines**: a
 * cross-product list's freshness can only be vouched for by the older one;
 * taking the newer would present stale data as fresh (same as
 * portfolio-positions.accountSyncedAt).
 */
const activityListMeta = {
  /**
   * All active accounts are demo trading. **An aggregate, not an environment
   * check**: under mixed bindings (one exchange demo, one live) it is false,
   * and judging environment by it would treat demo positions as live.
   * Environment always comes from the row's `simulated`. Kept only because the
   * two trading panels' existing contracts have it; new code shouldn't use it.
   */
  simulated: z.boolean().optional(),
  /** Next-page cursor; **omitted = last page** (not "an error") */
  nextCursor: z.string().optional(),
  /**
   * Time (ms) of the last successful reconciliation with the exchange;
   * omitted if never synced
   */
  syncedAt: z.number().optional(),
  /**
   * Reason code of the last failed reconciliation (data still returned, but
   * possibly stale)
   */
  syncError: z.string().optional(),
  /**
   * Deterministic detail code of the reconciliation failure (see
   * perpListMeta.syncErrorDetail)
   */
  syncErrorDetail: z.string().optional(),
  /**
   * Reason code when unreadable (e.g. no bound account); the list is always
   * empty when set
   */
  error: z.string().optional(),
};

/**
 * Unified order row = the **union** of adapter Order + platform-side fields.
 *
 * Union rather than intersection: this one shape must feed both the perp
 * panel (`hasExchangeId` decides whether cancel/amend buttons are disabled)
 * and the option panel (`orderType` for the "市价限单" (Market-limit) badge,
 * `tpsl` for the "策略/已设置" (Strategy/Set) badge and routing the attach
 * entry). An intersection would make each panel lose half its features, and
 * extra fields are just omitted for the other side — `ref.marketType`
 * already says which kind the row is.
 */
export const activityOrder = order.extend({
  /**
   * Account row this row belongs to (`exchange_accounts.id`, #830). Now that
   * one exchange can have several bound accounts, cancel / amend / close /
   * attach must be sent with **this row's** account, not the one currently
   * selected on the page.
   */
  accountId: z.uuid(),
  /**
   * hoko.orders.id. The contract's `orderId` is the **exchange ID**, while
   * the cancel/amend/attach-TP/SL endpoints are all keyed by local order id;
   * without it panel rows can't be matched to endpoints.
   */
  localOrderId: z.uuid(),
  /**
   * Before the order reaches the exchange (outcome unknown / rejected) there
   * is no exchange id; then `orderId` is an empty string and this field is
   * false, and the frontend disables cancel/amend buttons. **Never invent an
   * id** — an invented one would have users cancel a nonexistent order while
   * the real one still rests.
   */
  hasExchangeId: z.boolean(),
  /**
   * When the exchange actually registered this order
   * (`orders.exchange_created_at`).
   *
   * Not the same time source as `createdTs`: `createdTs` is when the local
   * placeholder row was persisted, before the HTTP call to the exchange, and
   * it normally differs from when the matching engine received the order by a
   * small network/processing delay (when users compare against the order time
   * in the exchange app, this is the mismatch they ask about). Omitted = rows
   * not yet verified against exchange-side data by reconciliation (e.g. just
   * submitted with no ack yet, or historical orders from before this column),
   * in which case the frontend falls back to `createdTs`.
   */
  exchangeCreatedTs: timestampMs.optional(),
  /**
   * When this order's **last fill** happened (max of `fills.ts`, exchange
   * basis).
   *
   * Taken from the fill feed and **not** `updatedTs`: the latter is when the
   * local row was last written (only when a sync poll observes the terminal
   * state), which can differ from the match time by a whole sync interval —
   * printing it as "成交时间" (Fill time) would pass off when we learned of it
   * as when the fill happened.
   *
   * Last fill rather than first: for an order eaten in several fills, users
   * ask "when did this order finish".
   *
   * Omitted = this order never filled (resting order canceled/rejected/
   * expired), **or** the fill feed hasn't synced back yet. Neither should be
   * read as "zero filled" — `filledQuantity` answers how much filled.
   */
  filledTs: timestampMs.optional(),
  /**
   * Whether this row's account is demo trading. **Per row, not per table**: a
   * user can bind demo trading on OKX and live on Bitget, and this list spans
   * exchanges and products. Takes the `orders.simulated` frozen at persist
   * time rather than joining the accounts table: a rebind flips the flag on
   * the account, so a join would retroactively rewrite the environment the
   * order was placed in.
   */
  simulated: z.boolean(),
  /**
   * **The tab the user chose at the time** (from `orders.order_intent`).
   * Option market orders are also limit on the exchange layer, so `type`
   * can't tell them apart; the badge can only rely on this column.
   */
  orderType: z.enum(['limit', 'market']).optional(),
  timeInForce: z.enum(['gtc', 'ioc', 'fok', 'postOnly']).optional(),
  /**
   * Order TTL (minutes, from `orders.ttl_minutes`); omitted = this order has
   * no TTL.
   *
   * The remaining time is computed by the frontend: **based on `createdTs`,
   * not `exchangeCreatedTs`** — engine's ttlScan judges by
   * `orders.created_at`, and computing from the exchange registration time
   * would, with a short TTL (1 minute), show "还剩 20 秒" (20s left) when the
   * order was actually already canceled. For the difference between the two
   * time sources see the `exchangeCreatedTs` comment above.
   *
   * Terminal rows carry it too: "已过期" (Expired) only reads right paired with
   * "有效期 30 分钟" (TTL 30 min).
   */
  ttlMinutes: z.number().int().positive().optional(),
  /**
   * TP/SL summary of **in-flight option** rows: aggregate status of live legs,
   * driving the "策略 / 已设置" (Strategy / Set) badge and the attach/rebind
   * entries. Omitted = this order has no live legs.
   *
   * History lists **always omit it**: "live legs" doesn't apply to a terminal
   * order (the legs ended with the main order), and computing it would cost
   * two extra queries per page.
   *
   * Two fields rather than one with `perpTpsl` below, because they answer two
   * questions (with different shapes): this one is "what rests now", that one
   * is "what was declared at placement". Merging them into one field would
   * require the frontend to unpack by product branch — that's what really
   * stuffing two things into one place looks like.
   */
  tpsl: optionPanelTpslSummary.optional(),
  /**
   * Protection legs declared at placement on **perp** rows (frozen text +
   * the three-state `registered` from read-back verification after placing).
   *
   * It's "what was declared", not "what rests now": before the main order
   * fills, attached orders don't yet exist as independent algo orders on the
   * exchange, so this is all that can be answered. After the fill, look at
   * the position row's `tpsl` (`perpPanelPosition.tpsl`) — again two
   * questions.
   *
   * Omitted = **not declared, or a historical order from before this
   * column**, not "no protection".
   */
  perpTpsl: z.array(perpTpslLeg).optional(),
  /**
   * The **in-flight perp** row is being chased (engine keeps moving the order
   * price to the same-side top of book, see `chasePerpOrderRequest`). The
   * panel uses this to swap the action column's "追单" (Chase) for "停止追单"
   * (Stop chase). Omitted = not chasing; always omitted on history rows (a
   * terminal order can't be chased).
   */
  chasing: z.boolean().optional(),
  /**
   * Margin mode and leverage of a **perp** row at placement (frozen values of
   * `orders.margin_mode` / `orders.leverage`).
   *
   * The panel's "逐仓/全仓 + 倍数" (Isolated/Cross + multiple) badge reads
   * these two fields. They used to be unpersisted, and the panel could only
   * fall back to "this contract's current position row", so the badge vanished
   * while an opening order was unfilled (no position on the contract), and
   * after a leverage change it showed the new value — in both cases the panel
   * wasn't describing this order.
   *
   * The two fields **don't imply each other**: leverage may be omitted in the
   * request (= keep the exchange's existing setting untouched), and close
   * orders and placed child orders only know the mode, not the multiple.
   * Omitted = unknown; the frontend then prints only the mode and doesn't
   * invent a multiple. Always omitted on option rows (not applicable).
   */
  marginMode: z.enum(['cross', 'isolated']).optional(),
  leverage: perpLeverage.optional(),
  /**
   * **Who sent** this order row (`orders.origin`):
   * - `user`     — placed by the user on the Hoko panel;
   * - `engine`   — placed by this platform's engine after judging a trigger
   *   (strategy legs, entry triggers, timed close);
   * - `exchange` — **placed by the exchange**: an attached TP/SL / plan order
   *   Hoko rested on the exchange triggered, and the execution order the
   *   exchange generated itself is claimed back by reconciliation via
   *   `algoClientOrderId` (OKX) or the plan-order ledger's dual keys (Bitget).
   *
   * Why it must reach the frontend: to users all three are "my orders", but
   * **what can be done with them differs completely** — an `exchange` order
   * is usually already terminal by the time it's claimed, with no
   * cancel/amend entry, and it's exactly the kind users most easily think
   * "went missing" (it previously didn't enter order history at all).
   */
  origin: z.enum(['user', 'engine', 'exchange']),
  /**
   * Order nature labeled by the exchange (liquidation / ADL / delivery /
   * conditional trigger); omitted = upstream didn't say
   */
  kind: execKind.optional(),
  /**
   * Trade reason stored on this order (#1981; present only when there is
   * one). Always `kind: 'open'` here — open vs add needs the position's lot
   * sequence, which only review / position rows have. Write it with
   * `PUT /trade-notes/orders/{localOrderId}`
   */
  note: tradeNoteView.optional(),
});
export type ActivityOrder = z.infer<typeof activityOrder>;

/**
 * In-flight orders (cross-product); orders is always empty when error is set
 */
export const activityOrdersResult = z.object({
  orders: z.array(activityOrder),
  ...activityListMeta,
});
export type ActivityOrdersResult = z.infer<typeof activityOrdersResult>;

/**
 * Order history (terminal rows, cross-product).
 *
 * Local storage is the **only** long-term source: OKX order queries only
 * keep 7 days and fills only 3, and beyond the window the exchange itself
 * can't retrieve them. Options had no such endpoint before, so their
 * history existed only in the database, entirely invisible in the UI.
 */
export const activityOrderHistoryResult = activityOrdersResult.extend({
  /**
   * **Terminated conditional orders** in the same page (plan orders rejected
   * at trigger, contracts expired untriggered, rows the user canceled).
   * Present only when explicitly requested (`includeConditionals`).
   *
   * Why a separate array instead of stuffing into `orders`: conditional
   * orders and orders are two kinds of rows — no exchange order id, no order
   * price, no filled quantity, but trigger conditions and termination
   * reasons. Stuffing them in would mean inventing defaults to fit the shape,
   * and "委托价 —、成交 0/0" (Order price —, Filled 0/0) printed in history
   * reads like a rejected order.
   *
   * The two arrays **belong to the same page**: the server merges by
   * `(submission time, id)` and truncates, and the frontend interleaves them
   * back into one timeline by the same key (see
   * activity.listActivityOrderHistory).
   */
  conditionals: z.array(conditionalOrderView).optional(),
});
export type ActivityOrderHistoryResult = z.infer<
  typeof activityOrderHistoryResult
>;

/** Unified fill row = adapter Fill + platform-side fields */
export const activityFill = fill.extend({
  /**
   * Account row this row belongs to (`exchange_accounts.id`, #830). Now that
   * one exchange can have several bound accounts, cancel / amend / close /
   * attach must be sent with **this row's** account, not the one currently
   * selected on the page.
   */
  accountId: z.uuid(),
  /**
   * hoko.orders.id. **Fills from other clients have no local order row**, so
   * it may be omitted — attribution goes by `source`; don't use this field's
   * presence as the criterion.
   */
  localOrderId: z.uuid().optional(),
  /**
   * Attribution: an order placed through this platform / one the user placed
   * from another client
   */
  source: z.enum(['hoko', 'external']),
  simulated: z.boolean(),
  /**
   * Fill nature (liquidation / ADL / delivery / conditional trigger).
   * Orthogonal to `source`: a liquidation may land on a Hoko order or on a
   * position the user opened in the app. Omitted = upstream didn't say; the
   * frontend must not assume "regular fill".
   */
  kind: execKind.optional(),
  /** Open / close (exchange basis); omitted = upstream didn't say */
  effect: positionEffect.optional(),
  /**
   * This fill's realized PnL by the exchange's basis (only close fills have
   * it), different from our ledger's basis
   */
  realizedPnl: z.string().optional(),
  realizedPnlCurrency: z.string().optional(),
});
export type ActivityFill = z.infer<typeof activityFill>;

/** Fill history (cross-product, attribution decided by attribution) */
export const activityFillsResult = z.object({
  fills: z.array(activityFill),
  /**
   * Attribution basis actually applied to this page (echoes the input: the
   * toggle on the page must match the data)
   */
  attribution: fillAttribution,
  ...activityListMeta,
});
export type ActivityFillsResult = z.infer<typeof activityFillsResult>;

/**
 * Conditional orders: **two arrays, each keeping its native shape** (see the
 * file header "But semantics can't be unified with it").
 *
 * **Not paginated**: live conditional orders are naturally bounded (the
 * exchange caps in-flight trigger orders per account, and platform-side leg
 * counts are bounded by positions and template stages), and the two sources'
 * sort keys are entirely different (`perp_plan_orders.exchange_created_at` vs
 * `conditional_orders.created_at`), so a cross-source cursor can't be
 * defined. At the cap it returns `truncated` rather than silently cutting off
 * — if an uncancelable protection order got cut off, users would think it no
 * longer exists.
 */
export const activityTriggerOrdersResult = z.object({
  /**
   * Exchange-side triggers (`perp_plan_orders` snapshot; currently only
   * perps have them)
   */
  exchangeSide: z.array(
    perpPlanOrder.extend({
      simulated: z.boolean(),
      accountId: z.uuid(),
      /**
       * The plan order's ledger row (`perp_plan_order_requests.id`, #1981):
       * the anchor its trade reason is written on
       * (`PUT /trade-notes/plan-orders/{planRequestId}`). Absent only when
       * the snapshot row can't be tied to a ledger row — then it has no
       * note entry
       */
      planRequestId: z.uuid().optional(),
      /** Trade reason stored on this plan order, when there is one */
      note: tradeNoteView.optional(),
    }),
  ),
  /**
   * Placed by this platform's engine after judging the trigger
   * (`conditional_orders`; entry triggers / timed close / TP/SL legs)
   */
  platformSide: z.array(conditionalOrderView),
  /**
   * **Recently terminated** platform-side conditional orders (within 24h by
   * default, see TERMINATED_VISIBLE_MS). Present only when explicitly
   * requested (`includeTerminated`).
   *
   * Separate from `platformSide`: these rows can't be canceled and represent
   * no protection still in effect; mixing them into the live array would put
   * both still-guarding legs and long-dead legs in the "当前委托" (Open
   * orders) column, while tab counts and empty-state checks are all built on
   * "every row in this column is still alive".
   */
  terminatedSide: z.array(conditionalOrderView).optional(),
  /**
   * Either side hit the return cap and was truncated (the frontend must say
   * so explicitly, not pretend this is everything)
   */
  truncated: z.boolean().optional(),
  syncedAt: z.number().optional(),
  syncError: z.string().optional(),
  syncErrorDetail: z.string().optional(),
  error: z.string().optional(),
});
export type ActivityTriggerOrdersResult = z.infer<
  typeof activityTriggerOrdersResult
>;
