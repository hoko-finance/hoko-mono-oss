/**
 * Display definition of position ROE (pnlRatio in
 * apps/web/src/lib/perp-format.ts).
 *
 * Why these few lines are worth mechanizing: this percentage is the number
 * users reconcile against the exchange's app, and when wrong it raises no
 * error, just quietly shows a different meaning —
 *  - Notional value as the denominator: off by exactly the leverage factor
 *    (+12% on a 10x position shown as +1.2%); that's how it displayed on
 *    2026-09-01, and users comparing concluded the platform had it wrong;
 *  - Leaving the column empty when upstream omits it: OKX has the
 *    percentage, Bitget doesn't, so two rows of the same table used different
 *    definitions (as in the 2026-09-04 production screenshot);
 *  - The USD-converted unrealizedPnlUsd as the numerator: on coin-margined
 *    positions numerator and denominator are in different currencies.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-perp-qty-unit).
 */
import { describe, expect, test } from 'bun:test';
import { pnlRatio } from '../apps/web/src/lib/perp-format';

describe('pnlRatio', () => {
  test('uses the upstream value as is when given (OKX uplRatio / Bitget profitRate)', () => {
    // The upstream value shares its source with "PnL ÷ margin", so a slightly
    // different number is deliberately given here: with an upstream value,
    // never compute it ourselves
    expect(
      pnlRatio({
        unrealizedPnlRatio: '0.0215615060053192',
        unrealizedPnl: '222.0723',
        marginUsed: '10299.48000595',
      }),
    ).toBe(0.0215615060053192);
  });

  test('upstream 0 means "just opened, PnL is 0", not missing', () => {
    expect(pnlRatio({ unrealizedPnlRatio: '0', unrealizedPnl: '0' })).toBe(0);
  });

  test('when upstream is missing, computes PnL ÷ margin itself (ROE, leverage included)', () => {
    // The Bitget position from the screenshot: +$0.03 / margin $3.90 = +0.77%
    const r = pnlRatio({ unrealizedPnl: '0.03', marginUsed: '3.9' });
    expect(r).toBeCloseTo(0.0076923, 7);
    // The denominator must never be notional value: on a 2x position that
    // number is only half (recurrence check)
    expect(r).not.toBeCloseTo(0.03 / 7.8, 7);
  });

  test('losses are negative', () => {
    expect(pnlRatio({ unrealizedPnl: '-0.5', marginUsed: '10' })).toBe(-0.05);
  });

  test('margin missing / 0 / NaN → left empty, not shown', () => {
    expect(pnlRatio({ unrealizedPnl: '1' })).toBeUndefined();
    expect(pnlRatio({ unrealizedPnl: '1', marginUsed: '0' })).toBeUndefined();
    expect(pnlRatio({ unrealizedPnl: '1', marginUsed: '' })).toBeUndefined();
    expect(pnlRatio({ marginUsed: '10' })).toBeUndefined();
  });

  test('when the upstream value is an empty string/NaN, falls back to computing it instead of treating it as 0', () => {
    expect(
      pnlRatio({
        unrealizedPnlRatio: '',
        unrealizedPnl: '1',
        marginUsed: '10',
      }),
    ).toBe(0.1);
  });
});
