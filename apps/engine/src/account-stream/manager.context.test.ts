import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { currentEngineTelemetryContext } from '../lib/telemetry-context';
import {
  expectedContext,
  stubIdentityLookup,
  stubMethod,
} from '../test-support/account-context';
import { AccountStreamManager } from './manager';

/**
 * #418: on-demand private WS — streams are opened inside the account's
 * reporting context, and the pump is started from there. What must be pinned:
 * when **frames are pushed in from outside the context** (the WS onmessage),
 * processing in the pump still sees the stream's account; the push function
 * here is called outside any context.
 */
let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [stubIdentityLookup()];
});
afterEach(() => {
  for (const fn of restore.reverse()) fn();
});

/**
 * Minimal subscription whose frames the test pushes manually: next() stays
 * pending until push resolves it
 */
function manualSubscription<T>() {
  const waiting: ((r: IteratorResult<T>) => void)[] = [];
  return {
    push(value: T) {
      waiting.shift()?.({ value, done: false });
    },
    end() {
      for (const w of waiting.splice(0)) w({ value: undefined, done: true });
    },
    unsubscribe() {},
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<T>>((resolve) => waiting.push(resolve)),
      };
    },
  };
}

describe('AccountStreamManager account context', () => {
  test('opening a stream and every later frame carry the account of that stream; two streams never leak into each other', async () => {
    const accounts = ['acct-a', 'acct-b'].map((id) => ({
      id,
      userId: id.replace('acct-', 'user-'),
      exchange: 'okx',
    }));
    const m = new AccountStreamManager();
    const subs = new Map<string, ReturnType<typeof manualSubscription>>();
    const opened: Record<string, unknown> = {};
    const published: Record<string, unknown> = {};
    restore.push(
      stubMethod(m, 'holdLeader', async () => true),
      stubMethod(m, 'scanDemands', async () => [
        { kind: 'user', did: 'did:privy:user-a' },
      ]),
      stubMethod(
        m,
        'wantedAccounts',
        async () => new Map(accounts.map((a) => [a.id, a])),
      ),
      // Only replace the "decrypt credentials, build client" step; the pump
      // is real
      stubMethod(m, 'openStream', (account: any) => {
        opened[account.id] = currentEngineTelemetryContext();
        const sub = manualSubscription();
        subs.set(account.id, sub);
        const stream = { account, sub, close: async () => {}, stopping: true };
        void (m as any).pump(stream);
      }),
      stubMethod(m, 'publish', async (account: any) => {
        published[account.id] = currentEngineTelemetryContext();
      }),
    );
    await (m as any).sweep();
    expect(currentEngineTelemetryContext()).toBeUndefined();
    // Push frames in reverse order: no cross-talk regardless of arrival order
    subs.get('acct-b')?.push({ kind: 'resync', ts: 1 });
    subs.get('acct-a')?.push({ kind: 'resync', ts: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const want = {
      'acct-a': expectedContext('acct-a'),
      'acct-b': expectedContext('acct-b'),
    };
    expect(opened).toEqual(want);
    expect(published).toEqual(want);
    for (const sub of subs.values()) sub.end();
  });
});
