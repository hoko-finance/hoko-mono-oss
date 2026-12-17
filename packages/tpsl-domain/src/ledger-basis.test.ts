import { describe, expect, test } from 'bun:test';
import { effectiveCloseBase, ledgerBasisOf } from './ledger-basis';

/**
 * Target quantity = base × ratio − closed so far in group (same formula as
 * the whole-leg branch of executor.closeTarget). This only verifies how the
 * base shrinks; the real-DB criterion (which close rows count as manual
 * closes) is in tests/ledger-basis-shrink.test.ts.
 */
const target = (base: number, ratioPct: number, closedByGroup: number) =>
  (base * ratioPct) / 100 - closedByGroup;

describe('effectiveCloseBase: deducts only active closes after the start point (Issue #521)', () => {
  test('manual close 0.3 after attach (FIFO books it on A): the SL of A closes only 0.2', () => {
    // On attach A froze 0.5 with starting point 0; then 0.3 was sold
    // elsewhere
    const base = effectiveCloseBase({
      base: 0.5,
      frozen: true,
      mark: 0,
      manualNow: 0.3,
    });
    expect(base).toBeCloseTo(0.2, 12);
    expect(target(base, 100, 0)).toBeCloseTo(0.2, 12);
  });

  test('manual closes before the freeze are already out of baseQty: deducts only the increment, never twice', () => {
    // 0.1 closed before freezing (remainder 0.4 frozen into baseQty,
    // starting point recorded as 0.1), no change since
    expect(
      effectiveCloseBase({
        base: 0.4,
        frozen: true,
        mark: 0.1,
        manualNow: 0.1,
      }),
    ).toBe(0.4);
    // Then another 0.15 closed
    expect(
      effectiveCloseBase({
        base: 0.4,
        frozen: true,
        mark: 0.1,
        manualNow: 0.25,
      }),
    ).toBeCloseTo(0.25, 12);
  });

  test('legs with the order (base = source order fill size) always start at 0: all active closes on the batch of that order are deducted', () => {
    expect(
      effectiveCloseBase({ base: 0.5, frozen: false, manualNow: 0.3 }),
    ).toBeCloseTo(0.2, 12);
  });

  test('ledger cannot read this order → original base (no worse than today)', () => {
    expect(effectiveCloseBase({ base: 0.5, frozen: true, mark: 0 })).toBe(0.5);
    expect(effectiveCloseBase({ base: 0.5, frozen: false })).toBe(0.5);
  });

  test('stored frozen legs without a start point → original base', () => {
    expect(
      effectiveCloseBase({ base: 0.5, frozen: true, manualNow: 0.3 }),
    ).toBe(0.5);
  });

  test('only shrinks, down to 0 at most; a start point above now (batch rebuilt) does not enlarge it', () => {
    expect(
      effectiveCloseBase({ base: 0.5, frozen: true, mark: 0, manualNow: 0.9 }),
    ).toBe(0);
    expect(
      effectiveCloseBase({
        base: 0.5,
        frozen: true,
        mark: 0.4,
        manualNow: 0.1,
      }),
    ).toBe(0.5);
  });

  /**
   * Counterexamples: why the "ledger remainder" can't simply be min'd with
   * the base. The remainder includes quantity closed by protection legs,
   * already deducted once via "closed so far in group" — these two cases are
   * the regression shapes of the Issue's original proposal.
   */
  test('counterexample one: the TP of A itself closed 0.25 → the SL still closes the remaining 0.25', () => {
    const ledgerRemainingA = 0.25; // TP close booked on A's own lot
    const naive = Math.min(0.5, ledgerRemainingA);
    expect(target(naive, 100, 0.25)).toBe(0); // min: SL closes nothing
    // TP isn't a manual close; the base stays
    const base = effectiveCloseBase({
      base: 0.5,
      frozen: true,
      mark: 0,
      manualNow: 0,
    });
    expect(target(base, 100, 0.25)).toBe(0.25);
  });

  test('counterexample two: a TP of 0.25 on B is booked by FIFO on the older A → the SL of A still closes 0.5', () => {
    const ledgerRemainingA = 0.25;
    expect(Math.min(0.5, ledgerRemainingA)).toBe(0.25); // min: A short by 0.25
    const baseA = effectiveCloseBase({
      base: 0.5,
      frozen: true,
      mark: 0,
      manualNow: 0,
    });
    const baseB = effectiveCloseBase({
      base: 0.5,
      frozen: true,
      mark: 0,
      manualNow: 0,
    });
    // A closes 0.5, B closes the remaining 0.25: total 1.0 = both orders in
    // full, neither ate into the other
    expect(target(baseA, 100, 0) + 0.25 + target(baseB, 100, 0.25)).toBe(1);
  });
});

describe('ledgerBasisOf: where the base of a leg lives', () => {
  test('perp position attach with baseLotId → by batch', () => {
    expect(
      ledgerBasisOf({
        sourceOrderId: null,
        spec: { kind: 'sl', baseLotId: 'lot-1' },
      }),
    ).toEqual({ by: 'lot', id: 'lot-1' });
  });
  test('has a source order → by order (option attach / legs with the order)', () => {
    expect(
      ledgerBasisOf({ sourceOrderId: 'ord-1', spec: { kind: 'sl' } }),
    ).toEqual({ by: 'order', id: 'ord-1' });
  });
  test('neither (standalone trailing order / plan order platform leg) → no shrink', () => {
    expect(
      ledgerBasisOf({ sourceOrderId: null, spec: { kind: 'sl' } }),
    ).toBeUndefined();
  });
});
