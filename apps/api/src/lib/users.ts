import { createHash } from 'node:crypto';
import { schema } from '@hoko/db';
import { ACCOUNT_DELETED_ERROR } from '@hoko/schemas';
import { and, eq, isNull } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { newUserValues } from '../cloud-hooks';
import { fetchPrivyEmails } from '../middleware/auth';
import { db } from './db';
import { retryPrivyUserDeletion } from './privy-user-deletion';

const { users } = schema;

/**
 * The privy_did a deleted account's row is rewritten to (#2333):
 * `deleted:<sha256(did)>`. Hashed so the shell keeps no login identifier,
 * yet the same Privy identity coming back is still recognizable (see
 * ensureUser). Exactly one row carries this value per identity — the most
 * recent deletion; an older one is renamed to `<tombstone>:<its id>` by the
 * deletion so the unique column holds (lib/account-deletion.ts). Since the
 * Privy user is deleted too (#2399) an identity normally can't come back
 * and be deleted twice; the rename stays for rows from before that.
 */
export function deletedIdentityTombstone(privyDid: string): string {
  return `deleted:${createHash('sha256').update(privyDid).digest('hex')}`;
}

/**
 * Thrown wherever an authenticated request resolves to a deleted account:
 * a 401 with `account_deleted`, which the web tells apart from an expired
 * login (it shows an "account deleted" screen with a log-out, not the login
 * page)
 */
export function accountDeletedException(): HTTPException {
  return new HTTPException(401, {
    res: new Response(JSON.stringify({ error: ACCOUNT_DELETED_ERROR }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }),
  });
}

/**
 * The deleted account this Privy identity had, if any (by its tombstone).
 * `privyDeletedAt` null = its Privy user isn't confirmed gone yet.
 */
export async function deletedAccountOf(
  privyDid: string,
): Promise<{ id: string; privyDeletedAt: Date | null } | undefined> {
  return db.query.users.findFirst({
    where: eq(users.privyDid, deletedIdentityTombstone(privyDid)),
    columns: { id: true, privyDeletedAt: true },
  });
}

/** Whether this Privy identity's account was deleted */
export async function identityWasDeleted(privyDid: string): Promise<boolean> {
  return (await deletedAccountOf(privyDid)) !== undefined;
}

/**
 * Get the platform user by Privy DID, creating it if absent (persisted on the
 * first call to any authenticated endpoint).
 *
 * A deleted account's DID never gets a new row (#2333 / #2399). Deletion
 * also deletes the Privy user, so the same email logging in again gets a
 * **new** DID and lands in the create branch below as a stranger. The old
 * DID only shows up from what Privy can't take back: access tokens issued
 * before the deletion stay valid for up to an hour, and if the Privy
 * deletion failed the same email still logs in as the same DID. Minting a
 * row for those would revive an empty account under an identity the person
 * asked us to forget, so they get `account_deleted` — and, if the Privy
 * user isn't confirmed gone, one more attempt to delete it
 * (lib/privy-user-deletion.ts; rate-gated, not awaited). If the Privy
 * embedded wallet ever becomes an account (Hyperliquid: deleting the Privy
 * user destroys the wallet), revisit this together with the deletion.
 */
export async function ensureUser(privyDid: string) {
  const found = await db.query.users.findFirst({
    where: eq(users.privyDid, privyDid),
  });
  if (found) return found;
  const deleted = await deletedAccountOf(privyDid);
  if (deleted) {
    if (!deleted.privyDeletedAt) {
      void retryPrivyUserDeletion(deleted.id, privyDid);
    }
    throw accountDeletedException();
  }
  return createUser(privyDid);
}

/**
 * Inserts the user row for this DID (idempotent under concurrent first
 * requests) and returns it. Only ensureUser calls it, after ruling out a
 * deleted identity.
 */
async function createUser(privyDid: string) {
  const inserted = await db
    .insert(users)
    // Full-row insert values come through a seam (#899): the hosted edition's
    // users has extra NOT NULL columns the open-source edition lacks
    .values(newUserValues(privyDid))
    .onConflictDoNothing({ target: users.privyDid })
    .returning({ id: users.id });
  // Only the request that actually created the row asks Privy (getUserById
  // is strictly rate limited; concurrent first requests lose the insert race
  // and skip this). Not awaited: signup shouldn't wait on a Privy round trip,
  // and a failure only leaves email empty for the backfill script.
  const createdId = inserted[0]?.id;
  if (createdId) void recordSignupEmail(createdId, privyDid);
  const created = await db.query.users.findFirst({
    where: eq(users.privyDid, privyDid),
  });
  if (!created) throw new Error(`failed to provision user: ${privyDid}`);
  return created;
}

/**
 * Copies the user's email from Privy into users.email once, at signup, so
 * display-only features can join users directly (e.g. the masked friend
 * column in the hosted edition's invite page) instead of calling Privy per row.
 *
 * It's a snapshot for display, not an identity source: an email changed in
 * Privy later isn't synced, and access policy still asks Privy
 * (fetchPrivyEmails). Never sent to the frontend unmasked.
 *
 * X / wallet logins have no email; the column stays null. Accounts created
 * before this existed are filled by apps/api/scripts/backfill-user-emails.ts.
 */
export async function recordSignupEmail(
  userId: string,
  privyDid: string,
): Promise<void> {
  try {
    const email = (await fetchPrivyEmails(privyDid))?.[0];
    if (email) await writeEmailIfEmpty(userId, email);
  } catch (e) {
    console.error(
      `[users] 注册时写入邮箱失败：${e instanceof Error ? e.message : e}`,
    );
  }
}

/**
 * Writes users.email only when it's still empty — never overwrites, so the
 * signup path and the backfill script can race safely
 */
export async function writeEmailIfEmpty(
  userId: string,
  email: string,
): Promise<void> {
  await db
    .update(users)
    .set({ email: email.trim() })
    .where(and(eq(users.id, userId), isNull(users.email)));
}
