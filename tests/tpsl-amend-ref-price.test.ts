import { describe, expect, test } from 'bun:test';
import { refPriceOfSource } from '../apps/api/src/lib/tpsl-amend';

/**
 * The reference price the trigger-price amend gate uses to judge "which side
 * of the current price the trigger is on": **one source, one track**.
 *
 * ## Why this check exists (really bitten, 2026-09-20)
 *
 * This table used to be a chain of ternaries whose final else covered both
 * `premium` (option mark price) and `last` (perp last price). When `premium`
 * was corrected to "mark price first" (same source as engine's
 * `premiumPrice` / audit H9), `last` was **incidentally** switched to judging
 * by mark price too — and `last` is the **default** source for perp legs
 * (`perpTriggerPriceType ?? 'last'`), i.e. the most common path.
 *
 * This bug's shape is "change one branch, incidentally change another
 * source", and it has no symptom in the UI: the gate only misjudges in fast
 * markets (when mark and last diverge by a few ticks), showing up as a
 * mysterious "触发价方向不对" (wrong trigger price direction) rejection, or
 * letting through a leg that closes the moment it's placed. So the check can
 * only **pin each source**, one line each; don't write it as "if not X then
 * Y".
 *
 * ## No fallback is a hard constraint, not a default
 *
 * `index` and `premium_last` **never fall back**: index and last price can
 * differ by dozens of points, and option mark and trade prices by several
 * times on illiquid strikes, so passing off another track's price would
 * invert the judgment entirely. If unreadable, return undefined = skip the
 * check this time (same definition as perp-position-tpsl's currentRefPrice:
 * unreadable market data shouldn't also close the price-amend entry point),
 * **never** 0, and never another track.
 */

/**
 * Five distinct fields, so it's obvious at a glance which one stood in for
 * which
 */
const FULL = {
  last: '100',
  markPrice: '200',
  indexPrice: '300',
  lastTradePrice: '400',
} as const;

describe('refPriceOfSource: one track per source', () => {
  test('the five sources each read their own field, never substituting for each other', () => {
    expect(refPriceOfSource('last', FULL)).toBe(100);
    expect(refPriceOfSource('mark', FULL)).toBe(200);
    expect(refPriceOfSource('index', FULL)).toBe(300);
    expect(refPriceOfSource('premium_last', FULL)).toBe(400);
    // Option mark price and perp mark price both take markPrice (engine
    // judges both by mark price)
    expect(refPriceOfSource('premium', FULL)).toBe(200);
  });

  test('the last source reads the last price, **not** the mark price — it is the default source for perp legs', () => {
    // This is the direct face of the regression above: the last source once
    // got 200 here (the mark price)
    expect(refPriceOfSource('last', FULL)).not.toBe(200);
  });

  test('the premium source prefers the mark price (audit H9, same source as engine premiumPrice)', () => {
    expect(refPriceOfSource('premium', { last: '100', markPrice: '200' })).toBe(
      200,
    );
    // Falls back to the trade price only when mark price is missing (fallback
    // for missing frames, same as premiumPrice)
    expect(refPriceOfSource('premium', { last: '100' })).toBe(100);
  });

  test('index / premium_last never fall back: missing means undefined (no validation)', () => {
    const noIndex = { last: '100', markPrice: '200', lastTradePrice: '400' };
    expect(refPriceOfSource('index', noIndex)).toBeUndefined();
    const noTrade = { last: '100', markPrice: '200', indexPrice: '300' };
    expect(refPriceOfSource('premium_last', noTrade)).toBeUndefined();
  });

  test('0 / empty string / absent are all undefined; 0 is never taken as a price', () => {
    for (const bad of ['0', '', undefined]) {
      expect(
        refPriceOfSource('premium_last', { last: '1', lastTradePrice: bad }),
      ).toBeUndefined();
      expect(
        refPriceOfSource('index', { last: '1', indexPrice: bad }),
      ).toBeUndefined();
    }
    // mark / last with neither field: still no price after the whole fallback
    // chain
    expect(refPriceOfSource('mark', { last: '0' })).toBeUndefined();
    expect(refPriceOfSource('last', { last: '' })).toBeUndefined();
  });

  test('mark falls back to the last price when the mark price is missing (markPrice is optional on Ticker)', () => {
    expect(refPriceOfSource('mark', { last: '100' })).toBe(100);
  });

  /**
   * The fallback uses `??` (null/undefined only), **not** "switch tracks when
   * the value is invalid". This is existing semantics that this check just
   * spells out: `Ticker.last` is a required field, and upstream expresses "no
   * trade price" as an **empty string** (OKX does this for never-traded
   * contracts) or `'0'` (the base frame of mark-price backfill frames), neither
   * of which is nullish — so the `last` source honestly returns undefined on
   * such a ticker (no check) rather than quietly switching to the mark price.
   * The source that wants the real trade price is `premium_last`.
   */
  test('empty string / 0 does not trigger a track switch: the last source is still undefined, not falling to the mark price', () => {
    expect(
      refPriceOfSource('last', { last: '', markPrice: '200' }),
    ).toBeUndefined();
    expect(
      refPriceOfSource('last', { last: '0', markPrice: '200' }),
    ).toBeUndefined();
  });
});
