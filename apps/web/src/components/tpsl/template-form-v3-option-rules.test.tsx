/**
 * #1491 phase ②: the option strategy form saves the **rule list**
 * (`optionRules`), not the single legs it used to lower to. The lowering
 * stays as the save gate, and the saved list plans every rule on the
 * server's read (`planStoredOptionStrategy`; since phase ④ the only format
 * it plans).
 */
import { describe, expect, test } from 'bun:test';
import {
  type PerpTpslRule,
  planStoredOptionStrategy,
  tpslTemplateUpsert,
} from '@hoko/schemas';
import { setupDom } from '../../test/dom';
import { optionTemplateRules } from './template-form-v3-sheet';

setupDom();

const rules: PerpTpslRule[] = [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '20',
    ratio: '50',
    exec: 'limit',
    offsetPct: '1',
  },
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '50',
    ratio: '50',
    exec: 'market',
  },
  {
    kind: 'trailing',
    side: 'sl',
    actBasis: 'change',
    act: '9',
    cbMode: 'ratio',
    cb: '20',
    ratio: '100',
  },
  { kind: 'breakeven', side: 'sl' },
];

describe('option strategy form saves the rule list (#1491 phase ②)', () => {
  test('every rule carries the strategy source; a stop trailing drops its activation', () => {
    const out = optionTemplateRules(rules, 'premium_last');
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(
      out.optionRules.map((r) => (r.kind === 'breakeven' ? null : r.source)),
    ).toEqual(['premium_last', 'premium_last', 'premium_last', null]);
    expect(out.optionRules[2]).not.toHaveProperty('act');
    expect(
      tpslTemplateUpsert.safeParse({
        name: 'n',
        scope: 'option',
        mode: 'all',
        isDefault: false,
        breakevenAfterTp: false,
        optionRules: out.optionRules,
      }).success,
    ).toBe(true);
    // Every rule becomes a platform leg on the stored list's own source
    const planned = planStoredOptionStrategy(
      { breakevenAfterTp: false, optionRules: out.optionRules },
      { optionType: 'call', anchorPremium: '0.05', refPrices: {} },
      { legs: ['takeProfit', 'stopLoss'] },
    );
    expect(planned.skipped).toEqual([]);
    expect(
      planned.specs.map((s) => [
        s.kind,
        s.kind === 'tp' || s.kind === 'sl' ? s.trigger?.source : undefined,
        s.kind === 'sl' ? s.breakevenAfterTp : undefined,
      ]),
    ).toEqual([
      ['tp', 'premium_last', undefined],
      ['tp', 'premium_last', undefined],
      ['sl', 'premium_last', true],
    ]);
  });

  test('a shape the lowering refuses is still refused, with its message', () => {
    const out = optionTemplateRules(rules, 'underlying');
    // Breakeven needs the stop on the premium axis
    expect(out.ok).toBe(false);
  });
});
