/**
 * Single source of tier decisions (#180). What's pinned here is the **core
 * semantics**; each of the four consumers' wiring is aligned across packages
 * by tests/option-tick-single-source.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { optionTickStepIndex } from './option-tick';

/**
 * The real two tiers of OKX BTC-USD coin-margined options: <0.005 uses
 * 0.0001, ≥0.005 uses 0.0005
 */
const BTC_USD = [{ abovePrice: '0.005', tickSize: '0.0005' }];

describe('optionTickStepIndex', () => {
  test('no tick band table / empty table: returns -1 (caller supplies the base tick)', () => {
    expect(optionTickStepIndex(undefined, 0.02, 0.0001)).toBe(-1);
    expect(optionTickStepIndex([], 0.02, 0.0001)).toBe(-1);
  });

  test('selects the band by price; on the threshold it takes the coarser band', () => {
    expect(optionTickStepIndex(BTC_USD, 0.0049, 0.0001)).toBe(-1);
    expect(optionTickStepIndex(BTC_USD, 0.005, 0.0001)).toBe(0);
    expect(optionTickStepIndex(BTC_USD, 0.02, 0.0001)).toBe(0);
  });

  test('with inclusive=false the threshold takes the finer band (for "step down one tick" only)', () => {
    expect(
      optionTickStepIndex(BTC_USD, 0.005, 0.0001, { inclusive: false }),
    ).toBe(-1);
    // The two bases agree above/below the threshold, diverging only at the
    // threshold itself
    expect(
      optionTickStepIndex(BTC_USD, 0.0051, 0.0001, { inclusive: false }),
    ).toBe(0);
    expect(
      optionTickStepIndex(BTC_USD, 0.0049, 0.0001, { inclusive: false }),
    ).toBe(-1);
  });

  test('coarser wins over finer: bands finer than the base tick do not count', () => {
    const finer = [{ abovePrice: '0.001', tickSize: '0.00001' }];
    expect(optionTickStepIndex(finer, 0.02, 0.0001)).toBe(-1);
  });

  test('with multiple bands, takes the coarsest hit, regardless of table order', () => {
    const asc = [
      { abovePrice: 0.01, tickSize: 0.0005 },
      { abovePrice: 0.1, tickSize: 0.005 },
    ];
    const shuffled = [asc[1] as (typeof asc)[0], asc[0] as (typeof asc)[0]];
    expect(optionTickStepIndex(asc, 0.2, 0.0001)).toBe(1);
    expect(optionTickStepIndex(shuffled, 0.2, 0.0001)).toBe(0);
    expect(optionTickStepIndex(asc, 0.05, 0.0001)).toBe(0);
    expect(optionTickStepIndex(shuffled, 0.05, 0.0001)).toBe(1);
  });

  test('price unreadable (partial number → NaN) or negative (market -1): no guessing, returns the base tick', () => {
    expect(optionTickStepIndex(BTC_USD, Number('1.2.'), 0.0001)).toBe(-1);
    expect(optionTickStepIndex(BTC_USD, Number.NaN, 0.0001)).toBe(-1);
    expect(optionTickStepIndex(BTC_USD, -1, 0.0001)).toBe(-1);
    expect(optionTickStepIndex(BTC_USD, Number.POSITIVE_INFINITY, 0.0001)).toBe(
      -1,
    );
  });

  /**
   * `Number('')` is **0**, not NaN — a few comments in the repo describe empty
   * strings as NaN; don't reason from them. 0 is a legal price, judged by the
   * first tier; here it also happens to fall in "below threshold → base tier".
   */
  test('empty string (→ 0) and 0 both take the first band, not "unreadable"', () => {
    expect(optionTickStepIndex(BTC_USD, Number(''), 0.0001)).toBe(-1);
    expect(
      optionTickStepIndex([{ abovePrice: '0', tickSize: '0.0005' }], 0, 0.0001),
    ).toBe(0);
  });

  test('non-numeric bands are skipped without polluting the result', () => {
    const dirty = [
      { abovePrice: 'x', tickSize: '1' },
      { abovePrice: '0.005', tickSize: 'y' },
      { abovePrice: '0.005', tickSize: '0.0005' },
    ];
    expect(optionTickStepIndex(dirty, 0.02, 0.0001)).toBe(2);
  });

  test('still selects a band when the base tick is invalid (0/negative)', () => {
    expect(optionTickStepIndex(BTC_USD, 0.02, 0)).toBe(0);
    expect(optionTickStepIndex(BTC_USD, 0.02, -1)).toBe(0);
  });
});
