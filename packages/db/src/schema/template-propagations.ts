import type { TpslRule } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { orders } from './orders';
import { tpslTemplates } from './tpsl-templates';
import { users } from './users';

/**
 * **Propagation run** after a template edit (immutable run + per-order item
 * model).
 *
 * Why not "scan and update in-flight orders while editing": a failed retry
 * would rescan in-flight orders — wrongly pulling orders placed after the PUT
 * into the propagation, amending already-succeeded orders again and appending
 * duplicate history; and if the template is bumped again during a long run,
 * the same propagation would **mix two versions of the rules**.
 *
 * The executor is **engine's long-running worker**, not an api request: 50
 * orders × two Redis locks per order + a transaction would hit the reverse
 * proxy timeout, and the in-between shape "run synchronously + heartbeat
 * takeover" is self-contradictory (the heartbeat merely patches "the executor
 * is in the wrong place"). api only creates the run in a transaction and
 * immediately returns 202.
 */
export const templatePropagations = hoko.table(
  'template_propagations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    templateId: uuid('template_id')
      .notNull()
      .references(() => tpslTemplates.id),
    fromVersion: integer('from_version').notNull(),
    toVersion: integer('to_version').notNull(),
    /**
     * **Frozen verbatim target rules** (including name/mode/scope and other
     * fields written into legs or order attribution).
     * Execution and retry read only this column; **joining the template's
     * current row is forbidden** — otherwise, if the template is edited again
     * during a long run, the first half of the run is amended per v3 and the
     * second half per v4, and the toVersion seen by later audits is false.
     */
    targetRules: jsonb('target_rules')
      .$type<{
        name: string;
        mode: 'novice' | 'pro' | 'all';
        scope: 'option' | 'perp';
        takeProfit?: TpslRule | null;
        stopLoss?: TpslRule | null;
        breakevenAfterTp: boolean;
      }>()
      .notNull(),
    /**
     * `pending | running | partial | done | abandoned`.
     *
     * **No `failed` terminal state**: anything with replayable items is
     * `partial` (retryable, holds the slot), all finalized is `done`, and
     * explicitly abandoned by the user is `abandoned`. This keeps the
     * "slot-holding set" and the "retryable set" identical — otherwise a failed
     * run would not hold the slot yet still be retryable, "retry old run" and
     * "create new run" could coexist, and two runs would amend the same orders'
     * legs at once.
     */
    status: text('status').notNull().default('pending'),
    /**
     * Lease holder and token (fencing): when a stale owner wakes up the epoch
     * has changed, so its writes are bound to fail
     */
    leaseOwner: text('lease_owner'),
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    epoch: integer('epoch').notNull().default(0),
    /**
     * Times reclaimed/retried by the reaper; past the limit it stays partial +
     * alerts, and is **never auto-finalized**
     */
    attempt: integer('attempt').notNull().default(0),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    /**
     * Only one **unfinished** run per template at a time. The three states are
     * identical to the "retryable set" (see the status comment). The worker
     * claims runs on two conditions: pending, or lease expired.
     */
    uniqueIndex('template_propagations_active_uq')
      .on(t.templateId)
      .where(sql`${t.status} in ('pending','running','partial')`),
    index('template_propagations_status_idx').on(t.status),
  ],
);

/**
 * **One order** in the propagation list. The list is snapshotted once when the
 * run is created — execution then uses only frozen values and never rescans
 * the database: orders placed after the PUT (already on the new version)
 * naturally stay out of the list.
 */
export const templatePropagationItems = hoko.table(
  'template_propagation_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => templatePropagations.id),
    localOrderId: uuid('local_order_id')
      .notNull()
      .references(() => orders.id),
    /** pending | succeeded | failed | skipped */
    status: text('status').notNull().default('pending'),
    /**
     * Handling decided and frozen when the list is built: same shape → per-leg
     * amend; reshaped → the rebind body (all or nothing). Deciding at execution
     * time would use "the legs at that time", a different source than the list.
     */
    frozenMode: text('frozen_mode').notNull(),
    /**
     * The item's own starting point (audit must be able to read "from which
     * version to which")
     */
    fromVersion: integer('from_version').notNull(),
    fromRules: jsonb('from_rules'),
    /**
     * Hash of the order's live leg specs when the item was created. The
     * comparison **must happen under the lock and be part of the UPDATE
     * condition** — "compare then update" is TOCTOU, and even the first
     * execution has a window (the user may have changed legs between run
     * creation and execution). On mismatch it is atomically reclassified as
     * `skipped(source_changed)`.
     */
    sourceSpecHash: text('source_spec_hash'),
    /**
     * Legs skipped on the amend path (leg id + reason). Recording only
     * succeeded would hide "this order was actually only half amended" from
     * audits, and complaints couldn't establish which leg missed the new rules.
     */
    skippedLegs:
      jsonb('skipped_legs').$type<
        { conditionalOrderId: string; reason: string }[]
      >(),
    error: text('error'),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    /** List dedup: an order may appear only once in a run */
    uniqueIndex('template_propagation_items_run_order_uq').on(
      t.runId,
      t.localOrderId,
    ),
    index('template_propagation_items_run_status_idx').on(t.runId, t.status),
  ],
);
