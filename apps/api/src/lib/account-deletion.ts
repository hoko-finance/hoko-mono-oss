import { schema } from '@hoko/db';
import {
  ACCOUNT_DELETION_CONFIRM_PHRASE,
  type AccountDeletionConfirmMode,
  type AccountDeletionPreview,
} from '@hoko/schemas';
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from 'drizzle-orm';
import {
  accountDeletionOffered,
  accountDeletionPreview as editionDeletionPreview,
  onAccountDeletion,
} from '../cloud-hooks';
import { lockUserBinding } from './account-bind-guard';
import {
  dropAccountMirrors,
  reconcileBeforeCredentialLoss,
  unboundCredentialValues,
} from './account-teardown';
import { db } from './db';
import { env, localAuthMode } from './env';
import { OPEN_STATUSES } from './option-order';
import { bumpVersion as bumpPriceAlertsVersion } from './price-alerts';
import { deletePrivyUserOf } from './privy-user-deletion';
import { forgetPrivyDid } from './user-identity';
import { deletedIdentityTombstone } from './users';

/**
 * In-app account deletion (#2333, App Store 5.1.1(v); decisions of
 * 2026-12-16, Discussion #2327, revised the same day by #2399):
 * **deactivate + anonymize** locally, not a hard delete, plus deleting the
 * Privy user.
 *
 * - The `users` row and the `exchange_accounts` rows stay: dozens of tables
 *   reference them without cascade, and the trading records (orders, fills,
 *   lots, funding, settlements, snapshots) and ledgers are kept for
 *   reconciliation and tax under the now anonymous user id.
 * - Secrets go: exchange keys (ciphertext destroyed exactly like one-click
 *   unbind), market data keys, Hoko API keys, OAuth grants, notification
 *   channels.
 * - Personal content and preferences go: alerts, notes, playbooks, chart
 *   states, watchlists, notifications; email / language on the row.
 * - What Hoko runs for the user stops: conditional orders are canceled,
 *   template propagation abandoned, alerts deleted. **Orders and positions on
 *   the exchange are not touched** — the dialog says so, with counts.
 * - The Privy user is **deleted** too (#2399: the login email isn't kept),
 *   after the transaction commits and outside it: a Privy failure never
 *   undoes or blocks the local deletion. It leaves `privy_deleted_at` null
 *   and the response says `privyDeleted: false`; the retry rules are in
 *   lib/privy-user-deletion.ts. The paper host uses a separate Privy app
 *   (the hosted service has no paper trading), so its logins are untouched.
 *   Once deleted, the same email logs in as a new DID and gets a new, empty
 *   account the ordinary way; the old DID's still-valid tokens keep getting
 *   `account_deleted` from ensureUser (the tombstone), never a fresh row.
 *   If the Privy embedded wallet ever becomes the Hyperliquid master account
 *   (deleting the Privy user destroys that wallet), deletion must refuse
 *   first — this whole flow needs another look then.
 * - Edition extras (the hosted ledgers) go through the `onAccountDeletion`
 *   seam inside the same transaction.
 *
 * Where engine stops: it needs no change. Its conditional-order monitor
 * finalizes any row whose account isn't active as canceled
 * (`account_inactive`), price alerts are re-read under a row lock before
 * firing (a deleted row never fires), and every private stream / chaser /
 * liquidation watch filters on active accounts. Canceling here (with
 * revision + 1) just gets there first and makes an in-flight CAS miss.
 */

const {
  apiKeys,
  chartStates,
  conditionalOrders,
  copyFollows,
  devicePushTokens,
  exchangeAccounts,
  marketDataCredentials,
  marketDataSettings,
  notifications,
  oauthAuthRequests,
  oauthGrants,
  orders,
  perpPlanOrders,
  priceAlertFirings,
  priceAlerts,
  pushSubscriptions,
  telegramBindings,
  telegramThreadAnchors,
  templatePropagations,
  tpslTemplates,
  tradeNotes,
  tradePlaybooks,
  traders,
  users,
  watchlistGroups,
  watchlistItems,
} = schema;

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Who may delete here. Hosted live terminal only (decided 2026-12-16):
 * - the public edition doesn't offer it (`accountDeletionOffered`, seam);
 * - the paper host has its own database and wallets and isn't covered yet;
 * - AUTH_MODE=local has a single owner and no login to come back through;
 * - the dev auth bypass shares one identity between developers.
 * Pure for the tests; `ACCOUNT_DELETION_AVAILABLE` is this process's answer.
 */
export function accountDeletionAvailability(args: {
  offered: boolean;
  paper: boolean;
  localAuth: boolean;
  privyConfigured: boolean;
}): boolean {
  return args.offered && !args.paper && !args.localAuth && args.privyConfigured;
}

export const ACCOUNT_DELETION_AVAILABLE = accountDeletionAvailability({
  offered: accountDeletionOffered,
  paper: env.HOKO_PAPER,
  localAuth: localAuthMode,
  privyConfigured: Boolean(env.PRIVY_APP_ID),
});

/**
 * What the user must type: one of their login emails (letter case and
 * surrounding spaces ignored), or the fixed phrase when the login has no
 * email at all (X / wallet)
 */
export function confirmModeOf(
  emails: readonly string[],
): AccountDeletionConfirmMode {
  return emails.length > 0 ? 'email' : 'phrase';
}

export function deletionConfirmed(
  input: string,
  emails: readonly string[],
): boolean {
  const typed = input.trim();
  if (emails.length === 0) return typed === ACCOUNT_DELETION_CONFIRM_PHRASE;
  const lower = typed.toLowerCase();
  return emails.some((e) => e.trim().toLowerCase() === lower);
}

const WAITING_CONDITIONAL = ['pending', 'active'] as const;
const RUNNING_PROPAGATION = ['pending', 'running', 'partial'] as const;

/**
 * Counts for the confirmation dialog. Everything is read from Hoko's own
 * tables (no exchange call): the exchange order count is "as last synced",
 * which is what the dialog promises to leave alone.
 */
export async function accountDeletionPreview(
  userId: string,
  confirm: AccountDeletionConfirmMode,
): Promise<AccountDeletionPreview> {
  const bound = and(
    eq(exchangeAccounts.userId, userId),
    ne(exchangeAccounts.status, 'unbound'),
  );
  const n = (rows: { n: number }[]) => rows[0]?.n ?? 0;
  const [
    conditional,
    alerts,
    propagations,
    accounts,
    openOrders,
    lifetimeOrders,
    planOrders,
    keys,
    grants,
    tg,
    push,
    devices,
    edition,
  ] = await Promise.all([
    db
      .select({ n: count() })
      .from(conditionalOrders)
      .where(
        and(
          eq(conditionalOrders.userId, userId),
          inArray(conditionalOrders.status, [...WAITING_CONDITIONAL]),
        ),
      ),
    db
      .select({ n: count() })
      .from(priceAlerts)
      .where(
        and(
          eq(priceAlerts.userId, userId),
          inArray(priceAlerts.status, ['active', 'paused']),
        ),
      ),
    db
      .select({ n: count() })
      .from(templatePropagations)
      .where(
        and(
          eq(templatePropagations.userId, userId),
          inArray(templatePropagations.status, [...RUNNING_PROPAGATION]),
        ),
      ),
    db.select({ n: count() }).from(exchangeAccounts).where(bound),
    db
      .select({ n: count() })
      .from(orders)
      .innerJoin(
        exchangeAccounts,
        eq(orders.exchangeAccountId, exchangeAccounts.id),
      )
      .where(and(bound, inArray(orders.status, [...OPEN_STATUSES]))),
    db
      .select({ n: count() })
      .from(orders)
      .innerJoin(
        exchangeAccounts,
        eq(orders.exchangeAccountId, exchangeAccounts.id),
      )
      .where(
        and(
          bound,
          inArray(orders.status, [...OPEN_STATUSES]),
          isNotNull(orders.ttlMinutes),
        ),
      ),
    db
      .select({ n: count() })
      .from(perpPlanOrders)
      .innerJoin(
        exchangeAccounts,
        eq(perpPlanOrders.exchangeAccountId, exchangeAccounts.id),
      )
      .where(bound),
    db
      .select({ n: count() })
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt))),
    db
      .select({ n: count() })
      .from(oauthGrants)
      .where(
        and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)),
      ),
    db
      .select({ n: count() })
      .from(telegramBindings)
      .where(eq(telegramBindings.userId, userId)),
    db
      .select({ n: count() })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, userId)),
    db
      .select({ n: count() })
      .from(devicePushTokens)
      .where(eq(devicePushTokens.userId, userId)),
    editionDeletionPreview(db, userId),
  ]);
  return {
    confirm,
    conditionalOrders: n(conditional),
    priceAlerts: n(alerts),
    templatePropagations: n(propagations),
    exchangeAccounts: n(accounts),
    exchangeOpenOrders: n(openOrders) + n(planOrders),
    exchangeOrdersWithLifetime: n(lifetimeOrders),
    agentAccess: n(keys) + n(grants),
    notificationChannels: n(tg) + n(push) + n(devices),
    edition,
  };
}

/**
 * Everything of this user's that is a secret, personal content, a
 * preference or something Hoko still runs on their behalf. Idempotent: the
 * deletion runs it once inside its transaction and the follow-up sweep runs
 * it again to catch whatever a request already in flight wrote meanwhile.
 * Returns whether any alert rows were deleted (engine is told after commit).
 */
async function scrubUserData(
  tx: DbTx,
  userId: string,
  now: Date,
): Promise<{ alertsChanged: boolean }> {
  // Exchange accounts: the unbind path's write (ciphertext destroyed) plus
  // the user-written name and the last check result. Already-unbound rows
  // only lose the name: their ciphertext went with the unbind.
  const unbound = await tx
    .update(exchangeAccounts)
    .set({ ...unboundCredentialValues(now), label: null, lastCheck: null })
    .where(
      and(
        eq(exchangeAccounts.userId, userId),
        ne(exchangeAccounts.status, 'unbound'),
      ),
    )
    .returning({ id: exchangeAccounts.id });
  for (const a of unbound) await dropAccountMirrors(tx, a.id);
  await tx
    .update(exchangeAccounts)
    .set({ label: null, lastCheck: null })
    .where(
      and(
        eq(exchangeAccounts.userId, userId),
        sql`(${exchangeAccounts.label} is not null or ${exchangeAccounts.lastCheck} is not null)`,
      ),
    );

  // Waiting conditional orders → canceled, revision + 1 like every other
  // write to these rows, so an engine CAS in flight misses and rereads.
  // `triggered` rows are left to finish: they are already executing, and
  // engine finalizes them against the (now unbound) account itself.
  await tx
    .update(conditionalOrders)
    .set({
      status: 'canceled',
      error: 'account_deleted',
      revision: sql`${conditionalOrders.revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(conditionalOrders.userId, userId),
        inArray(conditionalOrders.status, [...WAITING_CONDITIONAL]),
      ),
    );

  // Same write as an explicit abandon (abandonPropagationRun): bumping the
  // epoch voids a running worker's lease; its items stay as the record
  await tx
    .update(templatePropagations)
    .set({
      status: 'abandoned',
      epoch: sql`${templatePropagations.epoch} + 1`,
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(templatePropagations.userId, userId),
        inArray(templatePropagations.status, [...RUNNING_PROPAGATION]),
      ),
    );

  // Soft delete, as the templates page does: conditional orders and
  // propagation runs still reference them
  await tx
    .update(tpslTemplates)
    .set({ deletedAt: now })
    .where(
      and(eq(tpslTemplates.userId, userId), isNull(tpslTemplates.deletedAt)),
    );

  const alerts = await tx
    .delete(priceAlerts)
    .where(eq(priceAlerts.userId, userId))
    .returning({ id: priceAlerts.id });
  await tx
    .delete(priceAlertFirings)
    .where(eq(priceAlertFirings.userId, userId));

  // Quiet-hour deferrals cascade with both
  await tx.delete(notifications).where(eq(notifications.userId, userId));
  const chats = await tx
    .delete(telegramBindings)
    .where(eq(telegramBindings.userId, userId))
    .returning({ chatId: telegramBindings.chatId });
  if (chats.length > 0) {
    await tx.delete(telegramThreadAnchors).where(
      inArray(
        telegramThreadAnchors.chatId,
        chats.map((c) => c.chatId),
      ),
    );
  }
  await tx
    .delete(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId));
  // Native app push tokens (#2342): a delivery address on the user's phone,
  // and the phone may be signed into someone else next
  await tx.delete(devicePushTokens).where(eq(devicePushTokens.userId, userId));

  // Agent access: keys, then OAuth (tokens cascade with their grant)
  await tx.delete(apiKeys).where(eq(apiKeys.userId, userId));
  await tx
    .delete(oauthAuthRequests)
    .where(eq(oauthAuthRequests.userId, userId));
  await tx.delete(oauthGrants).where(eq(oauthGrants.userId, userId));

  await tx
    .delete(marketDataCredentials)
    .where(eq(marketDataCredentials.userId, userId));
  await tx
    .delete(marketDataSettings)
    .where(eq(marketDataSettings.userId, userId));

  // Personal content. Items before groups (their FK only nulls the group)
  await tx.delete(chartStates).where(eq(chartStates.userId, userId));
  await tx.delete(watchlistItems).where(eq(watchlistItems.userId, userId));
  await tx.delete(watchlistGroups).where(eq(watchlistGroups.userId, userId));
  await tx.delete(tradeNotes).where(eq(tradeNotes.userId, userId));
  await tx.delete(tradePlaybooks).where(eq(tradePlaybooks.userId, userId));

  // Copy trading (still a stub; defensive): the trader profile is delisted
  // and loses its public name, every follow on either side ends.
  // copy_executions stay as records.
  const mine = await tx
    .update(traders)
    .set({ status: 'delisted', displayName: '' })
    .where(eq(traders.userId, userId))
    .returning({ id: traders.id });
  await tx
    .update(copyFollows)
    .set({ status: 'terminated' })
    .where(
      and(
        ne(copyFollows.status, 'terminated'),
        mine.length > 0
          ? sql`(${copyFollows.followerUserId} = ${userId} or ${inArray(
              copyFollows.traderId,
              mine.map((t) => t.id),
            )})`
          : eq(copyFollows.followerUserId, userId),
      ),
    );

  return { alertsChanged: alerts.length > 0 };
}

export interface DeleteAccountOptions {
  now?: () => Date;
  /**
   * Budget for the last reconcile of each bound account before its key is
   * destroyed. All accounts reconcile in parallel, so this is also the
   * total. 0 skips it (tests).
   */
  reconcileBudgetMs?: number;
  /**
   * Delay of the follow-up sweep (see sweepDeletedAccount); null = none
   * (tests run it themselves)
   */
  sweepAfterMs?: number | null;
}

export type DeleteAccountResult =
  | {
      ok: true;
      alreadyDeleted: boolean;
      /** Privy confirmed the user gone (now or by an earlier attempt) */
      privyDeleted: boolean;
    }
  | { ok: false; error: 'not_found' };

/**
 * Same budget logic as one-click unbind's, doubled: someone deleting their
 * account isn't in an emergency, but the request must still come back in
 * reasonable time, and a failed reconcile never blocks the deletion
 */
const DELETION_RECONCILE_BUDGET_MS = 8_000;

/** Long enough for any request that resolved the user before the commit */
const SWEEP_AFTER_MS = 10_000;

export async function deleteAccount(
  user: { id: string; privyDid: string },
  opts: DeleteAccountOptions = {},
): Promise<DeleteAccountResult> {
  const now = opts.now?.() ?? new Date();
  const budget = opts.reconcileBudgetMs ?? DELETION_RECONCILE_BUDGET_MS;

  // The last reconcile while keys still exist: the true final state of
  // in-flight local orders and the fills the cursor hasn't reached are lost
  // with the key (see reconcileBeforeCredentialLoss). Best effort, never
  // throws; outside the transaction because it talks to exchanges.
  if (budget > 0) {
    const bound = await db.query.exchangeAccounts.findMany({
      where: and(
        eq(exchangeAccounts.userId, user.id),
        eq(exchangeAccounts.status, 'active'),
      ),
    });
    await Promise.all(
      bound.map((row) => reconcileBeforeCredentialLoss(row, budget)),
    );
  }

  const tombstone = deletedIdentityTombstone(user.privyDid);
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: users.id,
        deletedAt: users.deletedAt,
        privyDeletedAt: users.privyDeletedAt,
      })
      .from(users)
      .where(eq(users.id, user.id))
      .for('update');
    if (!row) return { kind: 'not_found' as const };
    if (row.deletedAt) {
      return {
        kind: 'already' as const,
        privyDeleted: row.privyDeletedAt !== null,
      };
    }
    // The binding transaction's lock: a bind in flight either commits first
    // (and its row is unbound below) or rechecks deleted_at inside the same
    // lock after we commit and refuses (routes/exchange-accounts.ts)
    await lockUserBinding(tx, user.id);
    const { alertsChanged } = await scrubUserData(tx, user.id, now);
    await onAccountDeletion(tx, { userId: user.id, now });
    // An earlier deletion of the same identity holds the tombstone (only
    // possible for rows from before #2399, when the Privy user was kept and
    // the identity could re-register): move it aside so exactly one row
    // answers "was this identity deleted" (lib/users.ts)
    await tx
      .update(users)
      .set({ privyDid: sql`${users.privyDid} || ':' || ${users.id}::text` })
      .where(eq(users.privyDid, tombstone));
    await tx
      .update(users)
      .set({ privyDid: tombstone, email: null, lang: null, deletedAt: now })
      .where(eq(users.id, user.id));
    return { kind: 'deleted' as const, alertsChanged };
  });
  if (outcome.kind === 'not_found') return { ok: false, error: 'not_found' };
  if (outcome.kind === 'already') {
    return {
      ok: true,
      alreadyDeleted: true,
      privyDeleted: outcome.privyDeleted,
    };
  }

  forgetPrivyDid(user.id);
  if (outcome.alertsChanged) await bumpPriceAlertsVersion();
  console.log(`[audit] account deleted user=${user.id}`);
  // Committed: the account is deleted whatever Privy says now. One call,
  // bounded by a timeout, never retried here (lib/privy-user-deletion.ts)
  const privyDeleted = await deletePrivyUserOf(user.id, user.privyDid);
  const after =
    opts.sweepAfterMs === undefined ? SWEEP_AFTER_MS : opts.sweepAfterMs;
  if (after !== null) {
    // Best effort: a restart in between loses it, and the only thing it
    // would have caught is content a request already in flight wrote in
    // those seconds
    setTimeout(() => {
      sweepDeletedAccount(user.id).catch((e: unknown) =>
        console.warn(
          `[account-deletion] follow-up sweep failed user=${user.id}: ${e instanceof Error ? e.message : e}`,
        ),
      );
    }, after).unref();
  }
  return { ok: true, alreadyDeleted: false, privyDeleted };
}

/**
 * Runs the scrub again on an already deleted account. Requests that
 * resolved the user just before the deletion committed can still write
 * (an alert, a note, a conditional order); new requests can't — the DID no
 * longer resolves. Does nothing for a live account.
 */
export async function sweepDeletedAccount(userId: string): Promise<boolean> {
  const now = new Date();
  const swept = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ deletedAt: users.deletedAt })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    if (!row?.deletedAt) return null;
    await lockUserBinding(tx, userId);
    const r = await scrubUserData(tx, userId, now);
    await onAccountDeletion(tx, { userId, now });
    return r;
  });
  if (swept?.alertsChanged) await bumpPriceAlertsVersion();
  return swept !== null;
}
