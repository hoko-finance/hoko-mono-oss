import { schema } from '@hoko/db';
import { eq, sql } from 'drizzle-orm';
import { encryptCredentials } from './crypto';
import type { db } from './db';

const { exchangeAccounts } = schema;

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type AccountRow = typeof exchangeAccounts.$inferSelect;
type AccountInsert = typeof exchangeAccounts.$inferInsert;

/**
 * Columns written at binding besides the three ciphertext columns and
 * ownership (user / exchange / id)
 */
export type BindValues = Omit<
  AccountInsert,
  | 'id'
  | 'userId'
  | 'exchange'
  | 'credentialsCiphertext'
  | 'dekCiphertext'
  | 'kmsKeyId'
>;

/**
 * Write a set of new credentials into an account row: overwrite the row if
 * there is a target (`target`), otherwise insert a new one.
 *
 * Why a function of its own (#828): the ciphertext's AAD v4 binds "user +
 * exchange + account row id", so **encryption must happen after the target
 * is settled** and must use the id of the row finally stored — break this
 * invariant and binding succeeds, then the next order 500s with "ciphertext
 * can't be decrypted", a whole chain away from the root cause. Extracting it
 * is what lets the three paths (overwrite / insert / concurrent unique-index
 * collision) be pinned one by one against a real DB.
 *
 * New rows' ids are generated here and inserted explicitly, not left to the
 * DB default.
 */
export async function writeBoundAccount(
  tx: DbTx,
  args: {
    target: Pick<AccountRow, 'id'> | undefined;
    userId: string;
    exchange: AccountRow['exchange'];
    credentials: unknown;
    values: BindValues;
  },
): Promise<AccountRow[]> {
  const { target, userId, exchange, credentials, values } = args;
  const sealFor = (accountId: string) =>
    encryptCredentials(credentials, { userId, exchange, accountId });

  if (target) {
    return tx
      .update(exchangeAccounts)
      .set({ ...values, ...sealFor(target.id), unboundAt: null })
      .where(eq(exchangeAccounts.id, target.id))
      .returning();
  }
  const newId = crypto.randomUUID();
  const inserted = await tx
    .insert(exchangeAccounts)
    .values({ ...values, ...sealFor(newId), id: newId, userId, exchange })
    // TOCTOU of concurrent binding of the same account is backstopped by the
    // DB partial unique index (audit M-5; deduped per account since #831):
    // when two requests both "find nothing → insert", the later one hits the
    // unique index and takes the DO UPDATE overwrite instead, so no duplicate
    // rows. Concurrency across different accounts is serialized by the
    // binding transaction's per-user advisory lock
    .onConflictDoUpdate({
      target: [
        exchangeAccounts.userId,
        exchangeAccounts.exchange,
        exchangeAccounts.simulated,
        exchangeAccounts.exchangeAccountRef,
      ],
      targetWhere: sql`${exchangeAccounts.status} <> 'unbound'`,
      // Deliberately no ciphertext: ciphertext sealed for newId can't be
      // decrypted on the existing row; re-sealed below with the actual id
      set: { ...values, unboundAt: null },
    })
    .returning();
  const [hit] = inserted;
  if (!hit || hit.id === newId) return inserted;
  // Hit the unique index and landed on the existing row: re-seal once with
  // its id. Same transaction, so no intermediate state is visible
  return tx
    .update(exchangeAccounts)
    .set(sealFor(hit.id))
    .where(eq(exchangeAccounts.id, hit.id))
    .returning();
}
