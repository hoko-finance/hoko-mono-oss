import { describe, expect, test } from 'bun:test';
import type { Candle } from '@hoko/schemas';

// atr-stop reaches lib/telemetry through lib/api (see draft-risk-settings.test)
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { ATR_CLOSE_GRACE_MS, atrChangePct, atrRefetchIn, atrStale } =
  await import('./atr-stop');

const H = 3_600_000;
const T0 = 1_000 * H;
const bar = (i: number, high: number, low: number, close: number): Candle => ({
  ts: T0 + i * H,
  open: String(close),
  high: String(high),
  low: String(low),
  close: String(close),
  volume: '0',
});
/** `n` bars of a flat range 2 around 100 */
const flat = (n: number) =>
  Array.from({ length: n }, (_, i) => bar(i, 101, 99, 100));
const P = { mult: 1.5, length: 14, intervalMs: H };

describe('atrChangePct', () => {
  test('multiple × ATR ÷ last close', () => {
    const at = T0 + 50 * H + ATR_CLOSE_GRACE_MS;
    expect(atrChangePct({ candles: flat(50), at }, P)).toBeCloseTo(3, 9);
    expect(
      atrChangePct({ candles: flat(50), at }, { ...P, mult: 2 }),
    ).toBeCloseTo(4, 9);
  });

  test('Wilder’s smoothing, gaps counted by the true range', () => {
    // length 2: TRs 2, 2, then a gap bar 110–108 after a close of 100 → 10;
    // seed (2+2)/2 = 2, then (2 × 1 + 10) / 2 = 6; ÷ close 109
    const candles = [...flat(2), bar(2, 110, 108, 109)];
    const at = T0 + 3 * H + ATR_CLOSE_GRACE_MS;
    expect(
      atrChangePct({ candles, at }, { mult: 1, length: 2, intervalMs: H }),
    ).toBeCloseTo(600 / 109, 9);
  });

  test('the bar forming when asked never counts, nor one closed within the grace', () => {
    const candles = [...flat(50), bar(50, 500, 1, 300)];
    // Mid-bar, and 1 ms before the grace is over
    for (const at of [T0 + 50.5 * H, T0 + 51 * H + ATR_CLOSE_GRACE_MS - 1])
      expect(atrChangePct({ candles, at }, P)).toBeCloseTo(3, 9);
    expect(
      atrChangePct({ candles, at: T0 + 51 * H + ATR_CLOSE_GRACE_MS }, P),
    ).not.toBeCloseTo(3, 1);
  });

  test('fewer than length + 1 closed bars: no value', () => {
    const at = T0 + 100 * H;
    expect(atrChangePct({ candles: flat(14), at }, P)).toBeUndefined();
    expect(atrChangePct({ candles: flat(15), at }, P)).toBeCloseTo(3, 9);
    expect(atrChangePct({ candles: [], at }, P)).toBeUndefined();
  });

  test('a contract that didn’t move has no distance rather than 0', () => {
    const candles = Array.from({ length: 30 }, (_, i) => bar(i, 100, 100, 100));
    expect(atrChangePct({ candles, at: T0 + 40 * H }, P)).toBeUndefined();
  });
});

describe('refreshing', () => {
  test('aims at the next close + grace, whenever it is asked', () => {
    const at = T0 + 0.5 * H;
    const due = T0 + H + ATR_CLOSE_GRACE_MS;
    expect(atrRefetchIn(at, H, at)).toBe(due - at);
    expect(atrRefetchIn(at, H, at + 60_000)).toBe(due - at - 60_000);
    // Overdue: a fixed gap, never 0 (0 turns polling off)
    expect(atrRefetchIn(at, H, due + 1)).toBeGreaterThan(0);
    expect(atrRefetchIn(at, H, due + 1)).toBe(atrRefetchIn(at, H, due + 9_999));
    expect(atrRefetchIn(undefined, H, at)).toBeGreaterThan(0);
  });

  test('one close behind is still used, two are not', () => {
    const at = T0 + 0.5 * H;
    expect(atrStale(at, H, T0 + 1.5 * H)).toBe(false);
    expect(atrStale(at, H, T0 + 2.5 * H)).toBe(true);
  });
});
