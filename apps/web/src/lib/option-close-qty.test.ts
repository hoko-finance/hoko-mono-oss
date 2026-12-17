import { describe, expect, test } from 'bun:test';
import {
  type CloseQtyBasis,
  closeQtyInputRe,
  closeQtyUnits,
  effectiveLots,
  lotsAreWholeContracts,
  pctOfLots,
  pctText,
  rebaseTypedQty,
  snapCloseQty,
} from './option-close-qty';

/** OKX-style: 1 contract = 0.01 BTC, lot = 1 contract, min = 1 contract */
const okx = (orders: number[]): CloseQtyBasis => ({
  orders,
  step: 0.01,
  minBase: 0.01,
  contractMult: 0.01,
});

/** Deribit-style: 1-coin contract, 0.1 lot, 0.1 minimum */
const deribit = (orders: number[]): CloseQtyBasis => ({
  orders,
  step: 0.1,
  minBase: 0.1,
  contractMult: 1,
});

/**
 * Mirror of the engine's per-order sizing on a fresh leg (executor
 * `closeTarget` → `alignCloseQty`): fill × ratio, floored to the lot, never
 * below the minimum. Written out here so a ratio the form stores can be
 * checked against what would really be placed.
 */
function engineLots(b: CloseQtyBasis, pct: string): number {
  let sum = 0;
  for (const q of b.orders) {
    const target = (q * Number(pct)) / 100;
    const floored = Math.floor(target / b.step + 1e-9) * b.step;
    const placed =
      floored + 1e-12 < b.minBase ? Math.min(b.minBase, q) : floored;
    sum += Math.round(placed / b.step);
  }
  return sum;
}

describe('units on offer', () => {
  test('contracts are offered only when a lot is whole contracts', () => {
    expect(closeQtyUnits(okx([0.05]))).toEqual(['contracts', 'base', 'pct']);
    // Deribit: a lot is 0.1 of a contract — no "张"
    expect(closeQtyUnits(deribit([1]))).toEqual(['base', 'pct']);
  });
});

describe('snapping typed values (2026-11-09 user request)', () => {
  test('1 contract held: 50% becomes 100%, with a reason', () => {
    expect(snapCloseQty(okx([0.01]), 'pct', '50')).toEqual({
      lots: 1,
      pct: '100',
      adjust: 'rounded',
    });
  });

  test('5 contracts held: typing 10 contracts caps at 5', () => {
    expect(snapCloseQty(okx([0.05]), 'contracts', '10')).toEqual({
      lots: 5,
      pct: '100',
      adjust: 'capped',
    });
  });

  test('0.05 BTC held: typing 10 BTC caps at the holding', () => {
    expect(snapCloseQty(okx([0.05]), 'base', '10')?.adjust).toBe('capped');
  });

  test('coin amounts round to the lot', () => {
    expect(snapCloseQty(deribit([1]), 'base', '0.24')).toEqual({
      lots: 2,
      pct: '20',
      adjust: 'rounded',
    });
  });

  test('zero is raised to the minimum order', () => {
    expect(snapCloseQty(okx([0.05]), 'contracts', '0')).toEqual({
      lots: 1,
      pct: '20',
      adjust: 'raised',
    });
  });

  test('on-grid values pass through untouched', () => {
    expect(snapCloseQty(okx([0.05]), 'contracts', '2')).toEqual({
      lots: 2,
      pct: '40',
    });
  });

  test('empty / garbage clears rather than snapping', () => {
    expect(snapCloseQty(okx([0.05]), 'contracts', '')).toBeUndefined();
    expect(snapCloseQty(okx([0.05]), 'base', '.')).toBeUndefined();
  });
});

describe('stored ratio closes exactly what was asked', () => {
  /**
   * The trap: 2 of 3 is 66.666…%; a nearest-rounded 66.666666 × 3 / 100 is
   * 1.99999998, which the engine floors to 1. The stored ratio rounds up.
   */
  test('every count of every size up to 40 contracts round-trips', () => {
    for (let n = 1; n <= 40; n++) {
      const b = okx([n * 0.01]);
      for (let k = 1; k <= n; k++) {
        const pct = pctOfLots(b, k);
        expect(Number(pct)).toBeLessThanOrEqual(100);
        expect(engineLots(b, pct)).toBe(k);
        expect(effectiveLots(b, Number(pct))).toBe(k);
      }
    }
  });
});

describe('several orders (position-wide attach)', () => {
  test('per-order rounding can close more than the ratio of the total', () => {
    const b = okx([0.01, 0.01]);
    // 1 of 2 contracts = 50%, but each order's 0.5 is raised to 1
    const pct = snapCloseQty(b, 'contracts', '1')?.pct ?? '';
    expect(pct).toBe('50');
    expect(effectiveLots(b, Number(pct))).toBe(2);
    expect(engineLots(b, pct)).toBe(2);
  });

  test('effectiveLots matches the engine across mixed fills', () => {
    const b = okx([0.03, 0.02, 0.07]);
    for (const pct of ['10', '25', '33.333334', '50', '66.666667', '100']) {
      expect(effectiveLots(b, Number(pct))).toBe(engineLots(b, pct));
    }
  });
});

describe('display', () => {
  test('contracts show what the engine will close, % shows the ratio', () => {
    const b = okx([0.01]);
    // A prefilled off-grid 50% on 1 contract reads as the 1 contract it is
    expect(pctText(b, 'contracts', '50')).toBe('1');
    expect(pctText(b, 'base', '50')).toBe('0.01');
    expect(pctText(b, 'pct', '50')).toBe('50');
    expect(pctText(okx([0.03]), 'pct', '33.333334')).toBe('33.33');
    expect(pctText(b, 'contracts', '')).toBe('');
  });

  test('input patterns: whole contracts, coin to the lot decimals', () => {
    const b = okx([0.05]);
    expect(closeQtyInputRe(b, 'contracts').test('2')).toBe(true);
    expect(closeQtyInputRe(b, 'contracts').test('2.5')).toBe(false);
    expect(closeQtyInputRe(b, 'base').test('0.02')).toBe(true);
    expect(closeQtyInputRe(b, 'base').test('0.021')).toBe(false);
    expect(closeQtyInputRe(b, 'pct').test('33.33')).toBe(true);
  });
});

describe('lotsAreWholeContracts (shared by the close-size cells and the dialog header)', () => {
  test('OKX: lot 0.01 BTC = 1 contract of 0.01 BTC', () => {
    expect(lotsAreWholeContracts(0.01, 0.01)).toBe(true);
  });
  test('Deribit: lot 0.1 of a 1-coin contract', () => {
    expect(lotsAreWholeContracts(0.1, 1)).toBe(false);
  });
  test('no contract multiplier: never contracts', () => {
    expect(lotsAreWholeContracts(0.01, 0)).toBe(false);
  });
});

describe('rebaseTypedQty: a typed quantity keeps its base amount across a unit flip', () => {
  test('张 → coin on a 0.01-coin contract: 2 张 is 0.02 coin, not 2', () => {
    expect(rebaseTypedQty('2', 0.01, 1)).toBe('0.02');
  });
  test('coin → 张 goes back', () => {
    expect(rebaseTypedQty('0.02', 1, 0.01)).toBe('2');
  });
  test('Deribit (1 contract = 1 coin): same number either way', () => {
    expect(rebaseTypedQty('0.3', 1, 1)).toBe('0.3');
  });
  test('no binary tail (3 × 0.1 is 0.30000000000000004 in floats)', () => {
    expect(rebaseTypedQty('3', 0.1, 1)).toBe('0.3');
  });
  test('nothing to convert → the input as typed', () => {
    expect(rebaseTypedQty('', 0.01, 1)).toBe('');
    expect(rebaseTypedQty('0.', 0.01, 1)).toBe('0.');
    expect(rebaseTypedQty('2', 0, 1)).toBe('2');
    expect(rebaseTypedQty('2', 0.01, Number.NaN)).toBe('2');
  });
});
