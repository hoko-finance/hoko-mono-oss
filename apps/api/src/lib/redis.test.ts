import { describe, expect, test } from 'bun:test';
import { type SubscribeConn, subscribeWithRetry } from './redis';

/**
 * Subscription failures must be retried (#1099): ioredis only re-subscribes
 * automatically to channels that once got a success ack; a subscription
 * rejected at startup because Redis was unreachable is not restored when
 * Redis comes back.
 */
function fakeConn(failTimes: number) {
  const calls: string[][] = [];
  const conn = {
    status: 'ready',
    subscribe: async (...c: string[]) => {
      calls.push(c);
      if (calls.length <= failTimes) {
        throw new Error('Reached the max retries per request limit');
      }
      return c.length;
    },
    psubscribe: async (...c: string[]) => conn.subscribe(...c),
  };
  return { conn, calls };
}

async function waitFor(cond: () => boolean, ms = 2_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('subscribeWithRetry', () => {
  test('rejected twice, subscribes on the third try after backoff, then never resends', async () => {
    const { conn, calls } = fakeConn(2);
    subscribeWithRetry(conn as unknown as SubscribeConn, {
      kind: 'psubscribe',
      channels: ['md:*', 'acct:*'],
      label: 'test',
      initialDelayMs: 10,
      maxDelayMs: 20,
    });
    await waitFor(() => calls.length === 3);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toEqual([
      ['md:*', 'acct:*'],
      ['md:*', 'acct:*'],
      ['md:*', 'acct:*'],
    ]);
  });

  test('stops retrying once the connection is closed (status=end)', async () => {
    const { conn, calls } = fakeConn(Number.POSITIVE_INFINITY);
    subscribeWithRetry(conn as unknown as SubscribeConn, {
      kind: 'subscribe',
      channels: ['ch'],
      label: 'test',
      initialDelayMs: 10,
      maxDelayMs: 10,
    });
    await waitFor(() => calls.length >= 2);
    conn.status = 'end';
    const n = calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(calls.length).toBe(n);
  });
});
