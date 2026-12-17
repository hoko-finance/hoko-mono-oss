/**
 * The stringification basis for grid prices: **truncate to the tick's
 * decimal places** (gridDecimalString in apps/api/src/lib/decimal.ts, plus
 * the three plan-order trigger-price exits).
 *
 * Why it's worth mechanizing: this string isn't an internal intermediate.
 * Once stringified, a plan order's trigger price is **frozen into the
 * ledger's intent snapshot** (the third key of ownership attribution), then
 * read back verbatim and spliced into user-visible copy — in the 2026-09-15
 * two-exchange smoke test, the cancel notification from reaping positionless
 * protection legs printed "已撤销触发价 46130.300000000003 的那条" (canceled
 * the one with trigger price 46130.300000000003). The tick is 0.1; that tail
 * is noise shaken out by 12-digit fixed point from the gap between double and
 * decimal, not information about the price.
 *
 * The other side matters just as much: **when the tick is unavailable,
 * truncate nothing**. `stepDecimals(undefined) = 0` would truncate a 0.18
 * stop-loss price to `'0'`, and 0 is exactly OKX / Bitget's dialect for
 * "delete this leg" — protection would silently disappear while the ack looks
 * perfectly normal.
 */
import { describe, expect, test } from 'bun:test';
import {
  decimalString,
  gridDecimalString,
  PRICE_DP,
} from '../apps/api/src/lib/decimal';

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

/**
 * Shapes referenced in comments don't count as "still written in code" (same
 * as perp-protection-fail-closed)
 */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('gridDecimalString', () => {
  test('stringifies with the decimal places of the tick, without binary float tails', () => {
    // At #394, decimalString(46130.3, 12) was still '46130.300000000003'; #399
    // cleaned up decimalString itself (15 significant digits), so both exits
    // now share the basis
    expect(decimalString(46130.3, PRICE_DP)).toBe('46130.3');
    expect(gridDecimalString(46130.3, 0.1)).toBe('46130.3');
    expect(gridDecimalString(61422.8, 0.1)).toBe('61422.8');
    expect(gridDecimalString(0.3 / 0.1 / 10, 0.1)).toBe('0.3');
  });

  test('integer tick → no decimal point', () => {
    expect(gridDecimalString(46130.4, 1)).toBe('46130');
    expect(gridDecimalString(46130.6, 1)).toBe('46131');
  });

  test('fine ticks of low-priced coins lose no digit (scientific-notation steps are accepted too)', () => {
    expect(gridDecimalString(0.0000123, 1e-7)).toBe('0.0000123');
    expect(gridDecimalString(0.00001234567, '0.0000001')).toBe('0.0000123');
  });

  test('no truncation when the tick is unavailable (on both exchanges 0 means "delete this leg")', () => {
    expect(gridDecimalString(0.18, 0)).toBe('0.18');
    expect(gridDecimalString(0.18, undefined)).toBe('0.18');
    expect(gridDecimalString(0.18, Number.NaN)).toBe('0.18');
    // The fallback digit count is the caller's choice (attached legs use 8,
    // default PRICE_DP)
    expect(gridDecimalString(0.123456789, 0, 8)).toBe('0.12345679');
  });

  test('truncation does not change the tier: the result is still the same tick grid point', () => {
    for (const [px, tick] of [
      [46130.3, 0.1],
      [61422.8, 0.1],
      [0.0000123, 1e-7],
    ] as const) {
      expect(Math.abs(Number(gridDecimalString(px, tick)) - px)).toBeLessThan(
        tick / 2,
      );
    }
  });
});

describe('all trigger price exits use the grid basis', () => {
  /**
   * If any of the three exits (after aligning on place, after aligning on
   * amend, attached-leg reprice) falls back to `decimalString(x,
   * PRICE_DP)`, the tail re-enters the ledger and notifications while every
   * assertion stays green: the value is right, it just has a few extra
   * decimals nobody can make sense of.
   */
  test('perp-plan alignment results are no longer stringified with PRICE_DP', async () => {
    const src = code(await read('apps/api/src/lib/perp-plan.ts'));
    expect(src).not.toMatch(/decimalString\(\s*aligned\s*,\s*PRICE_DP\s*\)/);
    expect(src).toMatch(/gridDecimalString\(aligned, meta\.tickSize\)/);
  });
});
