import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  jsonb,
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
 * Settlement ledger for option expiry delivery/exercise (TODO
 * "到期交割结算入账" (Book expiry settlements)).
 *
 * Why this table is required: at expiry the exchange cancels all resting
 * orders and settles positions at the settlement price, while the three local
 * chains (orders finalization / conditional orders finalized as expired /
 * position snapshot vanishing after a full rebuild) only "finalize" — the
 * actual PnL of the settlement had no on-site record at all; ITM settlement
 * credits and OTM zeroing both looked like "the position vanished", and live
 * statistics missed that PnL.
 *
 * The source is the **exchange-side settlement ledger** (OKX bill
 * delivery/exercise types, Deribit settlement history), with no local
 * derivation — settlement price, fees and coin-margined conversion follow the
 * exchange's booking. Sync idempotency relies on the (account, exchange
 * record id) unique key, converging via onConflictDoNothing (same basis as
 * fills).
 */
export const optionSettlements = hoko.table(
  'option_settlements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchangeAccountId: uuid('exchange_account_id')
      .notNull()
      .references(() => exchangeAccounts.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    // Frozen snapshot, same reason as orders.simulated: a rebind flipping the
    // account environment must not retroactively rewrite history
    simulated: boolean('simulated').notNull().default(false),
    symbol: text('symbol').notNull(), // unified symbol (InstrumentRef.symbol)
    /**
     * Position side at settlement; null when the exchange record lacks side
     * info
     */
    side: text('side', { enum: ['long', 'short'] }),
    /**
     * Settled quantity (in base, same basis as fills.quantity); null when the
     * record lacks it
     */
    quantity: numeric('quantity'),
    /**
     * Settlement price (exchange's definition); null when the record lacks it
     */
    settlementPrice: numeric('settlement_price'),
    /**
     * USD index price of the underlying at settlement (#774, see
     * OptionSettlementRecord.indexPrice). Coin-margined settlement PnL is
     * converted to USD with it; null = the record didn't provide it, and that
     * PnL stays unknown.
     */
    indexPrice: numeric('index_price'),
    /**
     * Settlement PnL (signed, exactly as booked by the exchange) — the reason
     * this table exists; must not be missing
     */
    pnl: numeric('pnl').notNull(),
    /**
     * Currency of pnl (BTC/ETH for coin-margined, USDC/USDT for USD-margined —
     * whatever the exchange booked)
     */
    pnlCurrency: text('pnl_currency').notNull(),
    /**
     * Exchange-side record id (OKX billId / for Deribit, which has no separate
     * record id, deterministically built from instrument+timestamp): the dedup
     * key for sync idempotency.
     */
    exchangeRecordId: text('exchange_record_id').notNull(),
    /**
     * Settlement time: from the exchange's millisecond timestamp (same cursor
     * precision contract as fills.ts — the sort key is written from the
     * exchange's ms value, naturally whole milliseconds; never write it with
     * now()/defaultNow())
     */
    settledAt: timestamp('settled_at', { withTimezone: true }).notNull(),
    raw: jsonb('raw'), // raw exchange record (troubleshooting/reconciliation)
    /**
     * Outcome of applying this record to the lot ledger (written by
     * applySettlementCloses):
     * - null: not yet applied; the next projection round retries;
     * - applied: closed against lots / upgraded an existing reconcile close
     *   row;
     * - skipped: still no applicable lot after the settlement grace period
     *   (historical records predating the ledger, side missing with quantity
     *   on both sides, lots flattened before settlement); **never retried**.
     *
     * Without this column "pending" could only be judged as "no
     * position_lot_closes points to it": unapplicable records would be
     * re-fetched every round, each opening a transaction, and once they filled
     * a batch's limit they would push newer records out of the batch, letting
     * their lots needlessly expire as unknown.
     */
    lotStatus: text('lot_status', { enum: ['applied', 'skipped'] }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'option_settlements_lot_status_chk',
      sql`${t.lotStatus} is null or ${t.lotStatus} in ('applied','skipped')`,
    ),
    // Pivot of sync idempotency (same basis as fills): the incremental fetch
    // window always overlaps the previous round; an insert hitting the
    // constraint means "already have it", converging via onConflictDoNothing
    uniqueIndex('option_settlements_account_record_uq').on(
      t.exchangeAccountId,
      t.exchangeRecordId,
    ),
    // Cursor pagination for the panel list (sort key convention as in
    // orders/fills: time + id gives a total order)
    index('option_settlements_user_settled_idx').on(
      t.userId,
      t.settledAt.desc(),
      t.id.desc(),
    ),
  ],
);
