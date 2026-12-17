import { describe, expect, test } from 'bun:test';
import {
  type CoverRule,
  sideCover,
  sideUncovered,
} from '../apps/web/src/lib/tpsl-rule-cover';

/**
 * The rule list form's total check (same definition as the server's
 * checkPerpRules / lowerPerpRules): either side > 100 is allowed, first come
 * first served (perps #695, options #729; the coverIssue that used to block
 * options has been removed); < 100 is allowed on both sides with only a
 * notice (TP side 2026-09-15, SL side Discussion #255 2026-09-19: the
 * remainder has no SL line, so the group header shows a warning). Breakeven
 * closes nothing and isn't counted.
 */
const f = (side: 'tp' | 'sl', ratio: string): CoverRule => ({
  side,
  kind: 'fixed',
  ratio,
});
const tr = (side: 'tp' | 'sl', ratio: string): CoverRule => ({
  side,
  kind: 'trailing',
  ratio,
});
const be: CoverRule = { side: 'sl', kind: 'breakeven', ratio: '' };

describe('sideCover', () => {
  test('breakeven not counted; unfilled as 0; two decimals', () => {
    expect(
      sideCover([f('tp', '5'), tr('tp', '25'), f('sl', '100'), be], 'tp'),
    ).toBe(30);
    expect(
      sideCover([f('tp', '5'), tr('tp', '25'), f('sl', '100'), be], 'sl'),
    ).toBe(100);
    expect(sideCover([f('sl', ''), be], 'sl')).toBe(0);
    expect(sideCover([f('tp', '33.333'), f('tp', '33.333')], 'tp')).toBe(66.67);
  });
});

describe('sideUncovered', () => {
  test('take-profit 5 + 25 → 70 remaining; stop-loss 50 → 50 remaining', () => {
    expect(
      sideUncovered([f('tp', '5'), tr('tp', '25'), f('sl', '100')], 'tp'),
    ).toBe(70);
    expect(sideUncovered([f('tp', '100'), f('sl', '50')], 'sl')).toBe(50);
    expect(sideUncovered([f('sl', '40'), f('sl', '30'), be], 'sl')).toBe(30);
  });
  test('total = 100, no rules on that side, unfilled, and over 100 are all 0', () => {
    expect(sideUncovered([f('tp', '50'), f('tp', '50')], 'tp')).toBe(0);
    expect(sideUncovered([f('sl', '100')], 'tp')).toBe(0);
    expect(sideUncovered([f('tp', '')], 'tp')).toBe(0);
    expect(sideUncovered([f('tp', '60'), f('tp', '60')], 'tp')).toBe(0);
    expect(sideUncovered([f('tp', '100'), be], 'sl')).toBe(0);
  });
});
