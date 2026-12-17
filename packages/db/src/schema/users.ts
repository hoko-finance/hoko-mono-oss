import { type AnyPgColumn, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { hoko } from './hoko';
import { usersCloudColumns } from './users-cloud-columns';

export const users = hoko.table('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  /**
   * Privy user id (email/Google/X). On a deleted account (#2333) it is
   * rewritten to a tombstone `deleted:<sha256(did)>` (see
   * apps/api/src/lib/account-deletion.ts): the unique slot is freed for an
   * explicit re-registration, and the hash still lets ensureUser recognize
   * the same Privy identity coming back instead of silently minting a
   * fresh account for it.
   */
  privyDid: text('privy_did').notNull().unique(),
  email: text('email'),
  // The hosted edition adds two columns here (commercial objects, listed in
  // schema/cloud/objects.ts), spread in place via a seam (#898)
  ...usersCloudColumns((): AnyPgColumn => users.id),
  /**
   * Consent record for the terms of service + risk disclaimer (checked at
   * login/sign-up). Storing the version is what makes it meaningful: after the
   * terms change we must tell "which version was accepted", and be able to
   * send existing users back to the consent page when a new version ships.
   * Both columns are written and cleared together.
   */
  termsVersion: text('terms_version'),
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  /**
   * UI language ('zh' | 'en'; values in USER_LANGS in @hoko/schemas).
   *
   * **Nullable, and null has its own meaning**: never set. The frontend uses
   * it to decide whether to backfill the choice made on the login page — with
   * a 'zh' default we couldn't tell "user chose Chinese" from "never chose",
   * and new users on English browsers would be forced back to Chinese by a
   * default.
   *
   * The server reads it to pick the notification copy language (see
   * resolveUserLang in @hoko/notifications), so it must live on users rather
   * than in the preferences jsonb of push_subscriptions/telegram_bindings:
   * users who haven't enabled push have no rows in those two tables at all.
   */
  lang: text('lang'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  /**
   * Account deletion (#2333, App Store 5.1.1(v)): set once, never cleared.
   * The row stays as an anonymous shell — trading records and ledgers keep
   * pointing at this id — while secrets, personal content and preferences
   * are gone and privy_did / email / lang are scrubbed. Null = live account.
   */
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  /**
   * When the Privy user behind a deleted account was confirmed gone (#2399):
   * deleteUser succeeded or Privy answered 404. The Privy call happens after
   * the deletion commits and may fail without undoing it, so null on a
   * deleted row = the login email may still sit in Privy; the next request
   * from that identity retries once (lib/privy-user-deletion.ts) and
   * apps/api/scripts/list-privy-undeleted.ts lists what's left. Always null
   * on a live row.
   */
  privyDeletedAt: timestamp('privy_deleted_at', { withTimezone: true }),
});
