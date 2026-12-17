import type {
  ConditionalSpec,
  ConditionalSpecHistoryEntry,
  ConditionalState,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import {
  conditionalKindEnum,
  conditionalStatusEnum,
  exchangeIdEnum,
  hoko,
  marketTypeEnum,
} from './hoko';
import { orders } from './orders';
import { perpPlanOrderRequests } from './perp-plan-orders';
import { users } from './users';

/**
 * Platform-side conditional orders (the work queue of engine
 * conditional-orders/monitor): option TP/SL deferred legs, pro-mode entry
 * trigger price, and timed close.
 *
 * Rules are snapshotted whole into spec at creation (absolute trigger price /
 * execution mode / ratio / trailing params and entry order params), and engine
 * executes only from the snapshot — later template edits don't affect
 * confirmed orders.
 * state is engine runtime state (trailing extremum, breakeven ratchet, retry
 * count), resumed from the database after a crash.
 */
export const conditionalOrders = hoko.table(
  'conditional_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    marketType: marketTypeEnum('market_type').notNull(),
    symbol: text('symbol').notNull(), // unified symbol (InstrumentRef.symbol)
    kind: conditionalKindEnum('kind').notNull(),
    status: conditionalStatusEnum('status').notNull().default('pending'),
    /**
     * Owning opening order (tp/sl/timed_close attach to its fills and
     * position; entry has none)
     */
    sourceOrderId: uuid('source_order_id').references(() => orders.id),
    /**
     * Owning **plan order ledger row** (`perp_plan_order_requests.id`) —
     * platform legs attached to a plan order have no `orders` row to attach to
     * at placement time (the exchange places the execution order only on
     * trigger), so ownership is designated by this first.
     *
     * **Coexists with `source_order_id`; not either-or**: plan_request_id comes
     * first (legs pre-created in the same transaction as the ledger
     * placeholder), and source_order_id is filled in after the trigger is
     * claimed (backfilled by the claim core, see claimChildOrders in
     * @hoko/tpsl-domain). "Who owns this leg" is decided with
     * **source_order_id first, plan_request_id as fallback** — once bound to
     * the source order, activation / re-anchoring / base freezing all go
     * through the existing chain, identical to attached platform legs.
     *
     * These legs' `group_id` is **the ledger row id** (the group unique index
     * on tp/sl legs only constrains entry/timed_close, so multi-tier TPs don't
     * collide); the breakeven ratchet and staged reaping still find sibling
     * legs by group_id as before.
     */
    planRequestId: uuid('plan_request_id'),
    /**
     * Group of conditional orders from the same placement (basis for in-group
     * linkage: breakeven ratchet / entry + timed close)
     */
    groupId: uuid('group_id'),
    /**
     * Idempotency key (pre-generated) of the order placed on trigger: engine
     * crash recovery reconciles with the exchange by it
     */
    clientOrderId: text('client_order_id').notNull().unique(),
    spec: jsonb('spec').$type<ConditionalSpec>().notNull(),
    state: jsonb('state').$type<ConditionalState>(),
    /** Scheduled trigger time (close time for timed_close) */
    triggerAt: timestamp('trigger_at', { withTimezone: true }),
    /**
     * Contract expiry: rows not triggered by expiry are finalized as expired by
     * engine
     */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /**
     * Pointer to the **latest generation** of placed child orders (for panel
     * navigation / troubleshooting).
     *
     * Semantics downgraded: a leg may place several generations of child
     * orders and this column is overwritten on reactivate, so **no check may
     * read it** ("any in-flight child orders" is keyed on
     * orders.conditional_order_id, see hasInFlightChildOrders /
     * childOrdersForLegs).
     */
    triggeredOrderId: uuid('triggered_order_id').references(() => orders.id),
    /**
     * Plan order idempotency identity: deterministically derived from (userId,
     * Idempotency-Key). Hitting the unique constraint = replay; the existing
     * group is read back and the original ack returned.
     */
    clientRef: text('client_ref'),
    /**
     * Idempotent request digest: same client_ref with a different payload is
     * always 409 (same basis as orders.request_digest)
     */
    requestDigest: text('request_digest'),
    /**
     * Optimistic lock version. **Every** write to this row (engine state
     * advances and api amend/rebind/propagation) must include
     * `WHERE revision = <value read>` and `+1`.
     *
     * Why state advances need it too: CAS only stops "two simultaneous writes
     * overwriting each other", but if engine keeps advancing from a stale
     * in-memory snapshot after the user changed spec, the change is silently
     * rolled back. When it misses (0 rows affected) always skip and re-read
     * next round; **do not** change it to an unconditional overwrite.
     */
    revision: integer('revision').notNull().default(0),
    /**
     * When spec was last rewritten (for display; ordering follows revision)
     */
    amendedAt: timestamp('amended_at', { withTimezone: true }),
    /** Spec change history (append-only, never overwrites history) */
    specHistory: jsonb('spec_history').$type<ConditionalSpecHistoryEntry[]>(),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // engine's main scan query: fetch active rows by status
    // (pending/active/triggered)
    index('conditional_orders_status_idx').on(t.status),
    index('conditional_orders_source_order_idx').on(t.sourceOrderId),
    /**
     * Foreign key explicitly named: drizzle's auto-generated
     * `conditional_orders_plan_request_id_perp_plan_order_requests_id_fk`
     * is 66 chars, which PG **silently truncates to 63** (just a NOTICE) — the
     * real name in the database then diverges from the schema/snapshot name,
     * and a later DROP/rebuild by name misses.
     */
    foreignKey({
      columns: [t.planRequestId],
      foreignColumns: [perpPlanOrderRequests.id],
      name: 'conditional_orders_plan_request_fk',
    }),
    /**
     * Reverse lookup of plan order platform legs (claim backfilling
     * source_order_id, cancel cascade, and engine advancing by ledger status
     * all enter through this column). Partial index: it is null for the vast
     * majority of legs.
     */
    index('conditional_orders_plan_request_idx')
      .on(t.planRequestId)
      .where(sql`${t.planRequestId} is not null`),
    // Plan order idempotency: one group per (user, Idempotency-Key)
    uniqueIndex('conditional_orders_client_ref_uq')
      .on(t.clientRef)
      .where(sql`${t.clientRef} is not null`),
    /**
     * At most one entry and one timed_close per entry group (the idempotency
     * basis for the two inserts created in one transaction; a retry after a
     * mid-way crash converges naturally).
     *
     * **The WHERE clause is correctness, not optimization**: tp/sl legs'
     * groupId is the orderId, and laddered TP inserts several kind='tp' rows in
     * one batch insert (with different stageIndex). As a full-table unique
     * index, the second tier of a 2+ tier TP hits the constraint → the whole
     * batch insert fails → and this path "doesn't roll back the main order on
     * failure, only alerts", so the user gets a naked order they believe is
     * protected.
     */
    uniqueIndex('conditional_orders_group_kind_uq')
      .on(t.groupId, t.kind)
      .where(sql`${t.kind} in ('entry','timed_close')`),
  ],
);
