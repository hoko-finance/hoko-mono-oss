import { describe, expect, test } from 'bun:test';
import { AuthError } from './errors';
import { PushSubscription } from './subscription';

/**
 * PushSubscription's two endings (#420): unsubscribe = someone closed it
 * deliberately (normal done), fail = the exchange won't let us subscribe
 * (for await throws that error). Private-stream consumers rely on this
 * distinction to decide whether to record the account fault window.
 */
const authErr = () => new AuthError('okx', 'auth failed', { code: '60032' });

describe('PushSubscription.fail', () => {
  test('the pending for await throws that error', async () => {
    const sub = new PushSubscription<number>();
    const err = authErr();
    const consumed: number[] = [];
    const loop = (async () => {
      for await (const v of sub) consumed.push(v);
    })();
    sub.push(1);
    await Bun.sleep(0);
    sub.fail(err);
    expect(
      await loop.then(
        () => 'done',
        (e: unknown) => e,
      ),
    ).toBe(err);
    expect(consumed).toEqual([1]);
  });

  test('queued frames are delivered first, the error comes after them; done after it is yielded once', async () => {
    const sub = new PushSubscription<number>();
    const err = authErr();
    sub.push(1);
    sub.push(2);
    sub.fail(err);
    const it = sub[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ value: 1, done: false });
    expect(await it.next()).toEqual({ value: 2, done: false });
    expect(await it.next().catch((e: unknown) => e)).toBe(err);
    expect((await it.next()).done).toBe(true);
  });

  test('pushes after fail are dropped; onUnsubscribe still fires (closes the connection)', async () => {
    const sub = new PushSubscription<number>();
    let cleaned = 0;
    sub.onUnsubscribe = () => {
      cleaned += 1;
    };
    sub.fail(authErr());
    sub.push(9);
    expect(cleaned).toBe(1);
    const it = sub[Symbol.asyncIterator]();
    expect(await it.next().catch((e: unknown) => e)).toBeInstanceOf(AuthError);
    expect((await it.next()).done).toBe(true);
  });

  test('fail on an already unsubscribed subscription is a no-op: closing it ourselves is a normal end', async () => {
    const sub = new PushSubscription<number>();
    sub.unsubscribe();
    sub.fail(authErr());
    expect((await sub[Symbol.asyncIterator]().next()).done).toBe(true);
  });
});
