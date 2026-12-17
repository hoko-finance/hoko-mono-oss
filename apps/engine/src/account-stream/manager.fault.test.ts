import { afterEach, describe, expect, mock, test } from 'bun:test';
import { AuthError, ExchangeUnavailableError } from '@hoko/exchange-adapters';

/**
 * Private stream ends with AuthError → record an account fault window (#420),
 * with `background: false`: private streams are only open while the user is
 * watching, so they're present and no notification is pushed. Other errors
 * (unexplained login failure, ack timeout) aren't recorded. Backoff behavior
 * is unchanged in both cases.
 *
 * ⚠️ mock.module is process-wide (see the comment in
 * lib/notify-events.test.ts): the stub **forwards to the real implementation
 * by default** and only intercepts while this file has `capturing` on;
 * outside that, behavior is the same as without the mock.
 */
const faults: unknown[] = [];
let capturing = false;

const real = await import('@hoko/notifications');
mock.module('@hoko/notifications', () => ({
  ...real,
  recordAccountFault: async (db: unknown, params: unknown) => {
    if (!capturing) {
      return (
        real.recordAccountFault as unknown as (
          d: unknown,
          p: unknown,
        ) => Promise<void>
      )(db, params);
    }
    faults.push(params);
  },
}));

const { AccountStreamManager } = await import('./manager');

afterEach(() => {
  capturing = false;
  faults.length = 0;
});

/**
 * A subscription that ends with err right away (the shape of the adapter's
 * fatal → PushSubscription.fail)
 */
function failingSub(err: Error) {
  return {
    unsubscribe() {},
    [Symbol.asyncIterator]() {
      return { next: () => Promise.reject(err) };
    },
  };
}

async function pumpUntilEnd(err: Error) {
  const m = new AccountStreamManager() as any;
  const account = { id: 'acct-a', userId: 'user-a', exchange: 'okx' };
  const stream = {
    account,
    sub: failingSub(err),
    close: async () => {},
    stopping: false,
  };
  m.streams.set(account.id, stream);
  capturing = true;
  await m.pump(stream);
  capturing = false;
  // Wait for the fire-and-forget recordAccountFault to land
  await Bun.sleep(0);
  return m;
}

describe('account-stream: an auth failure on the private stream records an account fault window', () => {
  test('AuthError → recorded once, background: false (no notification); backoff as usual', async () => {
    const m = await pumpUntilEnd(
      new AuthError('okx', 'okx private ws auth failed', { code: '60032' }),
    );
    expect(faults).toEqual([
      { accountId: 'acct-a', code: 'invalid_key', background: false },
    ]);
    expect(m.streams.has('acct-a')).toBe(false);
    expect(m.retryAt.get('acct-a')).toBeGreaterThan(Date.now());
  });

  test('an IP whitelist code keeps its original code → recorded as ip_rejected', async () => {
    await pumpUntilEnd(
      new AuthError('okx', 'okx private ws auth failed', { code: '50110' }),
    );
    expect(faults).toEqual([
      { accountId: 'acct-a', code: 'ip_rejected', background: false },
    ]);
  });

  test('non-auth errors (generic login failure / ack timeout) are not recorded; backoff unchanged', async () => {
    const m = await pumpUntilEnd(
      new ExchangeUnavailableError('okx', 'okx private ws error 60009', {
        code: '60009',
      }),
    );
    expect(faults).toEqual([]);
    expect(m.retryAt.get('acct-a')).toBeGreaterThan(Date.now());
  });
});
