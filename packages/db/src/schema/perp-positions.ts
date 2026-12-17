import type {
  Position,
  PositionTpslLeg,
  TriggeredTpslOrder,
} from '@hoko/schemas';
import { jsonb, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { exchangeIdEnum, hoko } from './hoko';
import { users } from './users';

/**
 * Perp position snapshot: local mirror of the exchange's open contracts (the
 * read source for the panel's "当前仓位" (Current positions)).
 * Same shape and strategy as option_positions — each sync rebuilds it per
 * account (delete old, insert new), and syncedAt is the snapshot time, which
 * the UI uses to show data freshness.
 *
 * **Positions are a full mirror with no attribution filter**: unlike the
 * product decision that "orders mirror only those placed via Hoko", positions
 * have no notion of attribution on the exchange — a contract's position is
 * built jointly from Hoko orders and orders the user placed in the exchange
 * app, as one indivisible record. Filtering by Hoko orders is impossible, and
 * would also distort **account-level** numbers like liquidation price and
 * margin.
 */
export const perpPositions = hoko.table(
  'perp_positions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    symbol: text('symbol').notNull(), // unified symbol (InstrumentRef.symbol)
    side: text('side', { enum: ['long', 'short'] }).notNull(),
    /**
     * Margin mode. **Must be in the unique index**: the same contract and side
     * can have both a cross and an isolated position at once (that is exactly
     * why the close chain's `margin_mode_required` rejection exists). Outside
     * the index, the two positions would overwrite each other on sync, the
     * panel would show one fewer, and a close would hit the wrong target.
     *
     * Position.marginMode is optional and defaults to 'cross' when stored:
     * this column is in the unique index, and PG NULLs never equal each
     * other — leaving NULL would disable the index entirely for such rows.
     */
    marginMode: text('margin_mode', { enum: ['cross', 'isolated'] })
      .notNull()
      .default('cross'),
    // Unified Position snapshot, stored and read back as is
    data: jsonb('data').$type<Position>().notNull(),
    /**
     * TP/SL legs currently resting on the exchange side. **Three states; NULL
     * and `[]` must not be merged**:
     * - `[...]` these legs are resting;
     * - `[]`    read successfully, the position truly has no protection;
     * - `NULL`  **not read** (the exchange doesn't implement
     *           getPositionTpsl, the read failed, or an old snapshot from
     *           before this column shipped).
     *
     * Writing NULL as `[]` is the most expensive bug on this table: the panel
     * would show a position with a stop-loss as "无保护" (Unprotected), the
     * user's first reaction is to add another, and the same position ends up
     * with two stop-losses. The corresponding guard on the sync side is in
     * perp-activity: if the batch read fails, nothing in the batch is written.
     */
    tpsl: jsonb('tpsl').$type<PositionTpslLeg[]>(),
    /**
     * Protection legs that have triggered, whose exchange-placed close orders
     * are **still resting unfilled** (#421; semantics in triggeredTpslOrder in
     * schemas). Computed from current orders by the full sync; the fast path
     * doesn't touch it.
     * NULL = not computed (rows first created by the fast path, old snapshots
     * from before this column shipped), `[]` = none.
     */
    triggeredTpsl: jsonb('triggered_tpsl').$type<TriggeredTpslOrder[]>(),
    syncedAt: timestamp('synced_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('perp_positions_account_symbol_side_mode_idx').on(
      t.exchangeAccountId,
      t.symbol,
      t.side,
      t.marginMode,
    ),
  ],
);
