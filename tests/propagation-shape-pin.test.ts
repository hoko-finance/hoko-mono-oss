import { describe, expect, test } from 'bun:test';
import type { OptionTpslRule } from '@hoko/schemas';
import {
  digestCases,
  genReaderOptionRules,
  OPTION_SOURCES,
  PCT,
  RATIO,
  type Rng,
} from '../packages/schemas/src/planners/rules-test-gen';
import { isSameShape } from '../packages/tpsl-domain/src/propagation';

/**
 * #1619 pins `isSameShape` (amend leg by leg vs rebind) on rule-list pairs,
 * so comparing the lists directly instead of their single-leg view keeps
 * every answer. Pairs: the same list, the same shape with other trigger
 * sizes, one ratio / source / breakeven changed, or an unrelated list. One
 * digest per 500 pairs; a moved digest means some edit now propagates the
 * other way.
 */

const PINNED: Record<string, readonly string[]> = {
  sameShape: [
    'c9c9190116027cb6',
    '838c04a331559215',
    '4e7de501f3dd66a0',
    '10a4bfb7c5e70144',
  ],
};

function variant(g: Rng, rules: OptionTpslRule[]): OptionTpslRule[] {
  const pick = g.pick([
    'same',
    'values',
    'ratio',
    'source',
    'breakeven',
    'other',
  ] as const);
  const i = Math.floor(g.rnd() * rules.length);
  switch (pick) {
    case 'same':
      return rules.map((r) => ({ ...r }));
    case 'values':
      return rules.map((r) =>
        r.kind === 'fixed' && r.basis !== 'price'
          ? { ...r, value: g.pick(PCT) }
          : r.kind === 'trailing'
            ? { ...r, cb: g.pick(['0.5', '1', '5']) }
            : r,
      );
    case 'ratio':
      return rules.map((r, k) =>
        k === i && r.kind !== 'breakeven' ? { ...r, ratio: g.pick(RATIO) } : r,
      );
    case 'source':
      return rules.map((r, k) =>
        k === i && r.kind !== 'breakeven'
          ? { ...r, source: g.pick(OPTION_SOURCES) }
          : r,
      );
    case 'breakeven':
      return rules.some((r) => r.kind === 'breakeven')
        ? rules.filter((r) => r.kind !== 'breakeven')
        : [...rules, { kind: 'breakeven', side: 'sl' }];
    case 'other':
      return genReaderOptionRules(g);
  }
}

describe('isSameShape compares the rule lists (#1619 pin)', () => {
  test('same shape amends, any reshape rebinds', () => {
    const got = digestCases(1619_21, 2_000, 500, (g) => {
      const from = genReaderOptionRules(g);
      const to = variant(g, from);
      return isSameShape(
        { breakevenAfterTp: false, optionRules: from },
        { breakevenAfterTp: false, optionRules: to },
      );
    });
    expect(got).toEqual([...(PINNED.sameShape ?? [])]);
  });
});
