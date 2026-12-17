import { describe, expect, test } from 'bun:test';
import {
  perpBreakevenHold,
  perpBreakevenLine,
  stopLineCrossed,
} from './breakeven-line';

describe('perp breakeven line (#1586)', () => {
  test('the line: anchor + round-trip fee, never below what is held, on the grid', () => {
    expect(
      perpBreakevenLine({
        anchor: 104,
        current: 100.1,
        feePct: 0.1,
        favorableUp: true,
        tick: 0.01,
      }),
    ).toBe('104.11');
    expect(
      perpBreakevenLine({
        anchor: 100,
        current: 0,
        feePct: 0.1,
        favorableUp: false,
        tick: 0.01,
      }),
    ).toBe('99.9');
  });

  test('crossed: a long stop at or above the price, a short stop at or below', () => {
    expect(
      stopLineCrossed({ line: 104.1, price: 103.5, favorableUp: true }),
    ).toBe(true);
    expect(
      stopLineCrossed({ line: 104.1, price: 105, favorableUp: true }),
    ).toBe(false);
    expect(
      stopLineCrossed({ line: 95.9, price: 96.5, favorableUp: false }),
    ).toBe(true);
  });

  test('rule C: only a later raise past the price holds', () => {
    const base = { current: 100.1, next: 104.1, favorableUp: true };
    expect(perpBreakevenHold({ ...base, price: 103.5 })).toBe(true);
    expect(perpBreakevenHold({ ...base, price: 105 })).toBe(false);
    // Price unreadable: hold rather than close on a guess
    expect(perpBreakevenHold({ ...base, price: undefined })).toBe(true);
    // The first raise after TP1 is never held
    expect(perpBreakevenHold({ ...base, current: 0, price: 99 })).toBe(false);
    // Not a raise
    expect(perpBreakevenHold({ ...base, next: 100.1, price: 99 })).toBe(false);
  });
});
