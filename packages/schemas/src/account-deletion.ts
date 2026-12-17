import { z } from 'zod';

/**
 * In-app account deletion (#2333, App Store 5.1.1(v); decisions of
 * 2026-12-16 in Discussion #2327): deactivate + anonymize. The account row
 * stays as an anonymous shell so trading records and ledgers keep their
 * owner; secrets, personal content and preferences are deleted, and
 * everything Hoko runs on the user's behalf (conditional orders, price
 * alerts, template propagation) is stopped. Orders and positions resting on
 * the exchange are left alone.
 */

/**
 * Error body of every authenticated endpoint once the account behind the
 * Privy identity was deleted. A 401 like an expired login, but the web
 * must not treat it as one: logging in again lands on the same identity, so
 * it shows the "account deleted" screen with an explicit re-registration
 * instead (lib/auth.ts on the web).
 */
export const ACCOUNT_DELETED_ERROR = 'account_deleted';

/**
 * What the user types to confirm when their login has no email (X / wallet
 * logins). With an email they type the email.
 */
export const ACCOUNT_DELETION_CONFIRM_PHRASE = 'DELETE';

/** How the confirmation is checked: the login email, or the fixed phrase */
export const accountDeletionConfirmMode = z.enum(['email', 'phrase']);
export type AccountDeletionConfirmMode = z.infer<
  typeof accountDeletionConfirmMode
>;

const count = z.number().int().nonnegative();

/**
 * `GET /account/deletion-preview`: what deleting would stop, for the
 * confirmation dialog. Counts are of rows Hoko itself holds.
 */
export const accountDeletionPreview = z.object({
  confirm: accountDeletionConfirmMode,
  /** Conditional orders (TP/SL, plans, trailing) still waiting: canceled */
  conditionalOrders: count,
  /** Price alerts (active or paused): deleted */
  priceAlerts: count,
  /** Template edits still being pushed to orders: abandoned */
  templatePropagations: count,
  /** Bound exchange accounts: unbound, keys destroyed */
  exchangeAccounts: count,
  /**
   * Orders resting on the exchange as last synced (regular open orders plus
   * plan orders). Not touched by the deletion.
   */
  exchangeOpenOrders: count,
  /**
   * Of the regular open orders, those Hoko would cancel when their lifetime
   * runs out — that cancel needs the key and won't happen any more
   */
  exchangeOrdersWithLifetime: count,
  /** Hoko API Keys plus apps connected through OAuth: revoked */
  agentAccess: count,
  /** Telegram chats plus Web Push subscriptions: removed */
  notificationChannels: count,
  /**
   * Edition-specific extra (the hosted edition's ledger summary). Opaque on
   * this path; the edition's web component parses it. null = none.
   */
  edition: z.unknown().nullable(),
});
export type AccountDeletionPreview = z.infer<typeof accountDeletionPreview>;

/** `POST /account/delete` */
export const accountDeletionRequest = z.object({
  /** The login email (any letter case) or ACCOUNT_DELETION_CONFIRM_PHRASE */
  confirm: z.string().trim().min(1).max(320),
});
export type AccountDeletionRequest = z.infer<typeof accountDeletionRequest>;

export const accountDeletionError = z.object({
  error: z.enum([
    /**
     * Not offered on this deployment: hosted live terminal only (decided
     * 2026-12-16) — not on the paper host, in the public edition, under
     * AUTH_MODE=local or the dev auth bypass
     */
    'not_available',
    /** The typed confirmation doesn't match */
    'confirm_mismatch',
    /** Couldn't ask the login provider for the email; try again */
    'identity_unavailable',
  ]),
});
