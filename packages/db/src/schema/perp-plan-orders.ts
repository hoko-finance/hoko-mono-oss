import type { PerpPlanOrder } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { exchangeIdEnum, hoko } from './hoko';
import { users } from './users';

/**
 * **Idempotency ledger** for perp plan orders.
 *
 * This table is not an "orders table" — it answers only one question: **have
 * I processed this Idempotency-Key, and what was the result last time**. The
 * panel list reads the perp_plan_orders snapshot table below, not this; this
 * one contains rejected / ack_unknown requests that never reached the
 * exchange, and reading it as a list would show conditional orders that don't
 * exist. The division between the two tables is in the perp_plan_orders
 * comment.
 *
 * Why exchange-side clientOid can't be relied on for dedup:
 * - Bitget's place-strategy-order (type=trigger) does **not guarantee**
 *   clientOid idempotency; resending the same clientOid creates a second plan
 *   order;
 * - The local 10-second timeout throws a plain Error while the exchange may
 *   already have accepted — without a local ledger "never sent" can't be told
 *   from "sent but no ack received", and a retry places a duplicate.
 *
 * A separate table rather than reusing conditional_orders: that table is
 * engine's work queue (scanned and executed by status), and putting
 * exchange-native trigger orders in it would have engine pick them up as its
 * own work.
 */
export const perpPlanOrderRequests = hoko.table(
  'perp_plan_order_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    symbol: text('symbol').notNull(),
    /**
     * Idempotency identity: deterministically derived from (userId,
     * Idempotency-Key), and also the clientOid sent to the exchange. The unique
     * constraint is the pivot of the whole mechanism — an insert hitting it
     * means "this is a replay".
     */
    clientOrderId: text('client_order_id').notNull().unique(),
    /**
     * Request digest: same client_order_id with a different payload is always
     * 409 (same basis as orders.request_digest)
     */
    requestDigest: text('request_digest').notNull(),
    /**
     * Snapshot of the order intent sent to the exchange (symbol / side /
     * quantity / aligned trigger price / execution mode…), **written at
     * placeholder time**, without waiting for the ack, and **kept in step by
     * amendPerpPlanOrder** (size / trigger price / execution / source follow
     * a successful amend; `request_digest` does not — it describes the
     * placement request). A snapshot left at the placed size stopped
     * matching the child order once the user amended the size (2026-10-31),
     * so the stop-loss that closed the position was never claimed.
     *
     * It exists as **the third key for ownership determination**. The first
     * two keys fail together in one case: Bitget trigger plan orders don't
     * read back clientOid (docs say it only applies to type=tpsl), and a row
     * whose placement timed out sits at ack_unknown with no ack at all, so
     * plan_order_id is empty too. The order is really resting on the exchange
     * yet can't be claimed — never visible in the panel, impossible to cancel
     * in the product. With this snapshot it can be claimed by "same account +
     * same contract + same quantity + same trigger price" (see
     * planIntentMatches in perp-plan.indexPlanLedger).
     *
     * Division of labor with request_digest: the digest is an **irreversible**
     * hash that can only answer "did the params change", not "is this order on
     * the exchange mine".
     *
     * Also the side / reduceOnly source for ack_unknown rows (result is null;
     * previously these had to be left empty).
     */
    request: jsonb('request'),
    /**
     * Exchange-side plan order id, backfilled once the placement ack arrives
     * (set only for placed).
     *
     * It exists as **the second key for ownership determination**: Bitget's
     * place-strategy-order docs say clientOid is "Only valid when type=tpsl" —
     * for the trigger-type plan orders we place it has no effect even when
     * sent, and the clientOid read back from the open list is empty. Claiming
     * by client_order_id alone, buildPlanRows would discard every Bitget plan
     * order as another client's: really resting on the exchange, never visible
     * in the panel, impossible to cancel in the product. The orderId in the
     * ack is the only identifier guaranteed to come back on this chain, so it
     * is recorded too, and a claim matching either key counts as ours.
     *
     * No unique constraint: one exchange order never appears in two ledger
     * rows (one ledger row per placement), but rejected/ack_unknown rows have
     * no value anyway, and a unique constraint would only add NULL-semantics
     * mental overhead.
     */
    planOrderId: text('plan_order_id'),
    /**
     * pending    just placeholdered, not started (process crashed here →
     *            treated the same as ack_unknown)
     * placed     accepted by the exchange; result holds the raw ack
     * rejected   explicitly rejected (exchange rejected / set-leverage failed);
     *            error is the rejection code; the order was never sent
     * ack_unknown timeout/network: the order **may** have been accepted; must
     *            reconcile with the exchange, never auto-resend
     */
    /**
     * `pending` placeholder → `placed` accepted / `rejected` rejected /
     * `ack_unknown` outcome unknown → **`triggered` triggered on the exchange
     * side, which placed the execution order**.
     *
     * `triggered` was added later (shipped together with "claim
     * exchange-placed child orders"): previously the ledger only knew "it's
     * resting", with nothing after the trigger — the execution order had no
     * order row on-site and its fills matched no local order, so the user's
     * Hoko-set stop-loss took out the position and they saw nothing. When the
     * claim chain attaches the child order it advances to this state, with
     * `orders.plan_request_id` pointing back to this row, each side vouching
     * for the other.
     *
     * **It is terminal**: a plan order triggers only once; the child order
     * then has its own full state machine.
     */
    status: text('status', {
      enum: ['pending', 'placed', 'rejected', 'ack_unknown', 'triggered'],
    })
      .notNull()
      .default('pending'),
    /**
     * The first successful ack (PerpPlanOrderResult); replays return the same
     * copy verbatim
     */
    result: jsonb('result'),
    /** Rejection code for rejected / error summary for ack_unknown */
    error: text('error'),
    /**
     * OCO group (audit R4-3): the TP and SL legs for the same batch of
     * position share one group id.
     *
     * Exchange-side plan orders **don't know about each other** — after the TP
     * triggers and fills, the SL order stays resting as is. It carries
     * reduceOnly, so it won't open a reverse position, but reduceOnly can't
     * prevent "closing other lots, or a same-direction position opened
     * afterwards": the user exits via TP, re-enters, and the leftover SL from
     * the previous round still waits at its old price, cutting the new
     * position the moment price touches it. The user sees a close they never
     * set.
     *
     * Reaping (cancel sibling legs once one leg is gone) runs in every perp
     * sync (see reapSpentOcoGroups in perp-activity): that already reads the
     * full set of the exchange's open plan orders, and "a leg of the group is
     * no longer in that set" is the most reliable check for "it has triggered
     * or been canceled".
     *
     * Nullable: single-leg placements (only TP or only SL) and attachAlgoOrds
     * placed with the main order have no siblings and join no group.
     */
    ocoGroupId: uuid('oco_group_id'),
    /**
     * Order TTL (minutes); null = none. Expiry = `created_at + ttl`, the same
     * basis as orders.ttl_minutes. The exchanges take no expiry on plan
     * orders, so the api's scan (lib/perp-plan-ttl.ts) cancels them.
     */
    ttlMinutes: integer('ttl_minutes'),
    /**
     * When the TTL stopped needing attention: canceled at expiry, or found
     * triggered / canceled by then. The ledger has no canceled state (a
     * canceled plan order stays `placed` forever), so without this mark every
     * expired row would be asked about on the exchange again each scan.
     */
    ttlSettledAt: timestamp('ttl_settled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    /**
     * Defense against invalid writes outside the app layer (same basis as the
     * two CHECKs on orders).
     *
     * This column isn't a mere display field: the WHERE of the **partial
     * index** below is written against its literal values, and reconciliation
     * scans exactly that index. Write a misspelled status and the row neither
     * enters the index nor gets picked up by reconciliation — a plan order
     * that "may already be resting on the exchange" becomes invisible to the
     * system, which is precisely the one reason this table exists. Other
     * status columns in the repo use PG enums (orders / conditional_orders);
     * this table missed that originally.
     */
    check(
      'perp_plan_order_requests_status_chk',
      sql`${t.status} in ('pending','placed','rejected','ack_unknown','triggered')`,
    ),
    // For reconciliation: fetch all "outcome unknown" plan order requests of an
    // account
    index('perp_plan_order_requests_unknown_idx')
      .on(t.exchangeAccountId, t.createdAt)
      .where(sql`${t.status} in ('pending','ack_unknown')`),
    // Second key for ownership (see the plan_order_id comment): each sync looks
    // rows up by exchange-side id
    index('perp_plan_order_requests_plan_order_id_idx')
      .on(t.userId, t.planOrderId)
      .where(sql`${t.planOrderId} is not null`),
    /**
     * OCO reaping scan key: each sync fetches the still-grouped legs per
     * account. Partial index — the vast majority of rows belong to no group
     * (single leg / attached to the main order), so a full index would just
     * add write amplification.
     */
    index('perp_plan_order_requests_oco_idx')
      .on(t.exchangeAccountId, t.ocoGroupId)
      .where(sql`${t.ocoGroupId} is not null`),
    // The expiry scan's set: rows with a TTL not settled yet (a handful)
    index('perp_plan_order_requests_ttl_idx')
      .on(t.createdAt)
      .where(sql`${t.ttlMinutes} is not null and ${t.ttlSettledAt} is null`),
  ],
);

/**
 * **Snapshot table** of perp plan orders (read source of the panel's "条件单"
 * (Conditional orders) tab).
 *
 * Clearly divided from perp_plan_order_requests above; don't mix them:
 * - `perp_plan_order_requests` is the **idempotency ledger**, answering "have
 *   I processed this Idempotency-Key"; written once per request and rarely
 *   touched again, it includes rejected / ack_unknown requests never placed;
 * - this table is the **mirror of the exchange's open plan orders**,
 *   answering "which conditional orders are resting now", fully rebuilt every
 *   sync.
 *
 * The earlier decision "deliberately no snapshot table for plan orders;
 * in-flight state always read live from the exchange" is overturned here,
 * because live reads structurally can't paginate (N exchanges each return
 * everything, with no global order or unified cursor), and exchange history
 * query windows are only a few days. The three panel tables (orders /
 * positions / conditional orders) now share one approach: local reads +
 * background reconciliation.
 *
 * **Only plan orders placed via Hoko are mirrored** (same basis as the orders
 * table): sync aligns them with the ledger above by client_order_id, and
 * unmatched ones are orders the user placed in the exchange app, which don't
 * enter the table.
 */
export const perpPlanOrders = hoko.table(
  'perp_plan_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    symbol: text('symbol').notNull(),
    /** Exchange-side plan order id (used to identify it for cancel) */
    planOrderId: text('plan_order_id').notNull(),
    /**
     * Platform-side idempotency key; aligned with
     * perp_plan_order_requests.client_order_id
     */
    clientOrderId: text('client_order_id'),
    /**
     * Snapshot of the account environment at placement (same basis as
     * orders.simulated; no join to the account table)
     */
    simulated: boolean('simulated').notNull().default(false),
    /**
     * Whole snapshot of the normalized panel row (PerpPlanOrder).
     *
     * Stores the normalized result rather than the raw exchange payload: in
     * Bitget net mode the exchange doesn't read back side / reduceOnly at all,
     * so they're filled from the local ledger (see planLedgerFields in
     * perp-plan.ts). That fill-in runs at sync time and its result lands here;
     * read endpoints return it directly without redoing it on every read.
     */
    data: jsonb('data').$type<PerpPlanOrder>().notNull(),
    /**
     * Exchange-side creation time — **the pagination sort key**, not syncedAt.
     *
     * syncedAt is rewritten to "now" every sync; sorting by it means the whole
     * table shares one value after each sync and cursors break immediately.
     * NULL when the exchange can't return a creation time, with NULLS LAST +
     * id as the fallback in sorting.
     */
    exchangeCreatedAt: timestamp('exchange_created_at', { withTimezone: true }),
    syncedAt: timestamp('synced_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('perp_plan_orders_account_plan_id_uq').on(
      t.exchangeAccountId,
      t.planOrderId,
    ),
    // Panel's main query: cross-exchange read by user + cursor pagination
    // (sort key in the exchangeCreatedAt comment)
    index('perp_plan_orders_user_created_idx').on(
      t.userId,
      t.exchangeCreatedAt.desc(),
      t.id.desc(),
    ),
  ],
);
