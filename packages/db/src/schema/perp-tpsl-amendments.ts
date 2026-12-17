import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { exchangeIdEnum, hoko } from './hoko';
import { users } from './users';

/**
 * Full parameters of a protection leg at one moment (one each for before /
 * after)
 */
export interface PerpTpslAmendmentLegState {
  triggerPrice: string;
  source: 'last' | 'mark' | 'index';
  execution: 'market' | 'limit';
  /** Order price after triggering; absent for market execution */
  orderPrice?: string;
  /**
   * Quantity covered by the leg (present only when readable from the
   * position-level protection order)
   */
  quantity?: string;
}

/**
 * Amend audit for perp **exchange-native** TP/SL legs (Issue #390).
 * Insert-only.
 *
 * ## Why a separate table instead of writing back `orders.raw.tpsl`
 * Amending an attached stop-loss on a position (`amendPerpPositionTpsl`) used
 * to patch only the `perp_positions.tpsl` mirror — that table is fully rebuilt
 * every sync and a leg vanishes from the mirror once it triggers, so "which
 * parameters were resting at trigger time" was **nowhere to be found** locally
 * (production case: Bitget MUBARAK, SL triggered after a price amend, and the
 * amended trigger price left no local trace at all; it could only be inferred
 * from the fill price).
 *
 * Not writing back `raw.tpsl` was decided after reviewing all readers:
 * - **Ownership doesn't hold**: on Bitget a position-level protection order is
 *   an attribute of the position, not of any one main order (after several
 *   orders with presets on the same contract, the exchange keeps only the
 *   last one), and no field points back to a main order; pinning it on some
 *   order would fabricate lineage;
 * - **It would flip the claim's strategy attribution**: claim-orders'
 *   `strategyOf` treats "empty frozen declaration on the main order" as a
 *   mirror-only parent that doesn't inherit template_id. Writing raw.tpsl on
 *   such orders would credit legs added later / placed in the exchange app to
 *   that original template's record once they trigger;
 * - The history list's `perpTpsl` and idempotent replay acks both read "what
 *   this order declared"; price amends after the fill don't belong to the
 *   order.
 * Claim trigger-price fingerprinting **also reads it** (#397, the third
 * fingerprint source): after an amend the mirror is patched immediately
 * (patchPositionTpslMirror), but that only patches **existing** snapshot rows
 * — when "open → amend SL → trigger" falls within one sync interval the
 * snapshot doesn't exist yet, and the amended price lives only in this table.
 * See amendedLegs in api/lib/claim-orders for how it's read: only as a
 * candidate price; attribution still has to pass tolerance and uniqueness.
 *
 * ## Two kinds of target
 * - `position_leg`: the protection order on the position after the fill (OKX
 *   algo / Bitget tpsl row); `exchange_order_id` is that protection order's
 *   id;
 * - `order_attached`: attached legs of an in-flight order
 *   (`amendPerpOrderTpsl`). That chain already writes back `raw.tpsl` as a
 *   whole group, but keeps only the latest version; this adds **every**
 *   amendment. `exchange_order_id` is the main order's exchange id, and
 *   `local_order_id` is set.
 *
 * ## outcome
 * `accepted` = explicitly accepted by the exchange; `ack_unknown` = timeout /
 * network / upstream unavailable, unknown whether the amend took effect —
 * exactly the records reconciliation needs most; not recording them amounts
 * to "never amended". Explicit rejections (bad params, order gone,
 * permission, rate limit) aren't recorded: nothing changed on the exchange.
 *
 * `ack_unknown` errs on the side of recording more: it does **not** guarantee
 * the request was actually sent (failures in adapter steps before sending land
 * here too), so read it only as "to be verified", never as "amended".
 *
 * `after` is **the value sent after local directional tick alignment** (the
 * adapter still rounds on the same grid, a no-op when contract metadata is
 * available), not a read-back after the amend.
 */
export const perpTpslAmendments = hoko.table(
  'perp_tpsl_amendments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    // Foreign key explicitly named (see table config): the auto name is 64
    // chars, beyond PG's 63, and would be silently truncated
    exchangeAccountId: uuid('exchange_account_id').notNull(),
    exchange: exchangeIdEnum('exchange').notNull(),
    // Frozen snapshot, same reason as orders.simulated: a rebind flipping the
    // account environment must not retroactively rewrite history
    simulated: boolean('simulated').notNull().default(false),
    symbol: text('symbol').notNull(),
    /**
     * Which position side is protected. **Not necessarily what the exchange
     * says**: when the exchange gives no side (net mode) it comes from the
     * local position snapshot, failing that from a live position query
     * (positionSideFor); null when neither can tell. Always null for the
     * in-flight order kind (the main order's side can't determine the position
     * side).
     */
    positionSide: text('position_side', { enum: ['long', 'short'] }),
    /**
     * `plan_attached` (2026-09-25 review item 21): amendments to legs attached
     * to a **plan order**. After triggering, attached legs become a
     * position-level oco, and when claiming child orders
     * `perpTpslAmendmentsAtOrder` looks this kind up via the child's
     * `plan_request_id` → ledger `plan_order_id`; previously this carrier
     * wasn't audited, so an SL price amended on the plan order before
     * triggering left no record (the hole #390 meant to plug).
     * `exchange_order_id` holds the plan order's exchange algo id;
     * `local_order_id` is always null.
     */
    target: text('target', {
      enum: ['position_leg', 'order_attached', 'plan_attached'],
    }).notNull(),
    exchangeOrderId: text('exchange_order_id').notNull(),
    /**
     * Local main order (`order_attached` only). A logical foreign key without a
     * constraint, same reason as orders.parent_order_id: audit rows must not
     * block the cleanup order of orders.
     */
    localOrderId: uuid('local_order_id'),
    /**
     * This protection order's own client order id (OKX attached leg = main
     * order clOrdId, usable to look up ownership; always null on Bitget).
     * **Recorded, never parsed**: ownership isn't decided in this table.
     */
    legClientOrderId: text('leg_client_order_id'),
    leg: text('leg', { enum: ['takeProfit', 'stopLoss'] }).notNull(),
    /** Before; null when a leg is added to an in-flight order */
    before: jsonb('before').$type<PerpTpslAmendmentLegState>(),
    /** After; null when a leg is removed */
    after: jsonb('after').$type<PerpTpslAmendmentLegState>(),
    outcome: text('outcome', { enum: ['accepted', 'ack_unknown'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.exchangeAccountId],
      foreignColumns: [exchangeAccounts.id],
      name: 'perp_tpsl_amendments_account_fk',
    }),
    check(
      'perp_tpsl_amendments_target_chk',
      sql`${t.target} in ('position_leg','order_attached','plan_attached')`,
    ),
    check(
      'perp_tpsl_amendments_outcome_chk',
      sql`${t.outcome} in ('accepted','ack_unknown')`,
    ),
    check(
      'perp_tpsl_amendments_leg_chk',
      sql`${t.leg} in ('takeProfit','stopLoss')`,
    ),
    // The reconciliation question: for this account and contract, what was the
    // last amendment before a given time
    index('perp_tpsl_amendments_account_symbol_idx').on(
      t.exchangeAccountId,
      t.symbol,
      t.createdAt.desc(),
    ),
  ],
);
