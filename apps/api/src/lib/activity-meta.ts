import { schema } from '@hoko/db';
import type { ExchangeId } from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import { db } from './db';
import { isPerpTradeExchange } from './perp-order';
import type { SyncErrorCodes } from './sync-error';

const { exchangeAccounts } = schema;

/**
 * Account definitions shared by the two sync pipelines (perp / option) and
 * all their read endpoints: which accounts are active, which can be
 * reconciled, when the last reconciliation succeeded, and why it failed.
 *
 * ## Why a module of its own
 * These used to be **written twice**, in `perp-activity.ts` and
 * `option-activity.ts`, comments copied verbatim. The cross-product activity
 * feed (`activity.ts`) needs both sides, and those two modules in turn need
 * the unified data-fetch layer — leaving it in place would be a cycle.
 *
 * More importantly, "why did the last sync fail" was always **shared state
 * between the two pipelines and the read endpoints**; there just happened to
 * be no third reader before. Here, the writer (sync) and the readers (list
 * endpoints) look at the same table rather than a same-named private Map in
 * each module.
 */

export type ActivityAccount = typeof exchangeAccounts.$inferSelect;

/**
 * Failure reason of the latest sync (cleared on success), two maps keyed by
 * account.
 *
 * **In-process** state: with multiple instances each only knows the result of
 * its own sync. This is intentional — its purpose is to explain to the user
 * looking at the panel "why the data in front of you might not be fresh",
 * not global observability. Putting it in Redis would instead stick one
 * instance's transient failure on everyone's panel.
 */
export const lastPerpSyncError = new Map<string, SyncErrorCodes>();
export const lastOptionSyncError = new Map<string, SyncErrorCodes>();

/**
 * Exchanges whose perps can be reconciled: same definition as the order
 * path's PERP_TRADE_EXCHANGES
 */
export function isPerpSyncable(exchange: ExchangeId): boolean {
  return isPerpTradeExchange(exchange);
}

/**
 * Exchanges whose options can be reconciled: those with private REST
 * open-order/position queries implemented (OKX / Deribit).
 * Other exchanges' local rows are display-only, don't take part in sync, and
 * get no cancel/amend/close buttons on the panel.
 * Same definition as the order path (OPTION_TRADE_EXCHANGES in
 * option-order).
 */
export const OPTION_SYNC_EXCHANGES: readonly ExchangeId[] = ['okx', 'deribit'];

export function isOptionSyncable(exchange: ExchangeId): boolean {
  return OPTION_SYNC_EXCHANGES.includes(exchange);
}

/**
 * All of the user's active exchange accounts (read-only use: no credential
 * decryption, no trading-permission gate)
 */
export async function findActiveAccounts(
  userId: string,
): Promise<ActivityAccount[]> {
  return db.query.exchangeAccounts.findMany({
    where: and(
      eq(exchangeAccounts.userId, userId),
      eq(exchangeAccounts.status, 'active'),
    ),
  });
}

export interface ActivityMeta {
  simulated?: boolean;
  syncedAt?: number;
  syncError?: string;
  syncErrorDetail?: string;
  error?: string;
}

/**
 * Cross-account list metadata (same definition for all read endpoints).
 *
 * - `syncedAt` "更新于" (Updated at): when all relevant accounts have synced,
 *   take the **earliest** — one timestamp vouches for every row in the list,
 *   and only the earliest avoids passing one account's stale data off as
 *   fresh; if any account has never synced it's omitted entirely (no header
 *   shown, rather than a time that doesn't cover everything).
 *   With `scope='both'` (cross-product list), both pipelines' times take part
 *   in the earliest, same reason.
 * - `simulated`: **an aggregate, not an environment criterion**. True only if
 *   all accounts are demo trading, false when mixed. Environment always comes
 *   from the row's `simulated`; judging by this would treat demo orders as
 *   live.
 * - `syncError`: the latest failure reason of any account (the panel has only
 *   one hint slot; report the first).
 *
 * `scope` decides which pipeline's times and errors to look at: the
 * cross-product list looks at both, single-product endpoints only at their
 * own — otherwise the option panel would show a warning about a perp sync
 * failure it can do nothing about.
 */
export function accountsMeta(
  accounts: ActivityAccount[],
  scope: 'perp' | 'option' | 'both',
): ActivityMeta {
  if (accounts.length === 0) return { error: 'no_exchange_account' };

  const parts: { syncedAts: (number | undefined)[]; errors: SyncErrorCodes[] } =
    { syncedAts: [], errors: [] };
  const collect = (
    syncable: (a: ActivityAccount) => boolean,
    at: (a: ActivityAccount) => Date | null,
    errors: Map<string, SyncErrorCodes>,
  ) => {
    const targets = accounts.filter(syncable);
    // A pipeline with no syncable accounts at all is **skipped entirely**
    // rather than contributing an empty array: for a user who only bound
    // Deribit (no perps), the cross-product list shouldn't forever show no
    // update time because "perps never synced"
    if (targets.length === 0) return;
    parts.syncedAts.push(...targets.map((a) => at(a)?.getTime()));
    for (const a of targets) {
      const e = errors.get(a.id);
      if (e) parts.errors.push(e);
    }
  };
  if (scope !== 'option') {
    collect(
      (a) => isPerpSyncable(a.exchange),
      (a) => a.perpsSyncedAt,
      lastPerpSyncError,
    );
  }
  if (scope !== 'perp') {
    collect(
      (a) => isOptionSyncable(a.exchange),
      (a) => a.optionsSyncedAt,
      lastOptionSyncError,
    );
  }

  const allSynced =
    parts.syncedAts.length > 0 && parts.syncedAts.every((t) => t !== undefined);
  const syncError = parts.errors[0];
  return {
    simulated: accounts.every((a) => a.simulated),
    ...(allSynced
      ? { syncedAt: Math.min(...(parts.syncedAts as number[])) }
      : {}),
    ...(syncError ? { syncError: syncError.error } : {}),
    ...(syncError?.detail ? { syncErrorDetail: syncError.detail } : {}),
  };
}
