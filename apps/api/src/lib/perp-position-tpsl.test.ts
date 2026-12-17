import { describe, expect, test } from 'bun:test';
import { amendLimitBeyondTrigger } from './perp-position-tpsl';

/**
 * The native position leg amend's limit side check (#2041). The incident it
 * answers: a long's TP dragged from 39.33 down to 37.65 kept its 39.33 sell
 * limit — the leg triggers and then rests 4% above the market.
 */

const limitLeg = {
  execution: 'limit' as const,
  triggerPrice: '39.33',
  orderPrice: '39.33',
};
const marketLeg = { execution: 'market' as const, triggerPrice: '39.33' };
const untouched = { changed: false };

describe('amendLimitBeyondTrigger', () => {
  test('trigger only: the kept order price is judged against the new trigger', () => {
    expect(amendLimitBeyondTrigger('long', limitLeg, '37.65', untouched)).toBe(
      true,
    );
    // Moved up, the 39.33 sell limit is below the trigger: fills
    expect(amendLimitBeyondTrigger('long', limitLeg, '40', untouched)).toBe(
      false,
    );
    // A short buys to close, so the same two moves flip
    expect(amendLimitBeyondTrigger('short', limitLeg, '37.65', untouched)).toBe(
      false,
    );
    expect(amendLimitBeyondTrigger('short', limitLeg, '40', untouched)).toBe(
      true,
    );
  });

  test('order price only: the new price is judged against the kept trigger', () => {
    const to = (price: string) => ({ price, changed: true });
    expect(amendLimitBeyondTrigger('long', limitLeg, undefined, to('40'))).toBe(
      true,
    );
    expect(amendLimitBeyondTrigger('long', limitLeg, undefined, to('39'))).toBe(
      false,
    );
    expect(
      amendLimitBeyondTrigger('long', limitLeg, undefined, to('39.33')),
    ).toBe(false);
  });

  test('both moved: only the pair the leg will carry counts', () => {
    expect(
      amendLimitBeyondTrigger('long', limitLeg, '37.65', {
        price: '37.6',
        changed: true,
      }),
    ).toBe(false);
    expect(
      amendLimitBeyondTrigger('long', limitLeg, '37.65', {
        price: '37.7',
        changed: true,
      }),
    ).toBe(true);
  });

  test('execution switch: to market has no limit to judge; to limit judges the price sent', () => {
    expect(
      amendLimitBeyondTrigger('long', limitLeg, '37.65', {
        execution: 'market',
        changed: true,
      }),
    ).toBe(false);
    expect(
      amendLimitBeyondTrigger('long', marketLeg, undefined, {
        execution: 'limit',
        price: '40',
        changed: true,
      }),
    ).toBe(true);
    expect(
      amendLimitBeyondTrigger('long', marketLeg, undefined, {
        execution: 'limit',
        price: '39',
        changed: true,
      }),
    ).toBe(false);
    // A market leg whose trigger moves has nothing to compare
    expect(amendLimitBeyondTrigger('long', marketLeg, '37.65', untouched)).toBe(
      false,
    );
  });

  test('not judged: a leg the request does not touch, a missing leg, an unread position side', () => {
    const wrong = { ...limitLeg, triggerPrice: '37.65' };
    // Already on the wrong side but not named by this amend: it is not sent,
    // so refusing would block the other leg's edit for a field nobody typed
    expect(amendLimitBeyondTrigger('long', wrong, undefined, untouched)).toBe(
      false,
    );
    expect(amendLimitBeyondTrigger('long', undefined, '37.65', untouched)).toBe(
      false,
    );
    expect(
      amendLimitBeyondTrigger(undefined, limitLeg, '37.65', untouched),
    ).toBe(false);
  });

  test('sub-1e-8 ticks compare exactly', () => {
    const shib = {
      execution: 'limit' as const,
      triggerPrice: '0.000007126',
      orderPrice: '0.000007126',
    };
    expect(
      amendLimitBeyondTrigger('long', shib, '0.000007125', untouched),
    ).toBe(true);
    expect(
      amendLimitBeyondTrigger('long', shib, '0.000007127', untouched),
    ).toBe(false);
  });
});
