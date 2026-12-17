import { describe, expect, test } from 'bun:test';
import { isResetClosed } from './paper-reset-close';

describe('isResetClosed', () => {
  const resets = [1_000, 5_000];
  test('unknown PnL spanning a reset: voided by it', () => {
    expect(isResetClosed({ openedAt: 900, closedAt: 1_000 }, resets)).toBe(
      true,
    );
    // The sync that closes the lot runs after the reset
    expect(isResetClosed({ openedAt: 4_000, closedAt: 5_300 }, resets)).toBe(
      true,
    );
  });
  test('an attributed PnL closed by a fill, whatever the times', () => {
    expect(
      isResetClosed(
        { realizedPnlUsd: '0', openedAt: 900, closedAt: 1_000 },
        resets,
      ),
    ).toBe(false);
  });
  test('unknown PnL inside one round is something else', () => {
    expect(isResetClosed({ openedAt: 1_100, closedAt: 4_000 }, resets)).toBe(
      false,
    );
    expect(isResetClosed({ openedAt: 900, closedAt: 1_000 }, [])).toBe(false);
  });
});
