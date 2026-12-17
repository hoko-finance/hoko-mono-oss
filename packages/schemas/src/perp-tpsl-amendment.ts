import { z } from 'zod';
import { timestampMs } from './common';
import { exchangeId, tradeAccountId } from './exchange';
import { perpSymbol } from './perp';

/**
 * **Read shape** of the amend audit of perp native TP/SL legs (Issue #392;
 * table and basis in the perp_tpsl_amendments comment in packages/db,
 * writes in api/lib/perp-tpsl-amendments).
 *
 * Two hard constraints on reading (both UI and debugging must honor them):
 * - `outcome='ack_unknown'` can only be read as "pending verification": it
 *   errs on the side of recording more — timeouts, network, upstream
 *   unavailable, even failures **before** the adapter sends the request land
 *   in this category. Printing it as "已改为" (Changed to) states as fact a
 *   request that may never have been sent;
 * - This is "what was changed", not "what rests on the exchange right now":
 *   `after` is the value sent locally, not a post-amend read-back.
 */

export const perpTpslAmendmentLegState = z.object({
  triggerPrice: z.string(),
  source: z.enum(['last', 'mark', 'index']),
  execution: z.enum(['market', 'limit']),
  /** Order price after trigger; omitted for market execution */
  orderPrice: z.string().optional(),
  /**
   * Quantity covered by the leg (only when readable on position-level
   * protection orders)
   */
  quantity: z.string().optional(),
});
export type PerpTpslAmendmentLegStateView = z.infer<
  typeof perpTpslAmendmentLegState
>;

export const perpTpslAmendmentLeg = z.enum(['takeProfit', 'stopLoss']);

export const perpTpslAmendment = z.object({
  id: z.uuid(),
  exchange: exchangeId,
  simulated: z.boolean(),
  symbol: z.string(),
  /**
   * May be locally inferred; omitted = undeterminable (always omitted for
   * in-flight order attached legs)
   */
  positionSide: z.enum(['long', 'short']).optional(),
  /**
   * `position_leg` = protection order on the position; `order_attached` =
   * attached leg of an in-flight order; `plan_attached` = attached leg of a
   * plan order (becomes position-level protection after trigger)
   */
  target: z.enum(['position_leg', 'order_attached', 'plan_attached']),
  /**
   * position_leg: protection order id; order_attached: the main order's
   * exchange id; plan_attached: the plan order's exchange id
   */
  exchangeOrderId: z.string(),
  /** Local main order (order_attached only) */
  localOrderId: z.uuid().optional(),
  leg: perpTpslAmendmentLeg,
  /** Before; null = this was an add */
  before: perpTpslAmendmentLegState.nullable(),
  /** After; null = this was a leg removal */
  after: perpTpslAmendmentLegState.nullable(),
  outcome: z.enum(['accepted', 'ack_unknown']),
  createdTs: timestampMs,
});
export type PerpTpslAmendment = z.infer<typeof perpTpslAmendment>;

/**
 * List cap: debugging flips through a contract's few amends, not a full
 * export
 */
export const PERP_TPSL_AMENDMENTS_MAX_LIMIT = 200;

/**
 * History query input. **No cursor**: when paging back, set `untilTs` to the
 * **last row's `createdTs`** of the previous page (don't subtract 1). Tied
 * rows within the same millisecond (two legs of one amend) may be split
 * across two pages by `limit`; inclusive bounds return that whole millisecond
 * again, so just dedupe by `id`; subtracting 1 would mean the leg split onto
 * the later page can never be paged to.
 */
export const perpTpslAmendmentsQuery = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol.optional(),
  leg: perpTpslAmendmentLeg.optional(),
  /** Inclusive */
  sinceTs: z.coerce.number().int().nonnegative().optional(),
  /** Inclusive */
  untilTs: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PERP_TPSL_AMENDMENTS_MAX_LIMIT)
    .optional(),
});

/**
 * "The last amend at or before time T": at most one row per leg. **Only
 * position-level protection orders** (position_leg) — attached legs of
 * in-flight orders belong to separate main orders, and taking the "last" by
 * contract would answer with an unrelated order's change; to see an order's
 * attached legs, page the list endpoint by symbol.
 */
export const perpTpslAmendmentsLatestQuery = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  atTs: z.coerce.number().int().nonnegative(),
  leg: perpTpslAmendmentLeg.optional(),
});

/**
 * A claimed exchange-placed child order → the last amend of each leg before
 * it triggered
 */
export const perpTpslAmendmentsAtOrderQuery = z.object({
  localOrderId: z.uuid(),
});

/**
 * Output shared by the three endpoints. When `error` is set `amendments` is
 * always empty — "never amended" and "couldn't query" must be
 * distinguishable (the former says nothing in the UI, the latter offers a
 * retry).
 */
export const perpTpslAmendmentsResult = z.object({
  amendments: z.array(perpTpslAmendment),
  /**
   * The "before" moment (latest / at-order only). at-order takes the child
   * order's exchange-side creation time, i.e. the trigger time.
   */
  atTs: timestampMs.optional(),
  error: z.string().optional(),
});
export type PerpTpslAmendmentsResult = z.infer<typeof perpTpslAmendmentsResult>;
