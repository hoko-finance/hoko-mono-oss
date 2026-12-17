import { describe, expect, test } from 'bun:test';
import { optionExpiryTsFromSymbol } from './symbol';

describe('optionExpiryTsFromSymbol', () => {
  test('coin-margined symbol → millisecond timestamp at 08:00 UTC', () => {
    expect(optionExpiryTsFromSymbol('BTC-27MAR26-70000-C')).toBe(
      Date.UTC(2026, 2, 27, 8),
    );
  });

  test('USD-margined (first segment has _USD) parses the same way', () => {
    expect(optionExpiryTsFromSymbol('BTC_USD-27MAR26-70000-P')).toBe(
      Date.UTC(2026, 2, 27, 8),
    );
    // Deribit's _USDC family
    expect(optionExpiryTsFromSymbol('ETH_USDC-01JAN27-3000-C')).toBe(
      Date.UTC(2027, 0, 1, 8),
    );
  });

  test('fractional strike does not affect the date segment', () => {
    expect(optionExpiryTsFromSymbol('ETH-05DEC26-2812.5-C')).toBe(
      Date.UTC(2026, 11, 5, 8),
    );
  });

  test('matches the output of okxDateToUnified (260327 → 27MAR26)', () => {
    // Unified symbol of OKX's native BTC-USD-260327-70000-C once persisted
    const ts = optionExpiryTsFromSymbol('BTC-27MAR26-70000-C');
    expect(new Date(ts as number).toISOString()).toBe(
      '2026-03-27T08:00:00.000Z',
    );
  });

  test('non-option symbols return undefined (no throw, no guess)', () => {
    expect(optionExpiryTsFromSymbol('BTC-USDT-PERP')).toBeUndefined();
    expect(optionExpiryTsFromSymbol('BTC-USDT')).toBeUndefined();
    expect(optionExpiryTsFromSymbol('')).toBeUndefined();
  });

  test('invalid month abbreviation returns undefined', () => {
    expect(optionExpiryTsFromSymbol('BTC-27XXX26-70000-C')).toBeUndefined();
  });

  test('date overflow does not silently roll over (31FEB26 must not parse as March 3)', () => {
    expect(optionExpiryTsFromSymbol('BTC-31FEB26-70000-C')).toBeUndefined();
    expect(optionExpiryTsFromSymbol('BTC-31APR26-70000-C')).toBeUndefined();
    // Leap day: 2028 is a leap year, 2026 isn't
    expect(optionExpiryTsFromSymbol('BTC-29FEB28-70000-C')).toBe(
      Date.UTC(2028, 1, 29, 8),
    );
    expect(optionExpiryTsFromSymbol('BTC-29FEB26-70000-C')).toBeUndefined();
  });
});
