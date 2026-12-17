import type {
  MarketDataEntitlements,
  MarketDataProvider,
  MarketDataRouting,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * A user's own market-data source keys (Alpaca / Massive, #2282, epic #2287).
 * The free tiers license personal use only, so the 「行情」 page's stocks /
 * forex / futures windows are fetched with the viewer's own key — this table,
 * one row per user and source.
 *
 * Envelope-encrypted like exchange credentials, with an AAD of its own
 * (`@hoko/credential-crypto`'s market-data.ts): a key here can never be
 * decrypted as trading credentials. Master-key rotation covers these rows too
 * (`apps/api/scripts/rewrap-credential-deks.ts`).
 *
 * Open-source object (not under schema/cloud/).
 */
export const marketDataCredentials = hoko.table(
  'market_data_credentials',
  {
    /** Part of the AAD: generated before insert and inserted explicitly */
    id: uuid('id').primaryKey().defaultRandom(),
    /** Cascade: a user's keys go with the user */
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<MarketDataProvider>().notNull(),

    // —— Envelope encryption (plaintext forbidden) ——
    credentialsCiphertext: text('credentials_ciphertext').notNull(),
    dekCiphertext: text('dek_ciphertext').notNull(),
    kmsKeyId: text('kms_key_id').notNull(),

    /** Last 4 characters of the key id / key, for display only */
    keyHint: text('key_hint').notNull(),
    /** Last successful check against the vendor (on save) */
    verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
    /**
     * What the key's plan includes, per class (#2311, `@hoko/schemas`'
     * `marketDataEntitlements`): probed on save, then corrected by the
     * vendor's answers to real requests. `{}` = nothing known, which counts
     * as included (rows saved before this column)
     */
    entitlements: jsonb('entitlements')
      .$type<MarketDataEntitlements>()
      .notNull()
      .default({}),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // One key per source per user; a new save replaces it
    uniqueIndex('market_data_credentials_user_provider_uq').on(
      t.userId,
      t.provider,
    ),
    // The AAD carries the provider: a stray value would seal a key nothing
    // reads back
    check(
      'market_data_credentials_provider_ck',
      sql`${t.provider} in ('alpaca', 'massive')`,
    ),
  ],
);

/**
 * Which source serves which asset class, per user (#2282, `PUT
 * /market-data/routing`): only the classes the user chose, validated by
 * `@hoko/schemas`' `marketDataRouting`; absent classes take the coverage
 * order. A row of its own (not a column on users) so the public edition and
 * the hosted users table stay as they are.
 */
export const marketDataSettings = hoko.table('market_data_settings', {
  /** Cascade: the choice goes with the user */
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  routing: jsonb('routing').$type<MarketDataRouting>().notNull().default({}),
  /**
   * Yahoo Finance as a source (#2318): off until the user turns it on in
   * settings, where the card says what it is (unofficial endpoints, personal
   * use only under Yahoo's terms, may lag or stop)
   */
  yahooEnabled: boolean('yahoo_enabled').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});
