import type { ApiKeyCheckResult } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  exchangeAccountsCloudColumns,
  exchangeAccountsCloudExtraConfig,
} from './exchange-accounts-cloud-columns';
import { exchangeIdEnum, hoko } from './hoko';
import { users } from './users';

/**
 * Exchange account bindings. API Keys use cloud KMS envelope encryption: the
 * database stores only ciphertext and the encrypted DEK, and decrypt
 * permission is granted only to the api/engine runtime roles.
 */
export const exchangeAccounts = hoko.table(
  'exchange_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    exchange: exchangeIdEnum('exchange').notNull(),
    label: text('label'),
    // Demo trading Key (OKX Demo Trading etc.): requests must carry the demo
    // flag, and the UI must clearly label it
    simulated: boolean('simulated').notNull().default(false),
    status: text('status', { enum: ['active', 'invalid', 'unbound'] })
      .notNull()
      .default('active'),

    // —— Envelope encryption (plaintext forbidden) ——
    credentialsCiphertext: text('credentials_ciphertext').notNull(),
    dekCiphertext: text('dek_ciphertext').notNull(),
    kmsKeyId: text('kms_key_id').notNull(),
    // Display mask (first 5 chars of the plaintext + 5 asterisks at binding,
    // e.g. "8f2d4*****"); fixed asterisk count so the real Key length isn't
    // leaked. Rows predating this column are NULL, backfilled on rebind
    apiKeyMasked: text('api_key_masked'),

    // —— Latest permission check result (binding blocked when withdraw
    // permission = true) ——
    lastCheck: jsonb('last_check').$type<ApiKeyCheckResult>(),
    // Exchange-side account id (prevents duplicate binding; attribution)
    exchangeAccountRef: text('exchange_account_ref'),
    // The master-account column (broker fee-share attribution / anti-fraud,
    // #820) is a
    // commercial object, spread in place via a seam (#898)
    ...exchangeAccountsCloudColumns,
    brokerAffiliation: text('broker_affiliation', {
      enum: ['self', 'other', 'none', 'unknown'],
    }),
    ipWhitelisted: boolean('ip_whitelisted'),

    // When option orders/positions last reconciled successfully with the
    // exchange (the local-read panel's "数据更新于" (Data updated at))
    optionsSyncedAt: timestamp('options_synced_at', { withTimezone: true }),
    // When perp orders/positions/conditional orders last reconciled
    // successfully. Separate from options rather than one shared column: the
    // two sync pipelines are independent (different products, different
    // trigger timing), and sharing would let option sync present stale perp
    // data as fresh
    perpsSyncedAt: timestamp('perps_synced_at', { withTimezone: true }),
    /**
     * When the perp **position snapshot** was last refreshed (#352 fast path).
     * Separate from `perps_synced_at`: that column means "orders / positions /
     * conditional orders / fills fully reconciled" and only advances at the
     * end of a full sync; the position fast path only reads getPositions and
     * writes the snapshot every few seconds, advancing this column. A full
     * sync advances both (it refreshes positions too).
     *
     * Read endpoints use this column to decide "does the position snapshot
     * need a fast sync" and `perps_synced_at` for "is a full reconciliation
     * needed" — a shared column would let the fast path postpone full
     * reconciliation forever.
     */
    perpsPositionsSyncedAt: timestamp('perps_positions_synced_at', {
      withTimezone: true,
    }),
    /**
     * How far perp fills have been incrementally fetched (the `since` start of
     * the next getFills round).
     *
     * Unlike the reconciliation of the three snapshots above, fills are an
     * **append-only ledger**: refetching 24h every round wastes quota and
     * relies on a unique constraint for dedup. With a cursor each round only
     * fetches "where we left off → now". Absent when never fetched; the first
     * round looks back as far as the exchange's retention window allows.
     */
    perpsFillsCursorAt: timestamp('perps_fills_cursor_at', {
      withTimezone: true,
    }),
    /**
     * Incremental cursor for option fills, semantics identical to
     * `perps_fills_cursor_at`. Options previously had **no** fill sync
     * (option-activity.ts had no syncFills), so the option lot ledger could
     * only be derived from local opening orders and saw no closes at all. With
     * this, OKX options use the same incremental fetch chain as perps.
     */
    optionsFillsCursorAt: timestamp('options_fills_cursor_at', {
      withTimezone: true,
    }),
    /**
     * How far perp / option **order history** has been incrementally fetched
     * (the `since` start of the next `getOrderHistory` round). A **separate**
     * incremental stream from the two fill cursors above: order history isn't
     * fetched for the panel list (which reads the local table) but to claim
     * "exchange-placed child orders" — the execution orders spawned when
     * Hoko's exchange-side TP/SL / plan orders trigger.
     *
     * Its own cursor rather than reusing the fill cursor: the two endpoints
     * have different retention windows (OKX fills 3 days / orders 7 days) and
     * different failure domains; a shared cursor would let one stream's
     * failure roll back the other's progress, or conversely mark an unfetched
     * range as fetched.
     */
    perpsOrdersCursorAt: timestamp('perps_orders_cursor_at', {
      withTimezone: true,
    }),
    optionsOrdersCursorAt: timestamp('options_orders_cursor_at', {
      withTimezone: true,
    }),
    /**
     * **Watermark** of the lot ledger projection (the two columns together form
     * the sort key `(ts, id)`).
     *
     * A different thing from the two fill cursors above and must not be
     * merged: those answer "how far fills have been fetched" (facing the
     * exchange), this pair answers "up to which row local fills have been
     * consumed" (facing our own table). Fill ingestion and ledger projection
     * are independent failure domains — a rolled-back projection transaction
     * must not roll back the fill cursor.
     *
     * Same precision contract as `fills.ts`: whole milliseconds, so the
     * keyset's `ts = cursor` branch can match.
     */
    lotsCursorTs: timestamp('lots_cursor_ts', {
      withTimezone: true,
      precision: 3,
    }),
    lotsCursorFillId: uuid('lots_cursor_fill_id'),

    /**
     * —— Funding ledger coverage (#1285) ——
     *
     * The span over which `funding_payments` is known to be **complete** for
     * this account: every settlement booked in `[from, to]` has been read.
     * The review sums bills over a position's holding window only when this
     * span contains it — "no bill in the window" must mean "paid none", not
     * "not fetched yet" (a position closed at 08:30 before the 08:00
     * settlement was read) or "fell into a gap" (the funding sync looks back
     * a fixed 7 days, and an account left unvisited longer than that has a
     * hole). Maintained only by syncFundingPayments: each successful read of
     * `[since, now]` extends `to`, and resets `from` to `since` when the
     * read doesn't reach back to the old `to` (a gap). Both NULL = never
     * covered; cleared on rebind with the ledger itself.
     */
    fundingCoveredFrom: timestamp('funding_covered_from', {
      withTimezone: true,
      precision: 3,
    }),
    fundingCoveredTo: timestamp('funding_covered_to', {
      withTimezone: true,
      precision: 3,
    }),

    /**
     * —— Auth fault episode (Issue #416) ——
     *
     * A Key rejected by the exchange (`invalid_key`) or an egress IP not on
     * the whitelist (`ip_rejected`) is a fault that **won't fix itself**:
     * unless the user changes settings on the exchange / rebinds, any number
     * of retries gives the same result. Scheduled sync used to keep hitting
     * the exchange every 60s for such accounts (one production account for
     * over two weeks), yet the user was never told — without opening the panel
     * they had no idea their stop-loss could no longer execute.
     *
     * An "episode" = from the first failure to the next success. The five
     * columns are maintained together, with the logic only in account-fault.ts
     * of `@hoko/notifications` (shared by api sync and engine conditional
     * orders):
     * - `code` null = healthy; a different fault code starts a new episode
     *   (what the user must do has changed)
     * - `since` is the episode start, also part of the notification dedup key
     * - `lastAt` + `count` drive auto-sync backoff (interval doubles per
     *   consecutive failure, capped at 1h)
     * - `notice` records the episode's notification outcome: `sent` sent,
     *   `suppressed` held back as judged to be our egress IP changing (many
     *   accounts ip_rejected at once); null = no background chain has seen it
     *   yet
     *
     * Stored in the database rather than Redis: the decision required the
     * management page to show "已暂停自动同步 / 故障原因" (Auto-sync paused /
     * Fault reason), and both api and engine processes read and write the
     * same copy.
     */
    authFaultCode: text('auth_fault_code', {
      enum: ['invalid_key', 'ip_rejected'],
    }),
    authFaultSince: timestamp('auth_fault_since', { withTimezone: true }),
    authFaultLastAt: timestamp('auth_fault_last_at', { withTimezone: true }),
    authFaultCount: integer('auth_fault_count').notNull().default(0),
    authFaultNotice: text('auth_fault_notice', {
      enum: ['sent', 'suppressed'],
    }),

    /**
     * —— Perp position mode (Issue #562) ——
     *
     * `one_way` = net mode (an opposite order first offsets the existing
     * position), `hedge` = hedge mode (an opposite order opens another
     * position). Null = never read (newly bound account, Deribit, read
     * failure).
     *
     * The only consumer is parent-order determination when claiming
     * exchange-placed child orders (api's claim-orders): in net mode, an order
     * placed opposite without reduce-only that offsets the position is stored
     * as `reduce_only = false`, and only the lot ledger can say it "only closed
     * lots, opened nothing". That ledger conclusion is **trustworthy only in
     * net mode** — in hedge mode it comes from the position snapshot, and a
     * snapshot lagging the fill can record an opened long as a closed short.
     * So an authoritative source independent of snapshots is needed: the
     * exchange's own account setting.
     *
     * `perp_position_mode_since` is when **we first saw the current mode
     * locally**, rewritten only when the mode changes. Being later than the
     * real switch is the conservative direction: only orders placed after it
     * are judged by the ledger, earlier ones are never excluded on that basis
     * (OKX requires no positions or resting orders before switching mode,
     * 59000; Bitget's docs don't say, untested).
     */
    perpPositionMode: text('perp_position_mode', {
      enum: ['one_way', 'hedge'],
    }),
    perpPositionModeSince: timestamp('perp_position_mode_since', {
      withTimezone: true,
    }),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    unboundAt: timestamp('unbound_at', { withTimezone: true }), // one-click unbind
  },
  (t) => [
    check(
      'exchange_accounts_perp_position_mode_chk',
      sql`${t.perpPositionMode} is null or ${t.perpPositionMode} in ('one_way','hedge')`,
    ),
    // exchange_accounts_master_ref_idx (on a commercial column) is likewise
    // spread via the seam (#898)
    ...exchangeAccountsCloudExtraConfig(t),
    /**
     * For one user, the same exchange account (exchange-side uid) has at most
     * one non-unbound binding per environment (#831). Previously it was
     * (user_id, exchange) — the "one row per exchange" backstop of the
     * single-Key era (audit M-5); after allowing multiple accounts per
     * exchange (epic #833) it dedups by the account itself.
     *
     * Why simulated is included: OKX demo and live can share the same uid, yet
     * they are two unrelated data domains (order books, positions and ledgers
     * all isolated), so they must be two rows.
     *
     * In single-Key mode (MULTI_ACCOUNTS_PER_EXCHANGE=false), "at most one row
     * per exchange" is no longer guaranteed by this index but by a per-user
     * advisory lock + re-check under the lock in the binding transaction
     * (routes/exchange-accounts). Binding is always rejected when the uid
     * can't be obtained, so new active rows always have a non-null
     * exchange_account_ref; existing rows with a null ref never equal each
     * other in Postgres and aren't constrained by this index.
     */
    uniqueIndex('exchange_accounts_user_account_active_uq')
      .on(t.userId, t.exchange, t.simulated, t.exchangeAccountRef)
      .where(sql`${t.status} <> 'unbound'`),
  ],
);
