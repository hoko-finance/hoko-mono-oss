import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  currentEngineTelemetryContext,
  inAccountContext,
  inAccountIdContext,
  inUserContext,
  setIdentityLookupForTest,
} from './telemetry-context';

/**
 * engine's per-account reporting context (#411 / #418). Modeled on api's
 * middleware/trace.test.ts: pins "concurrent sibling accounts don't bleed
 * into each other", "restored on leaving the unit" and "a failed identity
 * lookup doesn't block the business". DB lookups are stubbed; no database.
 */
const A = { id: 'acct-a', userId: 'user-a' };
const B = { id: 'acct-b', userId: 'user-b' };

let lookups = 0;
beforeEach(() => {
  lookups = 0;
  setIdentityLookupForTest({
    privyDid: async (userId) => {
      lookups += 1;
      return `did:privy:${userId}`;
    },
    accountOwner: async (accountId) => accountId.replace('acct-', 'user-'),
  });
});
afterEach(() => setIdentityLookupForTest(undefined));

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('inAccountContext', () => {
  test('carries account_id and DID inside the unit, restored on exit', async () => {
    const inner = await inAccountContext(A, async () => {
      await tick(1);
      return currentEngineTelemetryContext();
    });
    expect(inner).toEqual({ account_id: 'acct-a', userId: 'did:privy:user-a' });
    expect(currentEngineTelemetryContext()).toBeUndefined();
  });

  test('concurrent sibling accounts never overwrite each other (also when the later one finishes first)', async () => {
    const seen = await Promise.all(
      [A, B].map((acct) =>
        inAccountContext(acct, async () => {
          await tick(acct === A ? 15 : 0);
          return currentEngineTelemetryContext();
        }),
      ),
    );
    expect(seen).toEqual([
      { account_id: 'acct-a', userId: 'did:privy:user-a' },
      { account_id: 'acct-b', userId: 'did:privy:user-b' },
    ]);
  });

  test('nested: the inner unit switches account, leaving it restores the outer one', async () => {
    const got = await inAccountContext(A, async () => {
      const inner = await inAccountContext(B, async () =>
        currentEngineTelemetryContext(),
      );
      return { inner, outer: currentEngineTelemetryContext() };
    });
    expect(got.inner?.account_id).toBe('acct-b');
    expect(got.outer?.account_id).toBe('acct-a');
  });

  test('DID lookup failure still runs fn with only account_id — and does not inherit a DID belonging to someone else from the outer unit', async () => {
    setIdentityLookupForTest({
      privyDid: async (userId) => {
        if (userId === 'user-b') throw new Error('db down');
        return `did:privy:${userId}`;
      },
      accountOwner: async () => undefined,
    });
    const inner = await inAccountContext(A, () =>
      inAccountContext(B, async () => currentEngineTelemetryContext()),
    );
    expect(inner).toEqual({ account_id: 'acct-b' });
  });

  test('in-process DID cache: each user is looked up only once', async () => {
    await inAccountContext(A, async () => {});
    await inAccountContext(A, async () => {});
    expect(lookups).toBe(1);
  });

  /**
   * Exchange errors are reported via queueMicrotask when a NormalizedError is
   * constructed (the adapters' core/errors.ts): the microtask must inherit
   * the account at queue time, or the most important class of exception
   * loses its identity entirely.
   */
  test('queueMicrotask sees the account active at queueing time', async () => {
    const got = await inAccountContext(
      A,
      () =>
        new Promise<string | undefined>((resolve) => {
          queueMicrotask(() =>
            resolve(currentEngineTelemetryContext()?.account_id),
          );
        }),
    );
    expect(got).toBe('acct-a');
  });
});

describe('inAccountIdContext / inUserContext', () => {
  test('accountId only: identity is completed via two hops account → user → DID', async () => {
    const ctx = await inAccountIdContext('acct-b', async () =>
      currentEngineTelemetryContext(),
    );
    expect(ctx).toEqual({ account_id: 'acct-b', userId: 'did:privy:user-b' });
  });

  test('account with no resolvable user still carries account_id — the first-report pass is keyed on the account', async () => {
    setIdentityLookupForTest({
      privyDid: async () => 'x',
      accountOwner: async () => {
        throw new Error('db down');
      },
    });
    const ctx = await inAccountIdContext('acct-z', async () =>
      currentEngineTelemetryContext(),
    );
    expect(ctx).toEqual({ account_id: 'acct-z' });
  });

  test('account-level nesting inside a user-level unit (propagation run → per order)', async () => {
    const got = await inUserContext('user-a', async () => {
      const outer = currentEngineTelemetryContext();
      const inner = await inAccountIdContext('acct-a', async () =>
        currentEngineTelemetryContext(),
      );
      return { outer, inner };
    });
    expect(got.outer).toEqual({ userId: 'did:privy:user-a' });
    expect(got.inner).toEqual({
      account_id: 'acct-a',
      userId: 'did:privy:user-a',
    });
  });
});

test('paths without an account (public market data, heartbeats, startup) are not in any context', () => {
  expect(currentEngineTelemetryContext()).toBeUndefined();
});
