import type { Position } from '@hoko/schemas';
import { jsonb, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { exchangeIdEnum, hoko } from './hoko';
import { users } from './users';

/**
 * Option position snapshot: local mirror of the exchange's open contracts (the
 * read source for the panel's "当前仓位" (Current positions)).
 * Opening/closing and PnL all happen on the exchange side; this table is only
 * the latest sync snapshot — each sync rebuilds it per account (delete old,
 * insert new), and syncedAt is the snapshot time, which the UI uses to show
 * data freshness.
 */
export const optionPositions = hoko.table(
  'option_positions',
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
    // Unified Position snapshot, stored and read back as is
    data: jsonb('data').$type<Position>().notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('option_positions_account_symbol_side_idx').on(
      t.exchangeAccountId,
      t.symbol,
      t.side,
    ),
  ],
);
