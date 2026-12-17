import { describe, expect, test } from 'bun:test';
import {
  absDistanceCeiling,
  absDistanceLineBelow,
  absDistanceWithinBound,
} from './abs-distance-bound';

describe('absDistanceWithinBound (#1476)', () => {
  test('line below (long): distance must stay strictly under the reference', () => {
    const ok = (distance: number) =>
      absDistanceWithinBound({ distance, reference: 100, lineBelow: true });
    expect(ok(99.99)).toBe(true);
    // Equal = a line / order price of exactly 0: unplaceable, rejected
    expect(ok(100)).toBe(false);
    expect(ok(150)).toBe(false);
  });

  test('line above (short): any distance keeps reference + distance positive', () => {
    const ok = (distance: number) =>
      absDistanceWithinBound({ distance, reference: 100, lineBelow: false });
    expect(ok(100)).toBe(true);
    expect(ok(1e9)).toBe(true);
  });

  test('no positive reference: fail-open on both sides (legacy rows stay amendable)', () => {
    for (const reference of [0, -1, Number.NaN]) {
      expect(
        absDistanceWithinBound({ distance: 1e9, reference, lineBelow: true }),
      ).toBe(true);
    }
  });

  test('a non-numeric distance on the bounded side is rejected', () => {
    expect(
      absDistanceWithinBound({
        distance: Number.NaN,
        reference: 100,
        lineBelow: true,
      }),
    ).toBe(false);
  });

  test('ceiling: the reference on the bounded side, none otherwise', () => {
    expect(absDistanceCeiling({ reference: 100, lineBelow: true })).toBe(100);
    expect(
      absDistanceCeiling({ reference: 100, lineBelow: false }),
    ).toBeUndefined();
    expect(absDistanceCeiling({ reference: 0, lineBelow: true })).toBe(
      undefined,
    );
  });
});

describe('absDistanceLineBelow: direction read off a leg', () => {
  test('perp legs: positionSide decides both distances', () => {
    for (const d of ['callback', 'limitOffset'] as const) {
      expect(absDistanceLineBelow({ positionSide: 'long' }, d)).toBe(true);
      // The trigger direction of a short TP/SL doesn't override the side
      expect(
        absDistanceLineBelow(
          { positionSide: 'short', triggerDirection: 'risesTo' },
          d,
        ),
      ).toBe(false);
    }
  });

  test('option legs: a concession always subtracts (exit sells); a callback follows the favorable direction', () => {
    expect(
      absDistanceLineBelow({ triggerDirection: 'fallsTo' }, 'limitOffset'),
    ).toBe(true);
    expect(
      absDistanceLineBelow({ triggerDirection: 'risesTo' }, 'callback'),
    ).toBe(true);
    expect(
      absDistanceLineBelow({ triggerDirection: 'fallsTo' }, 'callback'),
    ).toBe(false);
    // Unknown direction: the bounded, conservative side
    expect(absDistanceLineBelow({}, 'callback')).toBe(true);
  });
});
