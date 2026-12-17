import { describe, expect, test } from 'bun:test';
import { positionLotsAmbiguous } from './coverage';
import {
  contributesToPosition,
  isProtectable,
  LIVE_ORDER_STATUSES,
} from './order-eligibility';

/**
 * F1 regression: after a partial fill an IOC/FOK lands in `canceled`, and
 * both attach entry points missed it together.
 * Scenario from an OKX demo-trading probe (BTC-28AUG26-80000-C):
 *   market order       filled   0.01
 *   IOC order          canceled 0.99   ← 120 contracts sent, 99 filled
 *   exchange position snapshot  0.99   (of which 0.01 already sold by a TP
 *                                       leg)
 */
const IOC_PARTIAL = { status: 'canceled', filledBaseQty: '0.99' };
const MARKET_FILLED = { status: 'filled', filledBaseQty: '0.01' };

describe('F1: partially filled terminal orders must count', () => {
  test('IOC partially filled ends status=canceled but opened a position → counted in localKnown', () => {
    expect(contributesToPosition(IOC_PARTIAL)).toBe(true);
  });

  test('protection can still be attached after an IOC partial fill (the old code returned order_not_open_or_filled)', () => {
    expect(isProtectable(IOC_PARTIAL)).toBe(true);
  });

  /**
   * This is the **collateral damage** part of F1, and the most costly:
   * missing it in localKnown not only keeps this order from getting
   * protection, it also makes the gate block bulk attach for other orders on
   * the same contract.
   */
  test('missing the IOC misreports position_lots_ambiguous; counting it passes', () => {
    const totalBaseQty = 0.99;
    const orders = [MARKET_FILLED, IOC_PARTIAL];

    // Old basis: only pending/open/partiallyFilled/filled → the IOC is
    // dropped
    const buggyKnown = orders
      .filter((o) =>
        [...LIVE_ORDER_STATUSES, 'filled'].includes(o.status as never),
      )
      .reduce((n, o) => n + Number(o.filledBaseQty), 0);
    expect(buggyKnown).toBeCloseTo(0.01, 10);
    expect(
      positionLotsAmbiguous({ localKnownBaseQty: buggyKnown, totalBaseQty }),
    ).toBe(true);

    // New basis: only filled quantity matters
    const fixedKnown = orders
      .filter(contributesToPosition)
      .reduce((n, o) => n + Number(o.filledBaseQty), 0);
    expect(fixedKnown).toBeCloseTo(1.0, 10);
    // The 1.00 vs 0.99 gap is the 0.01 already sold by the TP leg — a
    // **real** inconsistency, so the gate is right to alert here; not part
    // of F1
    expect(
      positionLotsAmbiguous({
        localKnownBaseQty: fixedKnown,
        totalBaseQty: 1.0,
      }),
    ).toBe(false);
  });
});

describe('zero-fill terminal orders are still rejected (no overcorrection)', () => {
  test.each([
    ['canceled', '0'], // postOnly crossing the book, canceled
    ['rejected', '0'],
    ['expired', '0'],
  ])(
    '%s with zero fill → not protectable, not counted in the position',
    (status, filledBaseQty) => {
      const o = { status, filledBaseQty };
      expect(contributesToPosition(o)).toBe(false);
      expect(isProtectable(o)).toBe(false);
    },
  );

  test('FOK voided whole (0 fill) is not protectable', () => {
    expect(isProtectable({ status: 'canceled', filledBaseQty: '0' })).toBe(
      false,
    );
  });
});

describe('active orders unaffected', () => {
  test.each([...LIVE_ORDER_STATUSES])(
    '%s with zero fill can still attach (legs pending until fill)',
    (status) => {
      expect(isProtectable({ status, filledBaseQty: '0' })).toBe(true);
      expect(contributesToPosition({ status, filledBaseQty: '0' })).toBe(false);
    },
  );

  test('partially filled open order: both criteria true', () => {
    const o = { status: 'partiallyFilled', filledBaseQty: '0.5' };
    expect(isProtectable(o)).toBe(true);
    expect(contributesToPosition(o)).toBe(true);
  });
});
