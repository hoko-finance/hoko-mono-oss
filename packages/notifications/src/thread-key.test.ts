import { describe, expect, test } from 'bun:test';
import {
  optionThreadKey,
  orderThreadKey,
  perpPositionKey,
  positionThreadKey,
} from './thread-key';

/**
 * Three producers build the position identity — engine's liquidation alerts
 * (dedupe keys + thread), api's claim path (exchange-executed protective
 * legs without a parent order) and api's positionless reap. They only land
 * in one Telegram reply chain if the string is byte-identical, so the format
 * is pinned here rather than in each producer's own test.
 */
describe('perp position thread keys', () => {
  const ACCT = '5542b751-67a6-47f3-83e7-bcf3515ba9ca';

  test('perpPositionKey is the perp_positions unique index, in order', () => {
    expect(perpPositionKey(ACCT, 'BTC-USDT-PERP', 'long', 'isolated')).toBe(
      `${ACCT}:BTC-USDT-PERP:long:isolated`,
    );
  });

  test('positionThreadKey is one round: identity + epoch ms', () => {
    const epoch = new Date('2026-11-02T03:53:00.123Z');
    expect(
      positionThreadKey(
        perpPositionKey(ACCT, 'BTC-USDT-PERP', 'short', 'cross'),
        epoch,
      ),
    ).toBe(`position:${ACCT}:BTC-USDT-PERP:short:cross:${epoch.getTime()}`);
  });

  /**
   * The bug this pins (2026-11-02): with the identity alone as the key, a
   * reopened short's alerts quoted a liquidation alert from a short closed
   * long before — the Telegram anchor is first-message-wins, forever.
   */
  test('two rounds of the same slot are two threads', () => {
    const key = perpPositionKey(ACCT, 'BTC-USDT-PERP', 'short', 'cross');
    expect(positionThreadKey(key, new Date(1))).not.toBe(
      positionThreadKey(key, new Date(2)),
    );
  });

  test('the three namespaces never collide', () => {
    const key = perpPositionKey(ACCT, 'BTC-USDT-PERP', 'long', 'cross');
    const pos = positionThreadKey(key, new Date(0));
    expect(pos).not.toBe(orderThreadKey(key));
    expect(pos).not.toBe(optionThreadKey(ACCT, key));
  });
});
