import type { PerpTpslRule, TpslRule } from '@hoko/schemas';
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
import { hoko, templateModeEnum, templateScopeEnum } from './hoko';
import { users } from './users';

/**
 * TP/SL templates (PRD P0). Template and version, creator, scope, default flag
 * and last use must be persisted for audit, replay and settlement attribution.
 */
export const tpslTemplates = hoko.table(
  'tpsl_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    scope: templateScopeEnum('scope').notNull(),
    mode: templateModeEnum('mode').notNull().default('all'),
    takeProfit: jsonb('take_profit').$type<TpslRule>(),
    stopLoss: jsonb('stop_loss').$type<TpslRule>(),
    /**
     * **Rule list** format (@hoko/schemas rules-schema.ts): mutually
     * exclusive with the single-leg format of the two columns above — rows with
     * rules always have NULL take_profit / stop_loss and false
     * breakeven_after_tp (tpslTemplateUpsert in schema enforces this). Trigger
     * price type is strategy-level and appears only with rules; perp legs in
     * single-leg format always trigger on mark price and leave this NULL.
     */
    rules: jsonb('rules').$type<PerpTpslRule[]>(),
    triggerPriceType: text('trigger_price_type'),
    /**
     * Per-side trigger price type of the rule list's **fixed** rules (#1627,
     * Discussion #1625): TP and SL may sit on different tracks (TP on last,
     * SL on mark). NULL = that side uses `trigger_price_type`, so rows written
     * before these columns plan exactly as before. Trailing rules keep reading
     * `trigger_price_type`. The one reader is `perpRuleTriggerSources` in
     * @hoko/schemas.
     */
    tpTriggerPriceType: text('tp_trigger_price_type'),
    slTriggerPriceType: text('sl_trigger_price_type'),
    // After the first TP fill, the SL moves to breakeven (entry average
    // adjusted for fees); executed by engine
    breakevenAfterTp: boolean('breakeven_after_tp').notNull().default(false),
    trailingStop: boolean('trailing_stop').notNull().default(false),
    laddered: boolean('laddered').notNull().default(false),
    /**
     * @deprecated Audit A5: no longer read or written after merging with
     * isDefault into a single "default strategy" concept (API always writes
     * false, DTO no longer returns it). The column stays for now to avoid a
     * pure-rename migration; drop it with the next schema migration.
     */
    selectedByDefault: boolean('selected_by_default').notNull().default(false),
    /**
     * Ad-hoc strategy (Issue #444): rules entered via the order panel's
     * "自定义…" (Custom…) for **this one order**.
     *
     * Why stored as a template row rather than inlining rules on the order:
     * `template_id` / `template_version` are the repo-wide attribution keys
     * (lot ledger, fill claim, engine executor, ack replay, OCO idempotency
     * key); orders without a template id would need null handling everywhere,
     * and each miss is a silent attribution error. Stored as a row, the order
     * placement chain stays unchanged.
     *
     * The cost is that these rows must not be treated as "strategies": every
     * management-page entry point (list / edit / delete / set default /
     * propagate / count cap) filters them out via api's `mine()`. Rows are
     * insert-only — no edit entry, version is always 1, and the rules frozen
     * on the order always match the row.
     */
    adhoc: boolean('adhoc').notNull().default(false),
    /**
     * Default strategy: at most one per user **per product** (backstopped by
     * the partial unique index below); auto-selected in the order panel
     */
    isDefault: boolean('is_default').notNull().default(false),
    // Incremented on every edit; order records reference a specific version
    version: integer('version').notNull().default(1),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Soft delete, so order attribution keeps working
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    /**
     * At most one default template per user **per product**; concurrent "set
     * as default" is backstopped by the DB.
     *
     * The slot is split by scope: the two order panels already filter strategy
     * lists by product (web `toTemplateOptions` / the perp panel's
     * perpTemplates); with a slot shared across products, a user who set an
     * option default would never have a default strategy in the perp panel,
     * and vice versa.
     */
    uniqueIndex('tpsl_templates_user_default_uq')
      .on(t.userId, t.scope)
      .where(sql`${t.isDefault} and ${t.deletedAt} is null`),
    /**
     * The only entry for fetching rows by user (Issue #468). Previously this
     * table had no user_id index besides the default-strategy partial unique
     * index above, while ad-hoc strategy rows are almost insert-only
     * (referenced ones are never deleted; orphans are soft-deleted by #471's
     * reaper only after 7 idle days; normal trading is one row per order, and
     * deliberate spamming can reach tens of thousands of rows per user per
     * day), so three kinds of hot queries were full sequential scans:
     * - api `mine()` (user_id + adhoc = false + deleted_at IS NULL): strategy
     *   list, edit, delete, set default, count cap — every read/write of the
     *   management page;
     * - ad-hoc strategy dedup (user_id + adhoc = true + deleted_at IS NULL +
     *   jsonb comparison);
     * - ad-hoc strategy 24h quota count (plus a created_at range).
     * The latter two run inside a per-user advisory lock, held for as long as
     * the sequential scan takes.
     *
     * Column order = the common prefix of the three: equality columns user_id,
     * adhoc first, range column created_at last, making the quota count a pure
     * index range scan. `WHERE deleted_at IS NULL` matches the three
     * predicates, so soft-deleted rows stay out of the index. The name is
     * explicit so an auto name doesn't hit PG's silent 63-char truncation.
     */
    index('tpsl_templates_user_adhoc_created_idx')
      .on(t.userId, t.adhoc, t.createdAt)
      .where(sql`${t.deletedAt} is null`),
    // Defense against invalid writes outside the app layer (same style as the
    // CHECKs on orders)
    check(
      'tpsl_templates_trigger_price_type_chk',
      sql`${t.triggerPriceType} is null or ${t.triggerPriceType} in ('last','mark','index')`,
    ),
    check(
      'tpsl_templates_tp_trigger_price_type_chk',
      sql`${t.tpTriggerPriceType} is null or ${t.tpTriggerPriceType} in ('last','mark','index')`,
    ),
    check(
      'tpsl_templates_sl_trigger_price_type_chk',
      sql`${t.slTriggerPriceType} is null or ${t.slTriggerPriceType} in ('last','mark','index')`,
    ),
  ],
);
