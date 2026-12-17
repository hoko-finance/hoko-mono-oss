import { describe, expect, test } from 'bun:test';
import type { ConditionalSpec } from '@hoko/schemas';
import {
  appliedLadderRung,
  dueLadderRung,
  isLadderLeg,
  ladderRungsOf,
} from './breakeven';
import { breakevenStateAfterRescale, mergeRuntimeState } from './monitor';

/** The ladder's pure pieces in engine (#2234); the real-DB run is in tests/ */

const tpSpec = (price: string, trailing = false) =>
  ({
    kind: 'tp',
    trigger: { source: 'last', direction: 'risesTo', price },
    execution: { type: 'market' },
    ratioPct: '30',
    anchorPremium: '100',
    positionSide: 'long',
    ...(trailing ? { trailing: { callbackRate: '1' } } : {}),
  }) as unknown as ConditionalSpec;

const slSpec = (mode?: 'ladder') =>
  ({
    kind: 'sl',
    trigger: { source: 'last', direction: 'fallsTo', price: '95' },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '100',
    positionSide: 'long',
    breakevenAfterTp: true,
    ...(mode ? { breakevenMode: mode } : {}),
  }) as unknown as ConditionalSpec;

describe('ladderRungsOf', () => {
  test('fixed TPs with fills, plus carried rungs; trailing TPs are not rungs', () => {
    const rungs = ladderRungsOf({
      tpRows: [
        { id: 'a', spec: tpSpec('120') },
        { id: 'b', spec: tpSpec('130') },
        { id: 'c', spec: tpSpec('125', true) },
      ],
      closedByTp: new Map([['a', 0.1]]),
      carried: [['110'], undefined],
    });
    expect(rungs).toEqual([
      { price: 120, filled: true },
      { price: 130, filled: false },
      { price: 110, filled: true },
    ]);
  });
});

describe('rungs due and applied', () => {
  const rungs = [
    { price: 110, filled: true },
    { price: 120, filled: true },
    { price: 130, filled: false },
  ];
  test('due = farthest filled rung', () => {
    expect(
      dueLadderRung({
        rungs,
        anchor: 100,
        favorableUp: true,
        tpFilledMarker: false,
      }),
    ).toBe(2);
  });
  test('the regroup marker alone (old api, no prices) = rung 1', () => {
    expect(
      dueLadderRung({
        rungs: [],
        anchor: 100,
        favorableUp: true,
        tpFilledMarker: true,
      }),
    ).toBe(1);
    expect(
      dueLadderRung({
        rungs: [],
        anchor: 100,
        favorableUp: true,
        tpFilledMarker: false,
      }),
    ).toBe(0);
  });
  test('applied: the stored rung, or 1 for a stop ratcheted before the ladder', () => {
    expect(appliedLadderRung({ ladderRungApplied: 3 })).toBe(3);
    expect(appliedLadderRung({ breakevenApplied: true })).toBe(1);
    expect(appliedLadderRung(null)).toBe(0);
  });
  test('isLadderLeg: perp ladder stops only', () => {
    expect(isLadderLeg({ marketType: 'perp', spec: slSpec('ladder') })).toBe(
      true,
    );
    expect(isLadderLeg({ marketType: 'perp', spec: slSpec() })).toBe(false);
    expect(isLadderLeg({ marketType: 'option', spec: slSpec('ladder') })).toBe(
      false,
    );
  });
});

describe('the rung travels with the breakeven fields', () => {
  test('fill re-anchoring clears it with breakevenApplied', () => {
    const out = breakevenStateAfterRescale(
      slSpec('ladder'),
      {
        breakevenApplied: true,
        breakevenFloor: '109.98',
        ladderRungApplied: 2,
      },
      new Set(),
    );
    expect(out.ladderRungApplied).toBeUndefined();
    expect(out.breakevenApplied).toBeUndefined();
  });
  test('memory overlay copies it as part of the unit', () => {
    const out = mergeRuntimeState(
      { breakevenApplied: true, breakevenFloor: '100.1', ladderRungApplied: 1 },
      {
        breakevenApplied: true,
        breakevenFloor: '109.98',
        ladderRungApplied: 2,
      },
    );
    expect(out.ladderRungApplied).toBe(2);
    expect(out.breakevenFloor).toBe('109.98');
  });
});
