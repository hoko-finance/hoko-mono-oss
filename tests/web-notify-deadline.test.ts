/**
 * Locks down the deadline logic (apps/web/src/lib/deadline.ts).
 *
 * It catches failures like #306: some Service Worker and push service APIs
 * **neither resolve nor reject**, while the buttons calling them keep
 * spinning — showing as "clicked, nothing happens, no error either". Three
 * rules are easy to break casually:
 *
 * 1. **A hung task must return at the deadline**, or the button spins
 *    forever;
 * 2. **A timeout returns a sentinel, not a throw**: as a reject, "timed out"
 *    and "the browser really threw" get lumped together in one catch, and the
 *    UI can only say "失败，请重试" (failed, please retry) — exactly the flaw
 *    that was fixed;
 * 3. **Errors the task itself throws are rethrown as is**, never swallowed as
 *    timeouts: the original exception is the only clue when debugging.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-notification-rules).
 */
import { expect, test } from 'bun:test';
import {
  errDetail,
  TIMED_OUT,
  withTimeout,
} from '../apps/web/src/lib/deadline';

/**
 * Never settles: the failure shape of serviceWorker.ready /
 * pushManager.subscribe
 */
function hangForever<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

test('a hung task returns the sentinel at the deadline instead of staying hung', async () => {
  const started = Date.now();
  const result = await withTimeout(hangForever<string>(), 20);
  expect(result).toBe(TIMED_OUT);
  expect(Date.now() - started).toBeLessThan(1000);
});

test('timeout is a return value, not an exception: callers must be able to handle it apart from "really threw"', async () => {
  // Written as rejects this would throw, and the two failures could no longer
  // be told apart
  expect(await withTimeout(hangForever<number>(), 10)).toBe(TIMED_OUT);
});

test('when the task finishes first it is returned as is; return values like null are not taken as a timeout', async () => {
  expect(await withTimeout(Promise.resolve('ok'), 50)).toBe('ok');
  expect(await withTimeout(Promise.resolve(null), 50)).toBe(null);
});

test('errors thrown by the task itself are rethrown as is, not swallowed as a timeout', async () => {
  const boom = Promise.reject(new TypeError('no active registration'));
  expect(withTimeout(boom, 50)).rejects.toThrow('no active registration');
});

test('the raw exception text carries name and is truncated to fit in a toast', () => {
  expect(errDetail(new TypeError('no active registration'))).toBe(
    'TypeError: no active registration',
  );
  expect(errDetail('plain string')).toBe('plain string');
  const long = errDetail(new Error('x'.repeat(300)));
  expect(long.length).toBe(121);
  expect(long.endsWith('…')).toBe(true);
});
