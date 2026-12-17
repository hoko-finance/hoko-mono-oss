import { describe, expect, test } from 'bun:test';
import {
  type CoverageOrderInput,
  computeCoverage,
  foreignPositionRemainder,
  isOrderCovered,
  orderCoveredBaseQty,
  positionLotsAmbiguous,
} from './coverage';

const order = (o: Partial<CoverageOrderInput>): CoverageOrderInput => ({
  localOrderId: o.localOrderId ?? 'o1',
  filledBaseQty: o.filledBaseQty ?? 1,
  exchangeAttached: o.exchangeAttached ?? false,
  ...(o.attachedRatioPct ? { attachedRatioPct: o.attachedRatioPct } : {}),
  legs: o.legs ?? [],
});

describe('per-order coverage', () => {
  test('tp and sl take the max, not the sum (mutually exclusive exits; summing would give 200%)', () => {
    const o = order({
      filledBaseQty: 10,
      legs: [
        { kind: 'tp', ratioPct: 100, closedSoFar: 0 },
        { kind: 'sl', ratioPct: 100, closedSoFar: 0 },
      ],
    });
    expect(orderCoveredBaseQty(o)).toBe(10);
  });

  test('staged stages of the same kind add up', () => {
    const o = order({
      filledBaseQty: 10,
      legs: [
        { kind: 'tp', ratioPct: 40, closedSoFar: 0 },
        { kind: 'tp', ratioPct: 60, closedSoFar: 0 },
      ],
    });
    expect(orderCoveredBaseQty(o)).toBe(10);
  });

  test('closed size deducted; numerator clamped to the fill size of this order', () => {
    const o = order({
      filledBaseQty: 10,
      legs: [{ kind: 'tp', ratioPct: 100, closedSoFar: 4 }],
    });
    expect(orderCoveredBaseQty(o)).toBe(6);
  });

  test('exchange-side attached orders: ratio from the frozen original, closedSoFar always 0', () => {
    const o = order({
      filledBaseQty: 10,
      exchangeAttached: true,
      attachedRatioPct: { tp: 60 },
    });
    expect(orderCoveredBaseQty(o)).toBe(6);
    expect(isOrderCovered(o)).toBe(true); // must never be an attach candidate
  });
});

describe('three position states', () => {
  test('after a partial manual close there is no "numerator > denominator" (clamped to the position)', () => {
    const r = computeCoverage({
      orders: [
        order({
          filledBaseQty: 10,
          legs: [{ kind: 'tp', ratioPct: 100, closedSoFar: 0 }],
        }),
      ],
      totalBaseQty: 4,
    });
    expect(r.coveredBaseQty).toBe(4);
    expect(r.protection).toBe('full');
  });

  test('one order with legs, one without → partial + order_gaps, candidates only the one without', () => {
    const r = computeCoverage({
      orders: [
        order({
          localOrderId: 'a',
          filledBaseQty: 5,
          legs: [{ kind: 'tp', ratioPct: 100, closedSoFar: 0 }],
        }),
        order({ localOrderId: 'b', filledBaseQty: 5 }),
      ],
      totalBaseQty: 10,
    });
    expect(r.protection).toBe('partial');
    expect(r.partialReasons).toEqual(['order_gaps']);
    expect(r.gapOrderIds).toEqual(['b']);
  });

  test('every order has legs but ratioPct=50 → within_order_partial (nothing to attach to)', () => {
    const r = computeCoverage({
      orders: [
        order({
          filledBaseQty: 10,
          legs: [{ kind: 'tp', ratioPct: 50, closedSoFar: 0 }],
        }),
      ],
      totalBaseQty: 10,
    });
    expect(r.protection).toBe('partial');
    expect(r.partialReasons).toEqual(['within_order_partial']);
    expect(r.gapOrderIds).toEqual([]);
  });

  test('attached orders stay out of gap candidates and can reach full', () => {
    const r = computeCoverage({
      orders: [
        order({
          localOrderId: 'a',
          filledBaseQty: 10,
          exchangeAttached: true,
          attachedRatioPct: { tp: 100 },
        }),
      ],
      totalBaseQty: 10,
    });
    expect(r.gapOrderIds).toEqual([]);
    expect(r.protection).toBe('full');
  });

  /**
   * Contract counts are floored by **lot step (in base)**, the same ruler as
   * the executor's alignCloseQty. Batch five once guessed the exchange from
   * "is the full position's contract count an integer", and a Deribit
   * position of 1 BTC (contracts=1) × 50% was still floored to 0
   * (2026-09-26 release re-review) — this group locks in exactly that shape.
   */
  const tpHalf = (filledBaseQty: number) =>
    order({
      filledBaseQty,
      legs: [{ kind: 'tp', ratioPct: 50, closedSoFar: 0 }],
    });

  test('Deribit whole contracts (1 BTC, step 0.1) × 50%: 0.5 contracts, must not floor to 0', () => {
    const r = computeCoverage({
      orders: [tpHalf(1)],
      totalBaseQty: 1,
      contracts: 1,
      lotBaseQty: 0.1,
    });
    expect(r.coveredContracts).toBe(0.5);
    expect(r.tp.contracts).toBe(0.5);
  });

  test('Deribit fractional contracts (0.5 BTC, step 0.1) × 50%: 0.25 lands on 0.2 (the executor can only close 0.2)', () => {
    const r = computeCoverage({
      orders: [tpHalf(0.5)],
      totalBaseQty: 0.5,
      contracts: 0.5,
      lotBaseQty: 0.1,
    });
    expect(r.tp.contracts).toBe(0.2);
  });

  test('OKX 3 contracts (ctMult 0.01, step 0.01 base = 1 contract) × 50%: 1 contract, not 1.5', () => {
    const r = computeCoverage({
      orders: [tpHalf(0.03)],
      totalBaseQty: 0.03,
      contracts: 3,
      lotBaseQty: 0.01,
    });
    expect(r.tp.contracts).toBe(1);
    // Fully protected position: float 0.03/0.01 = 2.9999… steps must still
    // count as all 3 contracts
    const full = computeCoverage({
      orders: [
        order({
          filledBaseQty: 0.03,
          legs: [{ kind: 'sl', ratioPct: 100, closedSoFar: 0 }],
        }),
      ],
      totalBaseQty: 0.03,
      contracts: 3,
      lotBaseQty: 0.01,
    });
    expect(full.sl.contracts).toBe(3);
  });

  test('unknown step (metadata unavailable): no rounding, linear value, real protection is not shown as 0', () => {
    const r = computeCoverage({
      orders: [tpHalf(1)],
      totalBaseQty: 1,
      contracts: 1,
    });
    expect(r.tp.contracts).toBe(0.5);
  });

  test('contract conversion uses the same position ratio; whole group omitted when contracts is missing', () => {
    const withContracts = computeCoverage({
      orders: [
        order({
          filledBaseQty: 10,
          legs: [{ kind: 'tp', ratioPct: 50, closedSoFar: 0 }],
        }),
      ],
      totalBaseQty: 10,
      contracts: 100,
    });
    expect(withContracts.coveredContracts).toBe(50);
    const without = computeCoverage({
      orders: [order({ filledBaseQty: 10 })],
      totalBaseQty: 10,
    });
    expect(without.coveredContracts).toBeUndefined();
    expect(without.totalContracts).toBeUndefined();
  });

  test('position opened elsewhere: local open orders cannot explain the position size → foreignPosition', () => {
    const r = computeCoverage({
      orders: [order({ filledBaseQty: 5 })],
      totalBaseQty: 10,
    });
    expect(r.foreignPosition).toBe(true);
  });
});

describe('consistency gate for bulk attach', () => {
  test('open 5 + open 5 − manual close 6: position 4 does not match local 10 → blocked', () => {
    expect(
      positionLotsAmbiguous({ localKnownBaseQty: 10, totalBaseQty: 4 }),
    ).toBe(true);
  });

  test('all have legs but ratioPct=50 must **not** be misreported (the check is unrelated to coverage)', () => {
    expect(
      positionLotsAmbiguous({ localKnownBaseQty: 10, totalBaseQty: 10 }),
    ).toBe(false);
  });
});

describe('missing ratio on exchange-side attached orders', () => {
  test('stored snapshots with no rules recorded count as 100% (counting 0 would show unprotected and push users to attach)', () => {
    const r = computeCoverage({
      orders: [order({ filledBaseQty: 10, exchangeAttached: true })],
      totalBaseQty: 10,
    });
    expect(r.protection).toBe('full');
  });

  test('when the other leg has an explicit ratio, the missing one counts as 0 (really not configured, not "unknown")', () => {
    const r = computeCoverage({
      orders: [
        order({
          filledBaseQty: 10,
          exchangeAttached: true,
          attachedRatioPct: { tp: 50 },
        }),
      ],
      totalBaseQty: 10,
    });
    // TP 50% only: sl side is 0, max gives coverage 5
    expect(r.coveredBaseQty).toBe(5);
  });
});

describe('foreignPosition switches its source to the lot ledger', () => {
  const covered = () =>
    order({
      filledBaseQty: 10,
      legs: [{ kind: 'tp', ratioPct: 100, closedSoFar: 0 }],
    });

  test('ledger open + no genesis remainder → no longer flags foreignPosition', () => {
    // Order basis false-alarms: local orders filled 10, position has only 4
    // left (6 closed manually) — that isn't "a position opened elsewhere",
    // but the old check can't tell
    const r = computeCoverage({
      orders: [covered()],
      totalBaseQty: 4,
      ledger: { knownBaseQty: 4, genesisBaseQty: 0 },
    });
    expect(r.foreignPosition).toBe(false);
  });

  test('same input without ledger (ledger not open) still misreports under the old criterion — the fallback is intentional', () => {
    const r = computeCoverage({ orders: [covered()], totalBaseQty: 4 });
    expect(r.foreignPosition).toBe(true);
  });

  test('genesis remainder > tolerance → flags foreignPosition as such', () => {
    const r = computeCoverage({
      orders: [covered()],
      totalBaseQty: 10,
      ledger: { knownBaseQty: 6, genesisBaseQty: 4 },
    });
    expect(r.foreignPosition).toBe(true);
  });

  test('genesis remainder within tolerance (float tail) does not trigger', () => {
    const r = computeCoverage({
      orders: [covered()],
      totalBaseQty: 10,
      ledger: { knownBaseQty: 10, genesisBaseQty: 1e-12 },
    });
    expect(r.foreignPosition).toBe(false);
  });

  test('switching source does not affect coverage itself (numerator and denominator stay on the order/snapshot basis)', () => {
    const r = computeCoverage({
      orders: [covered()],
      totalBaseQty: 10,
      ledger: { knownBaseQty: 10, genesisBaseQty: 0 },
    });
    expect(r.protection).toBe('full');
    expect(r.coveredBaseQty).toBe(10);
  });
});

describe('foreignPositionRemainder: a rejection must state how much is missing', () => {
  test('returns the genesis remainder as-is when present (not a boolean)', () => {
    expect(
      foreignPositionRemainder({ genesisBaseQty: 2.5, totalBaseQty: 10 }),
    ).toBe(2.5);
  });

  test('within tolerance counts as 0 (allowed)', () => {
    expect(
      foreignPositionRemainder({ genesisBaseQty: 1e-12, totalBaseQty: 10 }),
    ).toBe(0);
  });

  test('large positions scale tolerance by one part in ten million (same basis as positionLotsAmbiguous)', () => {
    expect(
      foreignPositionRemainder({
        genesisBaseQty: 0.5,
        totalBaseQty: 1_000_000,
      }),
    ).toBe(0);
    expect(
      foreignPositionRemainder({ genesisBaseQty: 5, totalBaseQty: 1_000_000 }),
    ).toBe(5);
  });
});

/**
 * Position-level legs (#1492): no opening order, base = the position size
 * frozen into spec.baseQty. No such option rows exist yet; these pin the
 * arithmetic before any writer produces them.
 */
describe('position-level legs', () => {
  const posLeg = (
    kind: 'tp' | 'sl',
    baseQty: number,
    ratioPct = 100,
    closedSoFar = 0,
  ) => ({ kind, baseQty, ratioPct, closedSoFar });

  test('alone: covered against the frozen base, no order needed', () => {
    const r = computeCoverage({
      orders: [],
      totalBaseQty: 10,
      positionLegs: [
        posLeg('tp', 10, 40),
        posLeg('tp', 10, 60),
        posLeg('sl', 10),
      ],
    });
    expect(r.protection).toBe('full');
    expect(r.coveredBaseQty).toBe(10);
    expect(r.tp.baseQty).toBe(10);
    expect(r.sl.baseQty).toBe(10);
    // Not an order: never an attach candidate
    expect(r.gapOrderIds).toEqual([]);
  });

  test('alone, partly closed: the closed size comes off, like order legs', () => {
    const r = computeCoverage({
      orders: [],
      totalBaseQty: 10,
      positionLegs: [posLeg('sl', 10, 100, 4)],
    });
    expect(r.coveredBaseQty).toBe(6);
    expect(r.protection).toBe('partial');
  });

  test('tp and sl take the max, not the sum', () => {
    const r = computeCoverage({
      orders: [],
      totalBaseQty: 10,
      positionLegs: [posLeg('tp', 10, 50), posLeg('sl', 10, 50)],
    });
    expect(r.coveredBaseQty).toBe(5);
  });

  test('mixed with order legs on different quantities: they add up', () => {
    const r = computeCoverage({
      orders: [
        order({
          localOrderId: 'a',
          filledBaseQty: 4,
          legs: [{ kind: 'sl', ratioPct: 100, closedSoFar: 0 }],
        }),
      ],
      totalBaseQty: 10,
      positionLegs: [posLeg('sl', 10, 60)],
    });
    expect(r.coveredBaseQty).toBe(10);
    expect(r.protection).toBe('full');
  });

  test('mixed, both on the whole position: capped at 100%, never 200%', () => {
    const r = computeCoverage({
      orders: [
        order({
          filledBaseQty: 10,
          legs: [{ kind: 'sl', ratioPct: 100, closedSoFar: 0 }],
        }),
      ],
      totalBaseQty: 10,
      contracts: 100,
      positionLegs: [posLeg('sl', 10)],
    });
    expect(r.coveredBaseQty).toBe(10);
    expect(r.sl.baseQty).toBe(10);
    expect(r.coveredContracts).toBe(100);
    expect(r.protection).toBe('full');
  });

  test('an order without legs stays a gap candidate next to position legs', () => {
    const r = computeCoverage({
      orders: [order({ localOrderId: 'naked', filledBaseQty: 10 })],
      totalBaseQty: 10,
      positionLegs: [posLeg('tp', 10, 50)],
    });
    expect(r.coveredBaseQty).toBe(5);
    expect(r.gapOrderIds).toEqual(['naked']);
  });

  test('absent or empty: identical to the order-only result', () => {
    const args = {
      orders: [
        order({
          filledBaseQty: 10,
          legs: [{ kind: 'tp' as const, ratioPct: 50, closedSoFar: 0 }],
        }),
      ],
      totalBaseQty: 10,
    };
    expect(computeCoverage({ ...args, positionLegs: [] })).toEqual(
      computeCoverage(args),
    );
  });
});
