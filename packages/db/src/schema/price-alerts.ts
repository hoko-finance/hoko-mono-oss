import type { PriceAlert } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * Chart price alerts, phase 2 (#2025, epic #2019): the records phase 1 kept
 * in the browser, now on the server so engine can evaluate them while no
 * page is open.
 *
 * ## The record is one jsonb, validated by `priceAlert`
 * The shape grew three times in a week (#2020, #2051, #2025's channels) and
 * every field is read only as a whole by `@hoko/price-alerts`; a column per
 * field would make each of those a migration for no query that needs it.
 * `doc` is the full `PriceAlert` (its `id` and `status` included), written
 * only after `priceAlert` accepts it; readers parse it again and skip a row
 * that fails (logged), never throw.
 *
 * ## Projection columns
 * `exchange` / `env` / `symbol` / `status` copy the doc's values and are
 * rewritten with it in the same statement (api lib/price-alerts.ts and
 * engine price-alerts are the only writers). They exist for engine's load
 * (`status in ('active','paused')`) and the per-contract subscription set,
 * not as a second source of truth.
 *
 * ## `revision`
 * Two writers: api (the user's edits) and engine (firings, expiry). Each
 * write bumps it; engine records a firing under `select … for update` and
 * re-checks the current doc (`recordAlertFiring`), so an edit or pause that
 * landed after the tick wins.
 *
 * ## `id`
 * The alert's own uuid, made by the browser (as in phase 1), not by the
 * database: importing the phase-1 list is then idempotent by id, and a
 * retried create can't make a second alert.
 *
 * Open-source object (not under schema/cloud/).
 */
export const priceAlerts = hoko.table(
  'price_alerts',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchange: text('exchange').notNull(),
    env: text('env').notNull(),
    symbol: text('symbol').notNull(),
    status: text('status').notNull(),
    doc: jsonb('doc').$type<PriceAlert>().notNull(),
    revision: integer('revision').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('price_alerts_user_idx').on(t.userId),
    // engine's load: every alert that may fire or expire
    index('price_alerts_status_idx').on(t.status),
    check('price_alerts_env_chk', sql`${t.env} in ('live', 'demo')`),
    check(
      'price_alerts_status_chk',
      sql`${t.status} in ('active', 'paused', 'triggered', 'expired')`,
    ),
  ],
);

/**
 * One row per firing (#2025): the panel's "recent firings" (#2024) read
 * from here, so the ones that rang while no page was open show up too.
 * Written by engine in the same transaction as the alert's update.
 *
 * `alert_id` deliberately has **no foreign key**: the log is a record of
 * what happened and outlives the alert (phase 1 kept a deleted alert's
 * lines as well). Owned by `user_id`. Bounded per user: engine deletes
 * all but the newest few hundred after each insert (an `every` alert with a
 * 1 s cooldown on a choppy line would otherwise write a row a second).
 */
export const priceAlertFirings = hoko.table(
  'price_alert_firings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    alertId: uuid('alert_id').notNull(),
    firedAt: timestamp('fired_at', {
      withTimezone: true,
      precision: 3,
    }).notNull(),
    exchange: text('exchange').notNull(),
    env: text('env').notNull(),
    symbol: text('symbol').notNull(),
    price: doublePrecision('price').notNull(),
    level: doublePrecision('level').notNull(),
    direction: text('direction').notNull(),
    late: boolean('late').notNull().default(false),
  },
  (t) => [
    index('price_alert_firings_user_fired_idx').on(t.userId, t.firedAt),
    check(
      'price_alert_firings_direction_chk',
      sql`${t.direction} in ('up', 'down')`,
    ),
  ],
);
