import { describe, expect, test } from 'bun:test';
import {
  decideOptionAskChase,
  decidePerpBookChase,
  OPTION_MAX_CHASE_PCT,
  PERP_MAX_CHASE_PCT,
} from './policies';

/**
 * Pins the chase criteria. These two pure functions decide **the direction of
 * real-money amends**: a buy following the wrong side turns a queued maker
 * order into a taker (or vice versa), and a miscomputed cap chases the user
 * into a one-sided market. Each case corresponds to a bad state that would
 * silently place a wrong order.
 */
describe('decidePerpBookChase (perp chasing: buys follow the best bid, sells follow the best ask)', () => {
  const buy = { side: 'buy' as const, currentPrice: 100, initialPrice: 100 };
  const sell = { side: 'sell' as const, currentPrice: 100, initialPrice: 100 };

  test('buy: best bid above the order price → chases to the best bid (not the best ask)', () => {
    expect(decidePerpBookChase(buy, { bid: '100.5', ask: '100.6' })).toEqual({
      kind: 'amend',
      target: 100.5,
    });
  });

  test('buy: best bid equals the order price (we are the top level) → no change', () => {
    expect(decidePerpBookChase(buy, { bid: '100', ask: '100.1' })).toEqual({
      kind: 'hold',
    });
  });

  test('buy: best bid below the order price (only possible once the order is no longer live) → no change, the order query closes it out', () => {
    expect(decidePerpBookChase(buy, { bid: '99', ask: '99.1' })).toEqual({
      kind: 'hold',
    });
  });

  test('sell: best ask below the order price → chases to the best ask (not the best bid)', () => {
    expect(decidePerpBookChase(sell, { bid: '99.3', ask: '99.5' })).toEqual({
      kind: 'amend',
      target: 99.5,
    });
  });

  test('sell: best ask at or above the order price → no change', () => {
    expect(decidePerpBookChase(sell, { bid: '99.9', ask: '100' })).toEqual({
      kind: 'hold',
    });
    expect(decidePerpBookChase(sell, { bid: '100.5', ask: '101' })).toEqual({
      kind: 'hold',
    });
  });

  test('the cap is measured from the chase start price and only limits the adverse direction: a buy chasing up stops at +cap', () => {
    const cap = 100 * (1 + PERP_MAX_CHASE_PCT / 100);
    const state = { ...buy, currentPrice: cap - 0.5 };
    expect(
      decidePerpBookChase(state, {
        bid: String(cap + 1),
        ask: String(cap + 2),
      }),
    ).toEqual({ kind: 'cap', target: cap + 1, cap });
    // Just within the cap: still chases

    expect(
      decidePerpBookChase(state, { bid: String(cap), ask: String(cap + 1) }),
    ).toEqual({ kind: 'amend', target: cap });
  });

  test('sell cap mirrored: chasing down stops at −cap', () => {
    const cap = 100 * (1 - PERP_MAX_CHASE_PCT / 100);
    expect(
      decidePerpBookChase(sell, { bid: String(cap - 2), ask: String(cap - 1) }),
    ).toEqual({ kind: 'cap', target: cap - 1, cap });
  });

  test('missing book level ("0" / empty string / non-numeric) → no change, no fallback to the other side', () => {
    expect(decidePerpBookChase(buy, { bid: '0', ask: '101' })).toEqual({
      kind: 'hold',
    });
    expect(decidePerpBookChase(buy, { bid: '', ask: '101' })).toEqual({
      kind: 'hold',
    });
    expect(decidePerpBookChase(sell, { bid: '99', ask: 'NaN' })).toEqual({
      kind: 'hold',
    });
  });
});

describe('decideOptionAskChase (option ask_chase criteria kept as is)', () => {
  const st = { side: 'buy' as const, currentPrice: 100, initialPrice: 100 };

  test('best ask moves up past the threshold → chase; a tiny one-tick jitter → no change', () => {
    expect(decideOptionAskChase(st, { bid: '99', ask: '101' })).toEqual({
      kind: 'amend',
      target: 101,
    });
    expect(decideOptionAskChase(st, { bid: '99', ask: '100.01' })).toEqual({
      kind: 'hold',
    });
  });

  test('best ask moves down → no change (an order priced above the best ask must have filled)', () => {
    expect(decideOptionAskChase(st, { bid: '98', ask: '99' })).toEqual({
      kind: 'hold',
    });
  });

  test('beyond the chase start price +10% → hits the cap', () => {
    const cap = 100 * (1 + OPTION_MAX_CHASE_PCT / 100);
    expect(decideOptionAskChase(st, { bid: '110', ask: '111' })).toEqual({
      kind: 'cap',
      target: 111,
      cap,
    });
  });
});
