/**
 * Display definition: decimals are always truncated, never rounded
 * (apps/web/src/lib/truncate.ts and the three fmt* modules).
 *
 * Why it's worth mechanizing:
 *  - Rounding writes "not there yet" as "already there" — an available
 *    balance of 0.0149 shown as 0.02, a closable size of 1.2349 as 1.235, and
 *    a user ordering by the displayed value gets rejected by the exchange. The
 *    whole frontend's rounding direction must match the order path
 *    (floorToStep);
 *  - The pitfall most likely to recur in implementation is floating point:
 *    Math.trunc(1.15 * 100) === 114, so multiplying by 10^dp and truncating
 *    displays 1.15 as 1.14 — harder to spot than rounding up;
 *  - Truncation turns small negatives into 0 (-0.004 → 0), so signed
 *    formatting must take the sign from the **original value**, or a 0.004%
 *    drop shows as +0.00%.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-perp-qty-unit).
 */
import { describe, expect, test } from 'bun:test';
import {
  fmtCompactUsd,
  fmtPct,
  fmtSignedUsd,
  fmtSize,
  fmtUsd,
} from '../apps/web/src/lib/perp-format';
import { fmtPrice } from '../apps/web/src/lib/price-format';
import { truncFixed, truncTo } from '../apps/web/src/lib/truncate';

describe('truncTo', () => {
  test('extra digits are dropped, never rounded up', () => {
    expect(truncTo(0.0154, 2)).toBe(0.01);
    expect(truncTo(2.675, 2)).toBe(2.67);
    expect(truncTo(9999.6, 0)).toBe(9999);
    expect(truncTo(0.99999, 4)).toBe(0.9999);
  });

  test('negatives truncate toward zero (absolute value only shrinks)', () => {
    expect(truncTo(-0.0154, 2)).toBe(-0.01);
    expect(truncTo(-9999.6, 0)).toBe(-9999);
  });

  test('the long tail of float representation does not count as "extra digits"', () => {
    // Math.trunc(1.15 * 100) / 100 === 1.14: that's why this function exists
    expect(truncTo(1.15, 2)).toBe(1.15);
    expect(truncTo(0.1 + 0.2, 2)).toBe(0.3);
    expect(truncTo(0.29, 2)).toBe(0.29);
  });

  test('no -0 left when truncating to 0 (Intl would print it as "-0")', () => {
    expect(Object.is(truncTo(-0.004, 2), 0)).toBe(true);
  });

  test('NaN and magnitudes beyond the range of toFixed are returned as is', () => {
    expect(truncTo(Number.NaN, 2)).toBeNaN();
    expect(truncTo(1e22, 2)).toBe(1e22);
  });

  test('truncFixed pads trailing zeros', () => {
    expect(truncFixed(1.15, 2)).toBe('1.15');
    expect(truncFixed(3, 2)).toBe('3.00');
    expect(truncFixed(0.0154, 2)).toBe('0.01');
  });
});

describe('display functions follow the same basis', () => {
  test('prices truncated by tickSize', () => {
    expect(fmtPrice(79655.06, '0.1')).toBe('79,655.0');
    expect(fmtPrice(3512.999, '0.01')).toBe('3,512.99');
  });

  test('neither sizes nor amounts round up', () => {
    expect(fmtSize(0.29999)).toBe('0.2999');
    expect(fmtUsd(19357.639)).toBe('$19,357.63');
    expect(fmtSignedUsd(-4.109)).toBe('-$4.10');
  });

  test('compact amount tiers go by magnitude itself, no half-tier threshold needed', () => {
    // 999.6M truncates to "$999M" and never rounds up to "$1000M" — so the
    // threshold went from 0.9995e9 back to 1e9 (lowering it by half a step
    // was only there to dodge that round-up)
    expect(fmtCompactUsd(999_600_000)).toBe('$999M');
    expect(fmtCompactUsd(8_299_000_000)).toBe('$8.2B');
    expect(fmtCompactUsd(13_690_000)).toBe('$13.6M');
    expect(fmtCompactUsd(999.999)).toBe('$999.99');
  });

  test('percentage sign follows the raw value: a drop truncated to 0 is still a drop', () => {
    expect(fmtPct(-0.004)).toBe('-0.00%');
    expect(fmtPct(0.259)).toBe('+0.25%');
    expect(fmtPct(-1.209)).toBe('-1.20%');
  });
});
