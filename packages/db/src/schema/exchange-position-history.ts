import {
  boolean,
  foreignKey,
  index,
  numeric,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { exchangeIdEnum, hoko } from './hoko';
import { users } from './users';

/**
 * Perp position lifecycles as the exchange books them (#1284; OKX
 * `positions-history`, Bitget `history-position`, via the adapters'
 * `getPositionHistory`).
 *
 * ## Why store them
 * The review page groups positions from the local lot ledger and takes each
 * position's **funding** from here: funding bills carry no position side,
 * so with both sides of a symbol open they can't be told apart, while the
 * exchange already totals funding per lifecycle (Discussion #1279). The
 * exchanges keep these for only 3 months / 90 days — not stored, they're
 * gone.
 *
 * These rows are **not** review rows themselves: exchanges without the
 * endpoint and history past retention would vanish, and the local
 * "unattributable" rule would be bypassed.
 *
 * ## Why upsert, unlike funding_payments
 * A record **changes after it first appears**: OKX lists a position on its
 * first partial close (type=1) and rewrites the same record (same posId and
 * cTime) to fully closed on the last, with fee / funding still moving. So
 * writes upsert on (account, record_key) and only overwrite when the
 * exchange's update time is newer. funding_payments' onConflictDoNothing
 * would freeze the first, wrong value forever — exactly how #1280's zeros
 * could never be corrected by a resync.
 */
export const exchangePositionHistory = hoko.table(
  'exchange_position_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    // FK declared in extras with a short name: the generated one
    // (`exchange_position_history_exchange_account_id_exchange_accounts_id_fk`,
    // 69 chars) passes PG's 63-char limit and would be silently truncated
    exchangeAccountId: uuid('exchange_account_id').notNull(),
    exchange: exchangeIdEnum('exchange').notNull(),
    // Frozen snapshot, same reason as funding_payments.simulated
    simulated: boolean('simulated').notNull().default(false),
    symbol: text('symbol').notNull(), // unified symbol (InstrumentRef.symbol)
    /**
     * Exchange-side lifecycle key: OKX `posId:cTime` (posId is reused across
     * lifecycles), Bitget `positionId`
     */
    recordKey: text('record_key').notNull(),
    side: text('side', { enum: ['long', 'short'] }).notNull(),
    marginMode: text('margin_mode', { enum: ['cross', 'isolated'] }).notNull(),
    /** Lifecycle ended (OKX type 2/3/4/6; Bitget lists only ended ones) */
    closed: boolean('closed').notNull(),
    /** Lifecycle start (OKX cTime / Bitget createdTime): the pairing key */
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    /**
     * The exchange's last update (OKX uTime / Bitget updatedTime); for a
     * closed record, the close time. Upsert overwrites only when newer.
     */
    exchangeUpdatedAt: timestamp('exchange_updated_at', {
      withTimezone: true,
    }).notNull(),
    // Base quantities; NULL when the adapter couldn't convert contracts
    openQuantity: numeric('open_quantity'),
    closedQuantity: numeric('closed_quantity'),
    openAvgPrice: numeric('open_avg_price'),
    closeAvgPrice: numeric('close_avg_price'),
    /**
     * Money fields: **signed raw booked values** (negative = we paid), never
     * abs — same contract as funding_payments.amount
     */
    pnl: numeric('pnl').notNull(),
    fee: numeric('fee').notNull(),
    funding: numeric('funding').notNull(),
    liquidationPenalty: numeric('liquidation_penalty'),
    /** The exchange's own net result, for reconciliation only */
    netPnl: numeric('net_pnl'),
    currency: text('currency').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.exchangeAccountId],
      foreignColumns: [exchangeAccounts.id],
      name: 'exchange_position_history_account_fk',
    }),
    // Upsert target: one row per exchange lifecycle per account
    uniqueIndex('exchange_position_history_account_record_uq').on(
      t.exchangeAccountId,
      t.recordKey,
    ),
    // Pairing with local positions: (account, symbol, side, margin mode) +
    // opened_at within a tolerance
    index('exchange_position_history_pair_idx').on(
      t.exchangeAccountId,
      t.symbol,
      t.side,
      t.marginMode,
      t.openedAt,
    ),
  ],
);
