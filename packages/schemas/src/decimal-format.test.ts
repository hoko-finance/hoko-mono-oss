import { describe, expect, test } from 'bun:test';
import {
  amountString,
  decimalString,
  formatDecimal,
  formatGridDecimal,
  gridDecimalString,
  PRICE_DP,
  QTY_DP,
  subtractDecimalStrings,
} from './decimal-format';

/**
 * The single implementation of number → decimal string (#399). The three
 * former copies in api / engine / schemas all stringified at 12-place fixed
 * point, printing the double-vs-decimal difference verbatim into ledgers,
 * specs, acks and notifications.
 */
describe('formatDecimal / decimalString: no binary tail printed', () => {
  test('clean prices read back from exchanges no longer carry a tail when stringified at 12 digits', () => {
    // Before the fix the three implementations gave 84471.130000000005 /
    // 46130.300000000003 / …
    expect(decimalString(84471.13, PRICE_DP)).toBe('84471.13');
    expect(decimalString(46130.3, PRICE_DP)).toBe('46130.3');
    expect(decimalString(99999.9, PRICE_DP)).toBe('99999.9');
    expect(formatDecimal(65432.1)).toBe('65432.1');
  });

  test('ULP error left by grid and ratio arithmetic is absorbed', () => {
    expect(formatDecimal(Math.ceil(81987.66 / 0.1) * 0.1)).toBe('81987.7');
    expect(formatDecimal(0.1 + 0.2)).toBe('0.3');
    expect(formatDecimal(8.03 * 1000)).toBe('8030');
    // engine's breakeven ratchet price and trailing trigger price (sweep
    // measured values)
    expect(formatDecimal(84471.13 * 1.0012)).toBe('84572.495356');
    expect(formatDecimal(97490 * (1 - 0.01))).toBe('96515.1');
  });

  test('no scientific notation; low-priced coins with a fine tick lose no digit', () => {
    expect(formatDecimal(3e-9)).toBe('0.000000003');
    expect(formatDecimal(1e-7)).toBe('0.0000001');
    expect(formatDecimal(-5e-7)).toBe('-0.0000005');
    expect(formatDecimal(1.23456789e-9)).toBe('0.000000001235');
    expect(formatDecimal(1e20)).toBe('100000000000000000000');
  });

  test('zero, negative zero, non-finite numbers (formatDecimal does not throw)', () => {
    expect(formatDecimal(0)).toBe('0');
    expect(formatDecimal(-0)).toBe('0');
    expect(formatDecimal(Number.NaN)).toBe('NaN');
  });

  test('decimalString guards unchanged (audit L1 / L2)', () => {
    expect(() => decimalString(Number.NaN)).toThrow(RangeError);
    expect(() => decimalString(1e21)).toThrow(RangeError);
    expect(() => decimalString(1e-10, 8)).toThrow(RangeError);
  });

  test('amountString: sub-cent display amounts round to 0 on both signs instead of throwing', () => {
    // 2026-12-06: +0.00315086 USD cumulative PnL 500'd /positions/history
    expect(() => decimalString(0.00315086, 2)).toThrow(RangeError);
    expect(amountString(0.00315086, 2)).toBe('0');
    expect(amountString(-0.00315086, 2)).toBe('0');
    expect(amountString(0.005, 2)).toBe('0.01');
    expect(amountString(1234.567, 2)).toBe('1234.57');
    expect(amountString(-12.3, 2)).toBe('-12.3');
    expect(() => amountString(Number.NaN)).toThrow(RangeError);
    expect(() => amountString(1e21)).toThrow(RangeError);
  });

  test('a batch of five-digit prices with two decimals: the 12-digit string equals the original (about 85% had a tail before the fix)', () => {
    for (let i = 0; i < 2000; i++) {
      const s = (10000 + i * 43.21).toFixed(2).replace(/\.?0+$/, '');
      expect(decimalString(Number(s), PRICE_DP)).toBe(s);
    }
  });
});

describe('grid formatting', () => {
  test('uses the tick decimals; no truncation when the tick is unavailable (both exchanges read 0 as deleting the leg)', () => {
    expect(gridDecimalString(46130.3, 0.1)).toBe('46130.3');
    expect(gridDecimalString(0.18, 0)).toBe('0.18');
    expect(formatGridDecimal(84556.1, 0.1)).toBe('84556.1');
    expect(formatGridDecimal(0.0000123, 1e-7)).toBe('0.0000123');
    expect(formatGridDecimal(0.18, undefined)).toBe('0.18');
  });
});

describe('size subtraction', () => {
  test('exact subtraction when both sides are decimal strings (float subtraction on large numbers goes wrong at the 15th significant digit)', () => {
    // Floating point: 12974.3 − 12974.1 = 0.19999999999890860
    expect(subtractDecimalStrings('12974.3', '12974.1')).toBe('0.2');
    expect(subtractDecimalStrings('0.0003', '0.0001')).toBe('0.0002');
    expect(subtractDecimalStrings('10', '10')).toBe('0');
    expect(subtractDecimalStrings('1', '1.25')).toBe('-0.25');
    expect(subtractDecimalStrings('100', '0.001')).toBe('99.999');
  });

  test('falls back to float + size-class decimals when not a valid decimal string', () => {
    expect(subtractDecimalStrings('1e2', '0.1')).toBe('99.9');
    expect(formatDecimal(12974.3 - 12974.1, QTY_DP)).toBe('0.2');
  });
});
