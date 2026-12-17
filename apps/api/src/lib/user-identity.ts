import { schema } from '@hoko/db';
import { eq } from 'drizzle-orm';
import { withTelemetryContext } from '../middleware/trace';
import { db } from './db';

const { users } = schema;

/**
 * users.id → Privy DID. The mapping never changes once established, so it's
 * cached in-process indefinitely.
 *
 * Two uses, both needing "the external identity" rather than the internal row
 * id: the hub's acct channel is named by privyDid; the reported distinct_id
 * must also be the privyDid so it counts as the same person as the frontend's
 * `posthog.identify(privyDid)` (Issue #411).
 */
const didCache = new Map<string, string>();

export async function privyDidOf(userId: string): Promise<string | undefined> {
  const cached = didCache.get(userId);
  if (cached) return cached;
  const row = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { privyDid: true },
  });
  if (row) didCache.set(userId, row.privyDid);
  return row?.privyDid;
}

/**
 * Run fn in "this account's" reporting context: exceptions reported meanwhile
 * carry account_id (a new account's first report bypasses dedupe) and
 * privyDid (distinct_id). For per-account units of work like syncing and
 * fetching equity; the timer path especially needs it — there's no request
 * context there, and exceptions used to all be filed under `service:api`.
 *
 * The DID lookup is **inside** the returned Promise: callers often need
 * "check in-flight → start task → register in-flight" to be synchronous (see
 * the inflight in syncOptionActivity), and awaiting outside would tear that
 * window open. Not found / lookup failure just means one identity fewer; fn
 * runs anyway.
 */
export async function inAccountContext<T>(
  account: { id: string; userId: string },
  fn: () => Promise<T>,
): Promise<T> {
  const userId = await privyDidOf(account.userId).catch(() => undefined);
  return withTelemetryContext({ account_id: account.id, userId }, fn);
}

/**
 * Drops the cached DID of a user whose privy_did was just rewritten
 * (account deletion, #2333): later lookups read the tombstone instead of
 * publishing under — or reporting as — the identity that is gone
 */
export function forgetPrivyDid(userId: string): void {
  didCache.delete(userId);
}
