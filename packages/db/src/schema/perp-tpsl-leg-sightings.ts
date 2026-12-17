import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { exchangeAccounts } from './exchange-accounts';
import { hoko } from './hoko';

/**
 * **Sighting records** of position protection legs (Issue #422): each
 * position-level protection leg read back from the exchange in every full
 * sync gets one row per (position, leg kind, protection order id, trigger
 * price), recording when it was first and last seen.
 *
 * ## Why it exists
 * `perp_positions.tpsl` mirrors **the current moment** and is fully rebuilt
 * every round: a leg disappears from the mirror as soon as it triggers.
 * Claiming exchange-placed child orders uses "the price of the leg resting at
 * trigger time" as a fingerprint, but by then the mirror is long empty — as
 * long as trigger and fill **don't fall in the same sync interval** (a
 * limit-executed leg rests on the book after triggering, so they never do),
 * the mirror as a fingerprint source is bound to come up empty.
 *
 * Production case (2026-09-24, Bitget WLD): opened with an attached TP at
 * 0.4085, which the user changed to 0.411x in the Bitget app; it triggered at
 * 02:42, and the placed limit order rested until filling at 02:48 @ 0.4114.
 * At claim time all three fingerprint sources were empty: the frozen
 * declaration was 0.4085 (off by 0.71%, beyond the 0.5% tolerance), the mirror
 * was gone after 02:42, and Hoko's amend audit (perp_tpsl_amendments) had not
 * a word about the price changed in the app. So that +82 USDT take-profit
 * ended up as an other-client fill, **with no notification at all**.
 *
 * This table is the only local evidence of "what was actually resting on the
 * exchange" during those tens of minutes, complementing the amend audit: the
 * audit records only Hoko-initiated changes (with exact timestamps); this
 * records **everything seen** (including app edits), with sync-interval time
 * precision.
 *
 * ## How it is read
 * Only as a claim **fingerprint source** (sightedLegs in
 * api/lib/claim-orders): if a leg was seen after the parent order opened and
 * before the child order triggered, its trigger price is one candidate price.
 * Attribution still has to pass tolerance and uniqueness; no attribution is
 * decided here.
 *
 * ## Lifecycle
 * Written only when a full sync reads protection legs successfully (read
 * failure = unknown, nothing written); seeing the same row again only
 * advances `last_seen_at`. Rows older than the claim lookback window (30
 * days) are cleaned up per account in the same write. Rebind / environment
 * flip clears them along with the rest of the account's data.
 */
export const perpTpslLegSightings = hoko.table(
  'perp_tpsl_leg_sightings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Foreign key explicitly named (see table config): the auto name would
    // exceed PG's 63 chars and be silently truncated
    exchangeAccountId: uuid('exchange_account_id').notNull(),
    symbol: text('symbol').notNull(),
    positionSide: text('position_side', { enum: ['long', 'short'] }).notNull(),
    leg: text('leg', { enum: ['takeProfit', 'stopLoss'] }).notNull(),
    /**
     * Exchange-side protection order id. Bitget may keep the same id when the
     * price is changed in the app, so trigger price is in the unique key too
     */
    exchangeOrderId: text('exchange_order_id').notNull(),
    triggerPrice: text('trigger_price').notNull(),
    /**
     * Order price after triggering; null for market execution (#423 uses it to
     * fingerprint limit legs)
     */
    orderPrice: text('order_price'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.exchangeAccountId],
      foreignColumns: [exchangeAccounts.id],
      name: 'perp_tpsl_leg_sightings_account_fk',
    }),
    check(
      'perp_tpsl_leg_sightings_leg_chk',
      sql`${t.leg} in ('takeProfit','stopLoss')`,
    ),
    check(
      'perp_tpsl_leg_sightings_side_chk',
      sql`${t.positionSide} in ('long','short')`,
    ),
    uniqueIndex('perp_tpsl_leg_sightings_uq').on(
      t.exchangeAccountId,
      t.symbol,
      t.positionSide,
      t.leg,
      t.exchangeOrderId,
      t.triggerPrice,
    ),
    // Expiry cleanup scans by account + time
    index('perp_tpsl_leg_sightings_account_seen_idx').on(
      t.exchangeAccountId,
      t.lastSeenAt,
    ),
  ],
);
