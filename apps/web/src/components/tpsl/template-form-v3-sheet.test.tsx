import { describe, expect, test } from 'bun:test';
import {
  type PerpTpslRule,
  planStoredPerpStrategy,
  type TpslTemplate,
} from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, within } from '@testing-library/react';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';
import {
  initialRules,
  newFormRule,
  normalizeRulesForScope,
  type Rule,
  ruleDirWord,
  TemplateFormV3Sheet,
  trailingTailWarning,
} from './template-form-v3-sheet';

setupDom();

const base: Rule = {
  id: '',
  side: 'tp',
  kind: 'fixed',
  basis: 'change',
  value: '',
  ratio: '100',
  exec: 'market',
  offsetPct: '',
  actBasis: 'change',
  act: '',
  cbMode: 'ratio',
  cb: '',
};
const fixed = (value: string, ratio = '50'): Rule => ({
  ...base,
  id: `f${value}`,
  value,
  ratio,
});
const tail = (act: string, cb = '0.5'): Rule => ({
  ...base,
  id: 'tail',
  kind: 'trailing',
  act,
  cb,
  ratio: '10',
});
const warn = (act: string, fixedValue: string) =>
  t('tpsl-activation-act-below-fixed-take-profit', { act, fixed: fixedValue });

describe('trailingTailWarning (#694: compares activation move only)', () => {
  test('activation +1.5% above fixed +1%: price must cross the fixed stage first, no hint (the original false-alarm case)', () => {
    const r = tail('1.5');
    expect(trailingTailWarning(r, [fixed('1', '90'), r], 'perp')).toBeNull();
  });

  test('activation equal to the fixed move: the fixed stage at the same price executes on the spot, no hint', () => {
    const r = tail('1');
    expect(trailingTailWarning(r, [fixed('1'), r], 'perp')).toBeNull();
  });

  test('activation below the fixed stage: hint, naming the closest rule', () => {
    const r = tail('1.5', '1');
    const all = [fixed('1', '30'), fixed('3', '30'), fixed('2', '30'), r];
    expect(trailingTailWarning(r, all, 'perp')).toBe(warn('1.5', '2'));
  });

  test('SL side and fixed stages not on the change-% basis are excluded; options get the hint too (#736)', () => {
    const r = tail('1');
    expect(trailingTailWarning(r, [fixed('2'), r], 'option')).toBe(
      warn('1', '2'),
    );
    const sl = { ...fixed('2'), side: 'sl' as const };
    expect(trailingTailWarning(r, [sl, r], 'perp')).toBeNull();
    const roi = { ...fixed('2'), basis: 'roi' as const };
    expect(trailingTailWarning(r, [roi, r], 'perp')).toBeNull();
  });
});

describe('ruleDirWord (#705: the activation of a trailing rule is always in the favorable direction)', () => {
  test('fixed stages are favorable/adverse by TP/SL', () => {
    expect(ruleDirWord({ kind: 'fixed', side: 'tp' })).toBe(
      t('tpsl-favorable'),
    );
    expect(ruleDirWord({ kind: 'fixed', side: 'sl' })).toBe(t('tpsl-adverse'));
  });

  test('an SL-side trailing rule is also favorable (previously written as "reaches in the adverse direction")', () => {
    expect(ruleDirWord({ kind: 'trailing', side: 'sl' })).toBe(
      t('tpsl-favorable'),
    );
    expect(ruleDirWord({ kind: 'trailing', side: 'tp' })).toBe(
      t('tpsl-favorable'),
    );
  });
});

/**
 * #978: when "策略类型" (Strategy type) switches to option, bases options
 * can't express (ROE / PnL amount / spread pullback) are normalized to
 * percent change / ratio pullback with values cleared for the user to
 * refill; dropdowns in the sentence no longer pass off the first item as
 * the actual value.
 */
describe('switching product normalizes the basis (#978)', () => {
  const roiTp: Rule = { ...fixed('30', '100'), basis: 'roi' };
  const pnlSl: Rule = { ...fixed('50', '100'), side: 'sl', basis: 'pnl' };
  const spreadTrail: Rule = {
    ...tail('2', '500'),
    actBasis: 'roi',
    cbMode: 'spread',
    ratio: '100',
  };

  test('perp → option: ROE / PnL amount / spread are all normalized and their values cleared', () => {
    const n = normalizeRulesForScope([roiTp, pnlSl, spreadTrail], 'option');
    expect(n.cleared).toBe(4);
    expect(n.rules.map((r) => [r.basis, r.value])).toEqual([
      ['change', ''],
      ['change', ''],
      ['change', ''],
    ]);
    const tr = n.rules[2];
    expect([tr?.actBasis, tr?.act, tr?.cbMode, tr?.cb]).toEqual([
      'change',
      '',
      'ratio',
      '',
    ]);
    // Close ratio and execution mode are unaffected
    expect(n.rules.map((r) => r.ratio)).toEqual(['100', '100', '100']);
  });

  test('change % + ratio pullback stay as is; switching to perp changes nothing', () => {
    const plain = [fixed('3'), tail('2', '1')];
    expect(normalizeRulesForScope(plain, 'option')).toEqual({
      rules: plain,
      cleared: 0,
    });
    expect(normalizeRulesForScope([roiTp], 'perp').cleared).toBe(0);
  });

  test('a leftover ROE basis in an option strategy: the sentence shows a dropdown to fix it instead of printing "change %" as a stand-in', () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    render(
      <QueryClientProvider client={client}>
        <TemplateFormV3Sheet
          editing={
            {
              id: '00000000-0000-4000-8000-000000000978',
              name: 'dirty',
              scope: 'option',
              mode: 'all',
              triggerPriceType: 'mark',
              breakevenAfterTp: false,
              trailingStop: false,
              laddered: false,
              isDefault: false,
              version: 1,
              rules: [
                {
                  kind: 'fixed',
                  side: 'tp',
                  basis: 'roi',
                  value: '30',
                  ratio: '100',
                  exec: 'market',
                },
              ],
            } as unknown as TpslTemplate
          }
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );
    const q = within(document.body);
    expect(q.queryByText(t('tpsl-change'))).toBeNull();
    expect(q.getAllByRole('combobox').length).toBeGreaterThan(0);
  });
});

/**
 * #1629: the perp strategy form picks a trigger price per side (fixed TP /
 * fixed SL) plus the trailing one, and new rules use the new defaults.
 */
describe('perp per-side trigger types and new-rule defaults (#1629)', () => {
  test('new strategy: TP last, SL mark, trailing last', () => {
    const init = initialRules(null);
    expect([
      init.tpTriggerPriceType,
      init.slTriggerPriceType,
      init.triggerPriceType,
    ]).toEqual(['last', 'mark', 'last']);
  });

  test('"+" on a perp form: fixed TP limit with an empty max slippage, fixed SL and trailing market', () => {
    const pick = (r: Rule) => [r.exec, r.offsetPct];
    expect(pick(newFormRule('perp', 'tp', 'fixed'))).toEqual(['limit', '']);
    expect(pick(newFormRule('perp', 'sl', 'fixed'))).toEqual(['market', '']);
    expect(pick(newFormRule('perp', 'tp', 'trailing'))).toEqual(['market', '']);
    // Options have their own table (#1631): limit + 2%
    expect(pick(newFormRule('option', 'tp', 'fixed'))).toEqual(['limit', '2']);
  });

  const OLD_RULES: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '3',
      ratio: '50',
      exec: 'market',
    },
    {
      kind: 'trailing',
      side: 'tp',
      actBasis: 'change',
      act: '5',
      cbMode: 'ratio',
      cb: '1',
      ratio: '50',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '2',
      ratio: '100',
      exec: 'market',
    },
  ];

  test.each(['last', 'mark', 'index'] as const)(
    'an old %s strategy opened and saved untouched plans the same legs',
    (type) => {
      const old = {
        id: 't',
        name: 'old',
        scope: 'perp',
        mode: 'all',
        isDefault: false,
        version: 1,
        trailingStop: true,
        laddered: true,
        breakevenAfterTp: false,
        rules: OLD_RULES,
        triggerPriceType: type,
      } as unknown as TpslTemplate;
      const init = initialRules(old);
      // Both sides show the old strategy-level type
      expect([init.tpTriggerPriceType, init.slTriggerPriceType]).toEqual([
        type,
        type,
      ]);
      // What the form saves (its payload's type fields come straight from
      // these) plans exactly what the old row did
      const market = {
        market: 'perp' as const,
        side: 'buy' as const,
        anchorPrice: '100',
        tickSize: 0.1,
      };
      expect(
        planStoredPerpStrategy(
          {
            rules: OLD_RULES,
            triggerPriceType: init.triggerPriceType,
            tpTriggerPriceType: init.tpTriggerPriceType,
            slTriggerPriceType: init.slTriggerPriceType,
          },
          market,
        ),
      ).toStrictEqual(
        planStoredPerpStrategy(
          { rules: OLD_RULES, triggerPriceType: type },
          market,
        ),
      );
    },
  );

  test('a strategy saved with per-side types reopens with them', () => {
    const init = initialRules({
      scope: 'perp',
      rules: OLD_RULES,
      triggerPriceType: 'last',
      tpTriggerPriceType: 'last',
      slTriggerPriceType: 'mark',
    } as unknown as TpslTemplate);
    expect([
      init.triggerPriceType,
      init.tpTriggerPriceType,
      init.slTriggerPriceType,
    ]).toEqual(['last', 'last', 'mark']);
  });
});
