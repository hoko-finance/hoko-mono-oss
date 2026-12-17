import { describe, expect, test } from 'bun:test';
import { isFundingTurnedNegative } from './funding-signal';

describe('isFundingTurnedNegative (today opportunities: funding rate turned negative, #220)', () => {
  test('previous period ≥ 0, next predicted < 0 → turned negative', () => {
    expect(
      isFundingTurnedNegative({ rate: '-0.00002', lastSettledRate: '0.0001' }),
    ).toBe(true);
    // A previous period of exactly 0 also counts as "non-negative → negative"
    expect(
      isFundingTurnedNegative({ rate: '-0.00002', lastSettledRate: '0' }),
    ).toBe(true);
  });

  test('just past zero, still -0.0000% at display precision, does not count as turned negative (observed BTC -0.0000002297)', () => {
    expect(
      isFundingTurnedNegative({
        rate: '-0.0000002296589345',
        lastSettledRate: '0.0000459235224734',
      }),
    ).toBe(false);
    // Exactly one display-precision step negative (-0.0001%) counts
    expect(
      isFundingTurnedNegative({ rate: '-0.000001', lastSettledRate: '0.0001' }),
    ).toBe(true);
  });

  test('staying negative is not "turning": several days of cards in a one-way market carry no information', () => {
    expect(
      isFundingTurnedNegative({ rate: '-0.0001', lastSettledRate: '-0.00005' }),
    ).toBe(false);
  });

  test('next period not negative → no card', () => {
    expect(
      isFundingTurnedNegative({ rate: '0', lastSettledRate: '0.0001' }),
    ).toBe(false);
    expect(
      isFundingTurnedNegative({ rate: '0.0001', lastSettledRate: '-0.0001' }),
    ).toBe(false);
  });

  test('missing previous period / non-numeric → undecidable, no card', () => {
    expect(isFundingTurnedNegative({ rate: '-0.0001' })).toBe(false);
    expect(
      isFundingTurnedNegative({ rate: 'NaN', lastSettledRate: '0.0001' }),
    ).toBe(false);
    expect(
      isFundingTurnedNegative({ rate: '-0.0001', lastSettledRate: '' }),
    ).toBe(false);
  });
});
