import { sql } from 'drizzle-orm';
import {
  check,
  integer,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * Watchlist instruments (the "自选" (Watchlist) tab of the instrument picker
 * dropdown).
 *
 * **One row per favorite, not a jsonb array column**: favorite/unfavorite is
 * a single toggle (see setWatchlistItemRequest in schemas), and only rows give
 * a unique index as the idempotency backstop — clicking the same symbol twice,
 * or two clients clicking at once, is stopped at the DB layer; an array column
 * needs read-then-write, so concurrent clients are bound to lose a write.
 *
 * **No exchange column**: the watchlist is cross-exchange (rationale in
 * perpWatchlist in schemas). Adding exchange would turn "which coins I watch"
 * into "which coins I watch on which exchange", forcing re-favoriting on every
 * exchange switch.
 *
 * `scope` reserves a product dimension (only 'perp' for now): option
 * granularity differs from perp contracts (there you pick an underlying like
 * BTC/ETH, not a single contract); when options come in it is a new scope
 * value, with no further table migration.
 */
/**
 * Watchlist groups (#2276): named sections of the watchlist, ordered by hand.
 *
 * "未分组" (Ungrouped) is **not** a row here: it is the items whose
 * `group_id` is NULL, so there is exactly one and it can't be renamed,
 * deleted or moved (it always sorts last). Its name is therefore reserved
 * for groups (schemas' watchlistGroupNameProblem).
 *
 * `name_key` is the name as compared (trimmed, lower-cased), computed by the
 * api with the same function the web uses to warn before saving; the unique
 * index on it is what actually stops two devices creating "美股" and "美股 "
 * at once.
 */
export const watchlistGroups = hoko.table(
  'watchlist_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** Same product dimension as watchlist_items.scope (only 'perp') */
    scope: text('scope').notNull(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    /** 0..n-1, written as a whole by PUT /preferences/watchlist/groups/order */
    sortKey: integer('sort_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('watchlist_groups_user_scope_name_uq').on(
      t.userId,
      t.scope,
      t.nameKey,
    ),
    check('watchlist_groups_scope_chk', sql`${t.scope} in ('perp')`),
  ],
);

export const watchlistItems = hoko.table(
  'watchlist_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    scope: text('scope').notNull(),
    /**
     * Unified symbol (`BTC-USDT-PERP`). Validated at the API layer (perpSymbol
     * in schemas)
     */
    symbol: text('symbol').notNull(),
    /**
     * Position (#1854, Discussion #1773): 0..n-1 written as a whole by
     * PUT /preferences/watchlist/order, and max + 1 for every new star (a new
     * star is appended, 2026-12-03; it used to stay NULL and land on top).
     * **Nullable, no backfill**: NULL is a row from before stars got a key,
     * and reads sort NULLs first, then by star time descending — so an
     * existing list keeps exactly the order it had.
     */
    sortKey: integer('sort_key'),
    /**
     * Group (#2276). NULL = "未分组" (Ungrouped); no backfill, so every
     * existing star starts there and the list reads as before. Deleting a
     * group sets it back to NULL (the stars stay, they just lose the group)
     */
    groupId: uuid('group_id').references(() => watchlistGroups.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // Source of truth for idempotency: a favorite is present/absent, so a given
    // (user, scope, instrument) can have only one row
    uniqueIndex('watchlist_items_user_scope_symbol_uq').on(
      t.userId,
      t.scope,
      t.symbol,
    ),
    check('watchlist_items_scope_chk', sql`${t.scope} in ('perp')`),
  ],
);
