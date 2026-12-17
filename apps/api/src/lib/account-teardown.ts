import { schema } from '@hoko/db';
import { endAccountPositionRounds } from '@hoko/notifications';
import { eq } from 'drizzle-orm';
import type { db } from './db';
import { syncOptionActivity } from './option-activity';
import { syncPerpActivity } from './perp-activity';

/**
 * What happens to an exchange account row when it stops being usable —
 * account switch, one-click unbind (routes/exchange-accounts.ts) and account
 * deletion (lib/account-deletion.ts, #2333) all go through here, so the
 * three can't drift apart on what "credentials gone" leaves behind.
 */

const { exchangeAccounts, optionPositions, perpPlanOrders, perpPositions } =
  schema;

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The columns an unbound row is written with: the ciphertext is destroyed
 * (`''`, the columns are NOT NULL) and the masked key goes with it. The row
 * itself is kept for audit and so history stays attributed.
 */
export function unboundCredentialValues(now: Date) {
  return {
    status: 'unbound' as const,
    unboundAt: now,
    credentialsCiphertext: '',
    dekCiphertext: '',
    apiKeyMasked: null,
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timeout after ${ms}ms`)),
      ms,
    );
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * The last reconcile before credentials are destroyed (**best effort**;
 * never throws, never blocks the caller).
 *
 * Why this step must exist: the in-flight rows in local orders whose status
 * hasn't converged — pending rows whose placement result is unknown, open
 * rows just filled or cancelled that reconciliation hasn't reached yet — can
 * never have their true final state asked once the old credentials are
 * destroyed. Right now the old row is still active and the ciphertext still
 * exists; it's the last chance to find out. Also pull in the fills and
 * settlement records the fill cursor hasn't reached (likewise permanently
 * lost once destroyed, with upstream retention of only a few days).
 *
 * Three rules:
 * - **Always let failure through**: an already-invalid old Key is precisely
 *   the most common motive for rebinding/unbinding; if it can't reconcile,
 *   it can't, and that must never refuse the user's legitimate operation;
 * - **Capped duration**: reconcileOrders looks up final states one order at
 *   a time serially (8s timeout each); uncapped, it can drag a bind request
 *   out to minutes;
 * - **Late writes after the timeout are harmless**: the timeout just stops
 *   waiting; the sync may still finish in the background. What it writes is
 *   orders final states (converging truth; later is more accurate) and fills
 *   inserts (idempotent via unique key); as for the three mirror snapshots,
 *   readers always filter by active account (see listLocalOptionPositions /
 *   listLocalPerpPlanOrders), so rows rebuilt late are invisible on every
 *   page.
 */
export async function reconcileBeforeCredentialLoss(
  row: typeof exchangeAccounts.$inferSelect,
  budgetMs: number,
): Promise<void> {
  const started = Date.now();
  try {
    // allSettled: a pipeline not supporting the exchange (Deribit has no
    // perps, Bitget no options) returns a reason code, not an exception, but
    // network failures still throw — the two must not sink each other
    await withTimeout(
      Promise.allSettled([
        syncPerpActivity(row.userId, row.exchange, {
          force: true,
          accountId: row.id,
        }),
        syncOptionActivity(row.userId, row.exchange, {
          force: true,
          accountId: row.id,
        }),
      ]),
      budgetMs,
    );
    console.log(
      `[audit] exchange-account final reconcile done account=${row.id} ms=${Date.now() - started}`,
    );
  } catch (e) {
    console.warn(
      `[bind] final reconcile incomplete account=${row.id} ms=${Date.now() - started}: ${reasonText(e)}`,
    );
  }
}

/**
 * The three mirror snapshots are deleted together with "this account row no
 * longer syncing" (shared by account switch / one-click unbind).
 *
 * They are copies of "what's resting on the exchange right now"; once the
 * account leaves sync there's no other cleanup path. Readers always filter by
 * active account (so they're invisible), but kept they're permanent garbage.
 * orders / fills / option_settlements are history logs and are **not**
 * included.
 *
 * The synced-at columns go with them: they describe these snapshots, and the
 * ledger (kept) reconciles against a market only once its column is set
 * again (see reconcileAccount in lib/position-lots). Left set, a rebind
 * reads the deleted snapshot as "flat" and force-closes live lots.
 */
export async function dropAccountMirrors(
  tx: DbTx,
  exchangeAccountId: string,
): Promise<void> {
  await tx
    .delete(perpPositions)
    .where(eq(perpPositions.exchangeAccountId, exchangeAccountId));
  // The row id outlives the binding (a rebind reuses it): its held rounds
  // must not pass to whatever account it describes next
  await endAccountPositionRounds(tx, exchangeAccountId);
  await tx
    .delete(perpPlanOrders)
    .where(eq(perpPlanOrders.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(optionPositions)
    .where(eq(optionPositions.exchangeAccountId, exchangeAccountId));
  await tx
    .update(exchangeAccounts)
    .set({
      perpsSyncedAt: null,
      perpsPositionsSyncedAt: null,
      optionsSyncedAt: null,
    })
    .where(eq(exchangeAccounts.id, exchangeAccountId));
}
