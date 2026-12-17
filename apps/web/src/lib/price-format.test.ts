import { describe, expect, test } from 'bun:test';
import { fmtPrice, fmtPriceExact } from './price-format';

/**
 * `fmtPriceExact`: one-line summaries print the trigger as stored — up to 8
 * decimals, trailing zeros dropped, truncated (never rounded up). The option
 * TP/SL card summary uses it (2026-11-13: a leg stored at 0.01235 read
 * "≥ 0.0123" when cut to the 4-decimal premium tick).
 */
describe('fmtPriceExact', () => {
  test('keeps digits finer than the tick', () => {
    expect(fmtPriceExact('0.01235')).toBe('0.01235');
    expect(fmtPrice('0.01235', '0.0001')).toBe('0.0123');
  });
  test('drops trailing zeros', () => {
    expect(fmtPriceExact('0.0200')).toBe('0.02');
    expect(fmtPriceExact('96000')).toBe('96,000');
    expect(fmtPriceExact('0.5')).toBe('0.5');
  });
  test('caps at 8 decimals, truncating', () => {
    expect(fmtPriceExact('0.123456789')).toBe('0.12345678');
    expect(fmtPriceExact('0.000000019')).toBe('0.00000001');
  });
  test('thousands separators; unparseable → dash', () => {
    expect(fmtPriceExact('82779.58')).toBe('82,779.58');
    expect(fmtPriceExact('')).toBe('—');
    expect(fmtPriceExact('abc')).toBe('—');
  });
});
