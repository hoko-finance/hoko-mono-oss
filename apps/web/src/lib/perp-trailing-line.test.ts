import { describe, expect, test } from 'bun:test';
import {
  type TrailingView,
  trailingFloorOf,
  trailingLineOf,
} from './perp-trailing-line';

/**
 * Trigger line of a trailing leg (shared by the position panel's "止盈止损"
 * (TP/SL) column and the chart's TP/SL lines, #1021): same definition as engine
 * trailingEffectiveFloor — the floor takes the earlier-exit side, and after
 * activation the callback line and floor take the more protective one.
 */
const longLeg = (extra: Partial<TrailingView> = {}): TrailingView => ({
  trailing: { activationPrice: '110', callbackPct: '5' },
  trigger: { source: 'last', direction: 'risesTo', price: '110' },
  ...extra,
});

describe('trailingFloorOf', () => {
  test('long takes the higher: breakeven line 100 and hard stop 95 → breakeven line', () => {
    const o = longLeg({
      effectiveTriggerPrice: '100',
      trailing: {
        activationPrice: '110',
        callbackPct: '5',
        hardStopPrice: '95',
      },
    });
    expect(trailingFloorOf(o)).toEqual({ px: 100, kind: 'breakeven' });
  });

  test('short takes the lower; non-trailing legs have no floor', () => {
    const o: TrailingView = {
      trailing: {
        activationPrice: '90',
        callbackAbs: '2',
        hardStopPrice: '105',
      },
      trigger: { source: 'last', direction: 'fallsTo', price: '90' },
      effectiveTriggerPrice: '100',
    };
    expect(trailingFloorOf(o)).toEqual({ px: 100, kind: 'breakeven' });
    expect(trailingFloorOf({ trigger: o.trigger })).toBeUndefined();
  });
});

describe('trailingLineOf', () => {
  test('no pullback line before activation (no extreme)', () => {
    expect(trailingLineOf(longLeg())).toBeUndefined();
  });

  test('after activation: pullback line 114; the floor 116 wins when it protects more', () => {
    expect(trailingLineOf(longLeg({ trailingExtreme: '120' }))).toEqual({
      price: '114',
      floorWins: false,
    });
    expect(
      trailingLineOf(
        longLeg({ trailingExtreme: '120', effectiveTriggerPrice: '116' }),
      ),
    ).toEqual({ price: '116', floorWins: true });
  });

  test('short goes up by the absolute pullback: extreme 80 + 2 = 82', () => {
    expect(
      trailingLineOf({
        trailing: { activationPrice: '90', callbackAbs: '2' },
        trigger: { source: 'last', direction: 'fallsTo', price: '90' },
        trailingExtreme: '80',
      }),
    ).toEqual({ price: '82', floorWins: false });
  });
});
