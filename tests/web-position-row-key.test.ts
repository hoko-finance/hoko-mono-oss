/**
 * Position row key (Issue #458). The same account, contract and side can have
 * both a cross and an isolated position at once: without the margin mode
 * dimension the two rows collide on one React key, and stateful subtrees (the
 * size already entered in the close form) cross over to the other position by
 * position in the list.
 */
import { describe, expect, test } from 'bun:test';
import { positionRowKey } from '../apps/web/src/lib/position-row-key';

const pos = (marginMode?: 'cross' | 'isolated') => ({
  ref: {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-PERP',
  },
  side: 'long' as const,
  ...(marginMode ? { marginMode } : {}),
});

describe('positionRowKey', () => {
  test('cross and isolated on the same side: different keys', () => {
    expect(positionRowKey('acc', pos('cross'))).not.toBe(
      positionRowKey('acc', pos('isolated')),
    );
  });

  test('default mode and an explicit mode do not collide', () => {
    const keys = new Set(
      [undefined, 'cross', 'isolated'].map((m) =>
        positionRowKey('acc', pos(m as 'cross' | 'isolated' | undefined)),
      ),
    );
    expect(keys.size).toBe(3);
  });

  test('the same position is stable across rounds, and different accounts do not collide', () => {
    expect(positionRowKey('acc', pos('cross'))).toBe(
      positionRowKey('acc', pos('cross')),
    );
    expect(positionRowKey('a1', pos('cross'))).not.toBe(
      positionRowKey('a2', pos('cross')),
    );
  });
});
