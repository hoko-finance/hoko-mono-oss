import {
  currentEngineTelemetryContext,
  setIdentityLookupForTest,
} from '../lib/telemetry-context';

/**
 * Shared helpers for #418's per-module "unit of work carries the account
 * context" tests: a stubbed identity lookup (users.id `user-x` →
 * `did:privy:user-x`, account `acct-x` → `user-x`), and "read the context
 * after an async boundary" — reading it correctly after concurrent units
 * interleave is what proves there's no cross-talk.
 */
export function stubIdentityLookup(): () => void {
  setIdentityLookupForTest({
    privyDid: async (userId) => `did:privy:${userId}`,
    accountOwner: async (accountId) => accountId.replace('acct-', 'user-'),
  });
  return () => setIdentityLookupForTest(undefined);
}

export const expectedContext = (accountId: string) => ({
  account_id: accountId,
  userId: `did:privy:${accountId.replace('acct-', 'user-')}`,
});

/**
 * Read the current reporting context after ms (letting concurrent sibling
 * units run first)
 */
export async function contextAfter(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
  return currentEngineTelemetryContext();
}

/**
 * Temporarily replace one method on an object (db.query.* / an instance's
 * private method); returns a restore function.
 * Not mock.module: it's process-wide, rewrites modules already in the
 * registry, and poisons other tests in the same process.
 */
export function stubMethod(
  target: object,
  key: string,
  impl: (...args: never[]) => unknown,
): () => void {
  const t = target as Record<string, unknown>;
  const had = Object.hasOwn(t, key);
  const prev = t[key];
  t[key] = impl;
  return () => {
    if (had) t[key] = prev;
    else delete t[key];
  };
}
