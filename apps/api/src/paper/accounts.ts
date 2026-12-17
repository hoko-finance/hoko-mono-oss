/**
 * Paper accounts (#1899): one `exchange_accounts` row per price source
 * (okx, bitget, and since epic #1997 deribit — options only), all backed by
 * the user's single paper wallet.
 *
 * Why real `exchange_accounts` rows instead of a paper-only table: every
 * trading path in api and engine (order, sync, protection, notifications)
 * resolves an account row and decrypts its credentials, then asks the
 * adapter for a private client. With the paper adapters installed, the
 * same row shape gives a PaperTradingClient and all of those paths run
 * unchanged (Discussion #1895). So the row must look like a bound account
 * in every column those paths read:
 *
 * - `simulated = false` — true would make the api send the venues' demo
 *   header and price against the **demo** book (#1908); paper matches
 *   against the live book;
 * - `exchange_account_ref = 'paper'` — the per-account unique index
 *   (user, exchange, simulated, ref) then makes the row idempotent;
 * - credentials = `paperCredentials` (the wallet owner + the fixed
 *   placeholder), sealed by the same envelope (`writeBoundAccount`) as a
 *   real binding, so decryption and AAD checks are the same code;
 * - `last_check` = what PaperTradingClient's `verifyCredentials` reports
 *   (trade permission on: `resolveOptionAccount` refuses rows without it).
 */

import { schema } from '@hoko/db';
import {
  PAPER_SOURCES,
  type PaperSource,
  paperCredentials,
} from '@hoko/paper-venue';
import type { ApiKeyCheckResult } from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import { boundAccountValues } from '../cloud-hooks';
import { countBoundAccounts, lockUserBinding } from '../lib/account-bind-guard';
import { type BindValues, writeBoundAccount } from '../lib/account-row-write';
import { isOptionSyncable, isPerpSyncable } from '../lib/activity-meta';
import type { db as apiDb } from '../lib/db';
import { accountLimitHit } from '../lib/rebind-plan';

const { exchangeAccounts } = schema;

type Db = typeof apiDb;
type AccountRow = typeof exchangeAccounts.$inferSelect;

export const PAPER_ACCOUNT_REF = 'paper';
/**
 * 「模拟交易」, not 「模拟盘」 (#1911): 「模拟盘」 is what the terminal calls an
 * exchange's own demo environment (the `shell-demo` badge), and a paper
 * account labelled that way reads as a venue demo key.
 */
export const PAPER_ACCOUNT_LABEL = 'Hoko 模拟交易';

/**
 * What rows created before the rename carry; ensure rewrites exactly this
 * value (a label the user changed themselves is theirs and stays).
 */
export const LEGACY_PAPER_ACCOUNT_LABEL = 'Hoko 模拟盘';

/** What PaperTradingClient's verifyCredentials returns, plus the ref. */
export const PAPER_ACCOUNT_CHECK: ApiKeyCheckResult = {
  valid: true,
  permissions: { read: true, trade: true, withdraw: false },
  ipWhitelisted: true,
  accountId: PAPER_ACCOUNT_REF,
};

function paperAccountValues(): BindValues {
  return {
    label: PAPER_ACCOUNT_LABEL,
    simulated: false,
    // Same mask rule as a binding (first 5 chars): 'paper*****'
    apiKeyMasked: 'paper*****',
    status: 'active',
    lastCheck: PAPER_ACCOUNT_CHECK,
    exchangeAccountRef: PAPER_ACCOUNT_REF,
    // Same seam call as the bind route, so the row has the edition's
    // columns in the same state a binding leaves them (null: no master uid)
    ...boundAccountValues(PAPER_ACCOUNT_CHECK),
    brokerAffiliation: null,
    ipWhitelisted: true,
    authFaultCode: null,
    authFaultSince: null,
    authFaultLastAt: null,
    authFaultCount: 0,
    authFaultNotice: null,
  };
}

/**
 * Sync stamps for a row inserted just now: the columns the regular syncs
 * write for that source (perps for okx / bitget, options for okx / deribit),
 * set to the insert time.
 *
 * Why: the positions summary reports an account with no sync stamp at all
 * as `error: 'unavailable'`, and the dashboard counts those as accounts
 * whose positions "could not be fetched". The dashboard asks about a second
 * after ensure, while the first sync is still running, so every new paper
 * user saw "3 个账户的持仓未取到" for one polling round. For a row that did
 * not exist a moment ago that state is already known: nothing was ever
 * traded through it, and its positions live in this database, so "synced,
 * nothing open" is the fact, not a guess. The regular staleness rule takes
 * over from here (ensure also starts a real sync right away).
 *
 * Only for inserts: a revived `unbound` / `invalid` row may have mirror rows
 * from before, and only a real sync may vouch for those.
 */
export function freshPaperRowSyncStamps(
  source: PaperSource,
  now: Date,
): Pick<BindValues, 'perpsSyncedAt' | 'optionsSyncedAt'> {
  return {
    ...(isPerpSyncable(source) ? { perpsSyncedAt: now } : {}),
    ...(isOptionSyncable(source) ? { optionsSyncedAt: now } : {}),
  };
}

export type EnsurePaperAccountsResult =
  | { ok: true; accounts: AccountRow[]; created: number }
  | { ok: false; limit: { scope: 'exchange' | 'user'; max: number } };

/**
 * Ensures the user's paper account rows (one per `PAPER_SOURCES`);
 * idempotent. A user whose rows predate a source (Deribit, epic #1997) gets
 * the missing one on the next call. Under the same
 * per-user bind lock as the bind route, so concurrent calls (two tabs on
 * first load) serialize and the second sees the first's rows.
 *
 * Account limits are respected the way the bind route counts them, and
 * checked for **both** rows before writing either: a half-provisioned pair
 * (okx but no bitget) would look like a working setup with one venue
 * mysteriously missing.
 *
 * A row in `invalid` is rewritten in place; an `unbound` one (no route in
 * paper mode unbinds, but an operator might) is revived rather than
 * duplicated.
 */
export async function ensurePaperAccounts(
  db: Db,
  userId: string,
  limits: { perExchange: number; perUser: number },
): Promise<EnsurePaperAccountsResult> {
  return db.transaction(async (tx) => {
    await lockUserBinding(tx, userId);
    const plan: {
      source: PaperSource;
      keep?: AccountRow;
      target?: AccountRow;
      adds: boolean;
    }[] = [];
    for (const source of PAPER_SOURCES) {
      const rows = await tx.query.exchangeAccounts.findMany({
        where: and(
          eq(exchangeAccounts.userId, userId),
          eq(exchangeAccounts.exchange, source),
          eq(exchangeAccounts.simulated, false),
          eq(exchangeAccounts.exchangeAccountRef, PAPER_ACCOUNT_REF),
        ),
      });
      const active = rows.find((r) => r.status === 'active');
      if (active) {
        plan.push({ source, keep: active, adds: false });
        continue;
      }
      const invalid = rows.find((r) => r.status === 'invalid');
      if (invalid) {
        plan.push({ source, target: invalid, adds: false });
        continue;
      }
      plan.push({
        source,
        target: rows.find((r) => r.status === 'unbound'),
        adds: true,
      });
    }

    let pendingAdds = 0;
    for (const p of plan) {
      if (!p.adds) continue;
      const counts = await countBoundAccounts(tx, {
        userId,
        exchange: p.source,
      });
      const hit = accountLimitHit(
        {
          sameExchange: counts.sameExchange,
          total: counts.total + pendingAdds,
        },
        limits,
        true,
      );
      if (hit) return { ok: false as const, limit: hit };
      pendingAdds += 1;
    }

    const accounts: AccountRow[] = [];
    let created = 0;
    for (const p of plan) {
      if (p.keep) {
        if (p.keep.label === LEGACY_PAPER_ACCOUNT_LABEL) {
          const [renamed] = await tx
            .update(exchangeAccounts)
            .set({ label: PAPER_ACCOUNT_LABEL })
            .where(
              and(
                eq(exchangeAccounts.id, p.keep.id),
                eq(exchangeAccounts.label, LEGACY_PAPER_ACCOUNT_LABEL),
              ),
            )
            .returning();
          accounts.push(renamed ?? p.keep);
          continue;
        }
        accounts.push(p.keep);
        continue;
      }
      const [row] = await writeBoundAccount(tx, {
        target: p.target,
        userId,
        exchange: p.source,
        // Same shape the bind route seals for that exchange (OKX / Bitget:
        // apiKey / apiSecret / passphrase; Deribit: no passphrase)
        credentials: {
          ...paperCredentials(p.source, userId),
          simulated: false,
        },
        values: {
          ...paperAccountValues(),
          ...(p.target ? {} : freshPaperRowSyncStamps(p.source, new Date())),
        },
      });
      if (!row) throw new Error('paper accounts: write returned no row');
      accounts.push(row);
      if (p.adds) created += 1;
    }
    return { ok: true as const, accounts, created };
  });
}

/** The user's active paper account rows (for reset's sync). */
export async function activePaperAccounts(
  db: Db,
  userId: string,
): Promise<AccountRow[]> {
  return db.query.exchangeAccounts.findMany({
    where: and(
      eq(exchangeAccounts.userId, userId),
      eq(exchangeAccounts.simulated, false),
      eq(exchangeAccounts.exchangeAccountRef, PAPER_ACCOUNT_REF),
      eq(exchangeAccounts.status, 'active'),
    ),
  });
}
