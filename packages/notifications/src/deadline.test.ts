import { describe, expect, test } from 'bun:test';
import {
  isSendTimeout,
  type SendTimeoutError,
  withSendDeadline,
} from './deadline';

/**
 * Criteria for the timeout gate. Neither is about "is the feature correct";
 * **other code makes decisions based on them**:
 * - `isSendTimeout` is the push side's switch for "does this failure count";
 *   misjudging it would delete a live subscription after 5 strikes (see
 *   fanoutPush in emit.ts);
 * - after a timeout the underlying request keeps running, and its late
 *   reject must never become an unhandled rejection — that would take down
 *   the whole api / engine process, a power notifications must never have.
 */
describe('withSendDeadline', () => {
  test('normal settle: passes the result through unchanged, unaffected by the deadline', async () => {
    await expect(
      withSendDeadline(Promise.resolve('sent'), 'telegram_send', 50),
    ).resolves.toBe('sent');
  });

  test('timeout: throws SendTimeoutError, and it is recognizable', async () => {
    const stuck = new Promise<never>(() => {});
    const err = await withSendDeadline(stuck, 'telegram_send', 10).catch(
      (e: unknown) => e,
    );
    expect(isSendTimeout(err)).toBe(true);
    expect((err as SendTimeoutError).label).toBe('telegram_send');
    expect((err as Error).message).toBe('telegram_send_timeout_10ms');
  });

  test('an ordinary failure is not a timeout: the push side uses this to decide whether to count it as a failure', async () => {
    const err = await withSendDeadline(
      Promise.reject(new Error('410 Gone')),
      'web_push_send',
      50,
    ).catch((e: unknown) => e);
    expect(isSendTimeout(err)).toBe(false);
  });

  test('underlying failure after the timeout: no unhandled rejection', async () => {
    let unhandled: unknown;
    const onUnhandled = (e: unknown) => {
      unhandled = e;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const late = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Network error')), 20);
      });
      await withSendDeadline(late, 'telegram_send', 5).catch(() => undefined);
      // Wait until the underlying shot actually lands, then see if anyone
      // is screaming
      await new Promise((r) => setTimeout(r, 40));
      expect(unhandled).toBeUndefined();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
