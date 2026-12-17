import { schema } from '@hoko/db';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { deletePrivyUser } from '../middleware/auth';
import { db } from './db';

const { users } = schema;

/**
 * Deleting the Privy user of a deleted account (#2399; user decision of
 * 2026-12-16: the login email is not kept).
 *
 * The local deletion commits first and never waits on or rolls back for
 * Privy. If the Privy call fails, `users.privy_deleted_at` stays null and
 * there are exactly two more chances, neither of them a loop:
 * - the next time that identity shows up (an old token, or the same email
 *   logging in again — Privy still has it, so it's the same DID), ensureUser
 *   refuses it with `account_deleted` and fires one more attempt here, at
 *   most once per cooldown per process (an open tab hitting 401s must not
 *   turn into a stream of Privy calls);
 * - apps/api/scripts/list-privy-undeleted.ts lists the rest for a person to
 *   follow up in the Privy console. The DID itself is not stored (the
 *   tombstone is its hash), so only a request from that identity can retry.
 *
 * `privyUserDeletion.deleteUser` is an object property so tests can replace
 * it (spyOn) — nothing here may reach the real Privy API from a test.
 */
export const privyUserDeletion = { deleteUser: deletePrivyUser };

/**
 * Deletes the Privy user and, once Privy confirms it's gone (deleted or
 * 404), records that on the deleted row. Never throws; true = gone.
 * Refuses unless the row is already marked deleted: a live account's login
 * must never be deleted by a stray call, and the row is re-read for it.
 */
export async function deletePrivyUserOf(
  userId: string,
  privyDid: string,
): Promise<boolean> {
  let row: { deletedAt: Date | null; privyDeletedAt: Date | null } | undefined;
  try {
    row = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { deletedAt: true, privyDeletedAt: true },
    });
  } catch (e) {
    console.warn(
      `[account-deletion] 读取账号失败，跳过 Privy 删除 user=${userId}: ${e instanceof Error ? e.message : e}`,
    );
    return false;
  }
  if (!row?.deletedAt) return false;
  if (row.privyDeletedAt) return true;
  const outcome = await privyUserDeletion.deleteUser(privyDid);
  if (outcome === 'failed') {
    console.error(
      `[ALERT][account-deletion] Privy 用户删除失败，本地已删除；登录邮箱仍在 Privy，待该身份再次请求时补删或人工处理 user=${userId}`,
    );
    return false;
  }
  try {
    await db
      .update(users)
      .set({ privyDeletedAt: new Date() })
      .where(
        and(
          eq(users.id, userId),
          isNotNull(users.deletedAt),
          isNull(users.privyDeletedAt),
        ),
      );
  } catch (e) {
    // Privy already confirmed; a missing stamp only means a later request
    // asks again and gets a 404, which also counts as gone
    console.warn(
      `[account-deletion] privy_deleted_at 写入失败 user=${userId}: ${e instanceof Error ? e.message : e}`,
    );
  }
  console.log(`[audit] privy user deleted user=${userId} (${outcome})`);
  return true;
}

/** Between two retries for the same deleted account in one process */
export const PRIVY_RETRY_COOLDOWN_MS = 15 * 60_000;

/**
 * Per-process gate for the opportunistic retry: one attempt in flight per
 * account, and none again before the cooldown is over. Pure (takes the
 * clock) for the tests.
 */
export function createRetryGate(cooldownMs = PRIVY_RETRY_COOLDOWN_MS) {
  const lastTry = new Map<string, number>();
  return {
    /** Claims an attempt for this account now; false = skip it */
    claim(userId: string, nowMs: number): boolean {
      const last = lastTry.get(userId);
      if (last !== undefined && nowMs - last < cooldownMs) return false;
      lastTry.set(userId, nowMs);
      // Keep the map from growing with every deleted account ever seen
      if (lastTry.size > 10_000) {
        for (const [id, at] of lastTry) {
          if (nowMs - at >= cooldownMs) lastTry.delete(id);
        }
      }
      return true;
    },
  };
}

const retryGate = createRetryGate();

/**
 * Called by ensureUser when a request's DID matches a deleted account whose
 * Privy user isn't confirmed gone. Fire-and-forget: the request is answered
 * with `account_deleted` regardless. Returns the attempt (tests await it),
 * or null when the gate skipped it.
 */
export function retryPrivyUserDeletion(
  userId: string,
  privyDid: string,
  nowMs = Date.now(),
): Promise<boolean> | null {
  if (!retryGate.claim(userId, nowMs)) return null;
  return deletePrivyUserOf(userId, privyDid);
}
