import { z } from 'zod';
import { position } from './account';
import { decimal, timestampMs } from './common';
import { conditionalStatus } from './conditional-order';
import { tpslRule } from './tpsl-template';
import { positionNoteFields } from './trade-note';

/**
 * **Row contracts** of the option panel (open orders / current positions).
 *
 * A separate file rather than stuffed into order.ts / option-match.ts: panel
 * rows reference the adapter's Order/Position DTOs, conditional order status
 * and order type enums at once, and living on either side would create an
 * import cycle. It also guarantees **the adapter's order/position DTOs aren't
 * polluted by panel fields** — those two are exchange normalization
 * contracts, and one extra platform-side field invites someone to fill it in
 * the adapter.
 */

/** One live TP/SL leg on a panel row */
export const optionPanelTpslLeg = z.object({
  /** conditional_orders.id (used as the amend endpoint's path parameter) */
  conditionalOrderId: z.uuid(),
  kind: z.enum(['tp', 'sl']),
  status: conditionalStatus,
  /**
   * Effective trigger price (after the breakeven ratchet, state governs)
   */
  triggerPrice: decimal.optional(),
  /** Staged stage index */
  stageIndex: z.number().int().nonnegative().optional(),
  /** This leg's close ratio % */
  ratioPct: decimal.optional(),
  /**
   * Optimistic lock version for amend (the frontend submits it as
   * expectedRevision)
   */
  revision: z.number().int(),
  /**
   * The child order this leg placed is still in flight (a triggered TP/SL
   * order resting on the exchange)
   */
  inFlightChild: z.boolean().optional(),
  /**
   * The breakeven backstop (#1488; same meaning as
   * conditionalOrderView.role): not a user stop — no `triggerPrice` until the
   * first TP fill arms it
   */
  role: z.literal('breakevenBackstop').optional(),
});
export type OptionPanelTpslLeg = z.infer<typeof optionPanelTpslLeg>;

/**
 * TP/SL summary of a panel row.
 *
 * `exchangeAttached` = protection rests **on the exchange side** (OKX native
 * attach legs, `orders.tpsl.attached` non-empty). This phase has no OKX algo
 * reconciliation and can't read these legs' exchangeStatus, so platform-side
 * attach/cancel/rebind/propagation always reject such orders
 * (`exchange_attached_tpsl`), and the protection rate counts them as covered
 * with a truthful "交易所侧" (Exchange side) label — better to show protected
 * than to show unprotected and push users to attach, which would directly
 * cause the exchange TP and the engine TP to each close once.
 */
export const optionPanelTpslSummary = z.object({
  templateId: z.uuid().optional(),
  /**
   * The template row's `name` verbatim. A one-off strategy's (`templateAdhoc`)
   * row name is the server-hardcoded data fallback `'自定义'` (Custom), **not
   * meant for humans** — when the frontend sees `templateAdhoc` it must print
   * localized copy instead, otherwise the English UI shows "Strategy: 自定义"
   * (Issue #470).
   */
  templateName: z.string().optional(),
  /**
   * Bound to a one-off strategy (a `tpsl_templates.adhoc` row created by the
   * order panel's "自定义…" (Custom…)). Optional and only present when true:
   * old frontends ignore it and print templateName as before, keeping
   * compatibility. Such rows are append-only with version always 1, so
   * printing "(v1)" carries no information and the frontend omits it too.
   */
  templateAdhoc: z.literal(true).optional(),
  templateVersion: z.number().int().optional(),
  /**
   * The current strategy is user-defined (templateId is empty after
   * rebinding to custom)
   */
  custom: z.boolean().optional(),
  legs: z.array(optionPanelTpslLeg),
  /**
   * Protection rests on the exchange side (the platform side can't take over)
   */
  exchangeAttached: z.boolean().optional(),
  /**
   * The user explicitly canceled protection (a tpsl_canceled trail entry and
   * no live legs)
   */
  canceled: z.boolean().optional(),
  /** Some leg was amended (the panel shows an "已修改" (Edited) badge) */
  amended: z.boolean().optional(),
  /**
   * **Prefill source** for the rebind "自定义" (Custom) form: preferably
   * displaying the **effective values** of current pending/active legs (legs
   * may have been amended, raised by the breakeven ratchet, or re-anchored
   * after fills); a leg with no matching active leg falls back to the frozen
   * text of `orders.tpsl.currentRules ?? rules`.
   *
   * Doesn't reuse `tpslRulesUpsert`: that one has superRefine (at least one
   * leg, risk-reward requires a single-stage SL…), while this is an
   * **output** — an order with only one active leg left just truthfully
   * returns one leg, and applying the input's completeness validation would
   * only 500 the read endpoint.
   */
  currentRules: z
    .object({
      takeProfit: tpslRule.optional(),
      stopLoss: tpslRule.optional(),
      breakevenAfterTp: z.boolean(),
    })
    .optional(),
});
export type OptionPanelTpslSummary = z.infer<typeof optionPanelTpslSummary>;

/**
 * Position protection three states (computed by **covered quantity**, not
 * by order count)
 */
export const positionProtection = z.enum(['full', 'partial', 'none']);
export type PositionProtection = z.infer<typeof positionProtection>;

/**
 * The two causes of partial — **only the first has something to attach
 * to**.
 * - `order_gaps`: some opening orders have no live legs at all → "补全保护"
 *   (Complete protection) makes sense;
 * - `within_order_partial`: every order has legs, the template ratioPct is
 *   just < 100 → clicking "补全保护" returns "0 笔可处理" (0 orders to
 *   process), and users would think the system is broken; point them to
 *   per-order view/edit instead.
 */
export const positionPartialReason = z.enum([
  'order_gaps',
  'within_order_partial',
]);

/**
 * Coverage detail per leg direction (a template may configure only one leg,
 * and users must be able to see "TP only, no SL")
 */
const legCoverage = z.object({
  baseQty: decimal,
  contracts: decimal.optional(),
});

/**
 * Protection coverage of a position row.
 *
 * **Internally always base quantity; "contracts" only appear in the display
 * layer**: `orders.quantity/filled_quantity` persist baseQty, and
 * `option_positions`' quantity uses the same basis, so the formula is
 * unit-consistent; but the panel copy "已保护 x/y 张" (Protected x/y
 * contracts) needs conversion — the conversion source sits right next to the
 * denominator (`position.contracts`), converting by the same position's
 * ratio without introducing a second source of truth or another chain fetch.
 * When `position.contracts` is omitted (the market has no contracts) the
 * contracts fields are omitted as a group, and the frontend only renders the
 * three states, without "x/y 张".
 */
export const positionCoverage = z.object({
  coveredBaseQty: decimal,
  totalBaseQty: decimal,
  coveredContracts: decimal.optional(),
  totalContracts: decimal.optional(),
  tp: legCoverage.optional(),
  sl: legCoverage.optional(),
  /**
   * Includes position not built by this platform (local opening orders can't
   * explain the current position size)
   */
  foreignPosition: z.boolean().optional(),
  /**
   * Current state of opening orders on this contract known to the platform
   * (for per-order confirmation in the dialog)
   */
  orders: z
    .array(
      z.object({
        localOrderId: z.uuid(),
        filledBaseQty: decimal,
        /**
         * This order's **premium anchor**: the average fill price (order
         * price if unfilled), identical to the one the server uses when
         * converting legs (tpsl-amend's `anchorPremium`).
         *
         * Exposed because the per-order management dialog converts
         * percentages by it: one position may consist of several orders with
         * different fill prices, and a percentage converted from the
         * **position** average and multiplied back by **this order**'s average
         * places an absolute price that doesn't match what the user entered
         * (4c review #2). Omitted when no anchor is available (neither filled
         * nor an order price) — the frontend then disables edits needing an
         * anchor, rather than converting silently.
         */
        anchorPremium: decimal.optional(),
        covered: z.boolean(),
        exchangeAttached: z.boolean().optional(),
        tpsl: optionPanelTpslSummary.optional(),
      }),
    )
    .optional(),
});
export type PositionCoverage = z.infer<typeof positionCoverage>;

export const optionPanelPosition = position.extend({
  /**
   * Account row this row belongs to (`exchange_accounts.id`, #830). Now that
   * one exchange can have several bound accounts, cancel / amend / close /
   * attach must be sent with **this row's** account, not the one currently
   * selected on the page.
   */
  accountId: z.uuid(),
  protection: positionProtection,
  partialReasons: z.array(positionPartialReason).optional(),
  coverage: positionCoverage.optional(),
  /**
   * Whether this row's account is demo trading (same per-row basis as
   * `activityOrder.simulated`). Positions have no frozen column to use, nor
   * need one: `option_positions` is a snapshot rebuilt wholesale each sync,
   * so rows can only come from the account's **current** environment, and
   * `exchange_accounts.simulated` is accurate.
   */
  simulated: z.boolean(),
  /** Trade-reason notes of the current round (#1981); see positionNoteFields */
  ...positionNoteFields,
});
export type OptionPanelPosition = z.infer<typeof optionPanelPosition>;

/**
 * Cancel response of the retired per-order cancel (#1492 stage 7 removed
 * `POST /options/orders/{localOrderId}/tpsl/cancel`): canceled is the
 * **number of legs**; inFlight/canceled child orders are listed separately,
 * never counted together. Kept for its `inFlight` shape, which the TP/SL
 * error body still carries (`tpsl_legs_in_flight`, api's
 * tpsl-route-error.ts) and web reads off it.
 */
export const tpslCancelResult = z.object({
  canceled: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  inFlight: z.array(
    z.object({
      conditionalOrderId: z.uuid(),
      localOrderId: z.uuid(),
      symbol: z.string(),
      exchangeOrderId: z.string().optional(),
      price: decimal.optional(),
      quantity: decimal,
    }),
  ),
  /** Placed child orders actually canceled when cancelInFlight=true */
  canceledChildren: z.number().int().nonnegative().optional(),
  at: timestampMs,
});
export type TpslCancelResult = z.infer<typeof tpslCancelResult>;
