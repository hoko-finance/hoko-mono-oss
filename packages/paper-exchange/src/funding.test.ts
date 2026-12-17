import { describe, expect, test } from 'bun:test';
import {
  fundingAmount,
  fundingEligible,
  fundingIdempotencyKey,
  fundingTarget,
} from './funding';

describe('fundingAmount', () => {
  const base = { qty: 2, markPrice: 50_000 };

  test('positive rate: longs pay, shorts receive', () => {
    expect(fundingAmount({ ...base, side: 'long', rate: 0.0001 })).toBe(-10);
    expect(fundingAmount({ ...base, side: 'short', rate: 0.0001 })).toBe(10);
  });

  test('negative rate: shorts pay, longs receive', () => {
    expect(fundingAmount({ ...base, side: 'long', rate: -0.0003 })).toBe(30);
    expect(fundingAmount({ ...base, side: 'short', rate: -0.0003 })).toBe(-30);
  });

  test('zero / invalid inputs book nothing (and never -0)', () => {
    expect(
      Object.is(fundingAmount({ ...base, side: 'long', rate: 0 }), 0),
    ).toBe(true);
    expect(fundingAmount({ ...base, side: 'long', rate: Number.NaN })).toBe(0);
    expect(
      fundingAmount({ side: 'long', qty: 0, markPrice: 1, rate: 0.01 }),
    ).toBe(0);
  });
});

describe('idempotency', () => {
  test('key is position + fundingTs', () => {
    expect(fundingIdempotencyKey('pos-1', 1_700_000_000_000)).toBe(
      'funding:pos-1:1700000000000',
    );
  });

  test('same settlement → same key; different position or ts → different', () => {
    const a = fundingIdempotencyKey('pos-1', 1);
    expect(fundingIdempotencyKey('pos-1', 1)).toBe(a);
    expect(fundingIdempotencyKey('pos-2', 1)).not.toBe(a);
    expect(fundingIdempotencyKey('pos-1', 2)).not.toBe(a);
  });
});

describe('eligibility', () => {
  test('must be open at the settlement instant', () => {
    expect(fundingEligible({ openedAt: 100, fundingTs: 100 })).toBe(true);
    expect(fundingEligible({ openedAt: 101, fundingTs: 100 })).toBe(false);
    expect(
      fundingEligible({ openedAt: 0, closedAt: 100, fundingTs: 100 }),
    ).toBe(false);
    expect(
      fundingEligible({ openedAt: 0, closedAt: 101, fundingTs: 100 }),
    ).toBe(true);
    expect(
      fundingEligible({ openedAt: 0, closedAt: null, fundingTs: 100 }),
    ).toBe(true);
  });

  test('isolated funding also moves the position margin', () => {
    expect(fundingTarget('isolated')).toBe('isolatedMargin');
    expect(fundingTarget('cross')).toBe('wallet');
  });
});
