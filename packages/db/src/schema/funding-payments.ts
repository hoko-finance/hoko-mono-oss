import {
  boolean,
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
 * Perp funding fee ledger (one entry per settlement-period transfer).
 *
 * ## Why a ledger is required instead of estimating from the rate
 * `getFundingRate` returns the **current** rate: it is repriced every period
 * and may flip sign several times while a position is held. Multiplying it by
 * holding time gives not "funding paid" but a coincidence — so the review page
 * previously preferred to label "不含资金费" (Excludes funding fees) rather
 * than show an estimate (see the FundingPayment comment). This table takes the
 * exchange's **booked** entries (OKX bill type 8 / Bitget v3 bill
 * funding_fee), with no local derivation.
 *
 * ## What reads it
 * The review (#1285) takes each position's funding from the exchange's own
 * per-position record first (exchange_position_history); this ledger is the
 * fallback, summed over a position's holding window only when no other
 * position on the same account and symbol overlapped it — entries carry no
 * position side or margin mode (rules in api's lib/position-funding.ts).
 *
 * Sync idempotency relies on the (account, exchange record id) unique key +
 * onConflictDoNothing (same basis as fills / option_settlements); a fixed
 * window is re-fetched with no cursor column (rationale in
 * lib/funding-payments.ts).
 */
export const fundingPayments = hoko.table(
  'funding_payments',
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
     * Amount, **signed and exactly as booked by the exchange**: negative = we
     * paid, positive = we received. Never take the absolute value on write —
     * longs paying and shorts receiving is the entire information content
     * (the broker fee-share side got burned by abs; see positions-branch-review
     * 2026-08-30).
     */
    amount: numeric('amount').notNull(),
    /**
     * Currency of amount (USDT/USDC for linear contracts; whatever the exchange
     * booked).
     *
     * **When upstream omits it, store an empty string instead of dropping the
     * row**: the amount is known, only the unit isn't; such rows land in the
     * review page's "未折算美元" (Not converted to USD) count where the user
     * sees them — silently skipping would look like "no funding fees at all",
     * indistinguishable from truly never paying any.
     */
    currency: text('currency').notNull(),
    /**
     * Exchange-side record id (OKX billId / Bitget billId): the dedup key for
     * sync idempotency
     */
    exchangeRecordId: text('exchange_record_id').notNull(),
    /**
     * Settlement time: from the exchange's millisecond timestamp (same cursor
     * precision contract as fills — the sort key is written from the
     * exchange's ms value, naturally whole milliseconds; never write it with
     * now()/defaultNow())
     */
    settledAt: timestamp('settled_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // Pivot of sync idempotency: the re-fetch window always overlaps the
    // previous round; an insert hitting the constraint means "already have it"
    uniqueIndex('funding_payments_account_record_uq').on(
      t.exchangeAccountId,
      t.exchangeRecordId,
    ),
    // Account-level total on the review page: aggregated by (user, time), with
    // symbol as an optional filter after that
    index('funding_payments_user_settled_idx').on(t.userId, t.settledAt.desc()),
  ],
);
