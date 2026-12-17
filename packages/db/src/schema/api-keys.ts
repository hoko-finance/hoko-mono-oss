import type { ApiKeyScope } from '@hoko/schemas';
import { index, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { users } from './users';

/**
 * Hoko API Keys (#2182, Discussion #2180): read-only credentials a user
 * creates for AI assistants, authenticated by api's `requireApiKey` on
 * `/agent/v1/*`. Unrelated to `exchange_accounts` (exchange credentials).
 *
 * **Only the sha256 of the key is stored.** The key is 32 random bytes, so a
 * fast hash is enough (no brute-forcing 256 bits); a slow one (bcrypt) would
 * only cost CPU on every agent request. Lookups go by the hash, hence its
 * unique index.
 *
 * Revoking writes `revoked_at` and keeps the row: the list of what had access
 * and when it was last used is what a user checks after a suspected leak.
 *
 * Open-source object (not under schema/cloud/).
 */
export const apiKeys = hoko.table(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * Cascade: a key must never outlive its user (the row is the only thing
     * granting access, so a dangling one would be a credential for nobody —
     * or for whoever later reused the id)
     */
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** User-chosen label, trimmed, 1–60 characters */
    name: text('name').notNull(),
    /** First 12 characters of the plaintext (`hk_` + 9), for display only */
    prefix: text('prefix').notNull(),
    /** sha256(plaintext) as lowercase hex */
    keyHash: text('key_hash').notNull(),
    /** Normalized by `normalizeApiKeyScopes`: always includes `read` */
    scopes: text('scopes').array().$type<ApiKeyScope[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Written at most once a minute per key per api process (see
     * lib/api-keys.ts), so it lags by up to a minute
     */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    /** null = never expires */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Set once by revoke; a revoked key is never valid again */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('api_keys_key_hash_uq').on(t.keyHash),
    // The list endpoint and the per-user cap
    index('api_keys_user_idx').on(t.userId),
  ],
);
