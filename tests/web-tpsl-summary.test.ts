/**
 * TP/SL strategy summary (`apps/web/src/lib/tpsl-summary.ts`) — one function
 * shared by the strategy management page cards, the order panel's strategy
 * dropdown, and the ⓘ preview's parameter details.
 *
 * Issue #307 (a loose end of epic #300 / Discussion #294): when an option
 * rule's `triggerPriceSource` is **omitted**, the summary printed no trigger
 * source, while api / engine always treat the default as `premium` (option
 * mark price) — old strategies didn't show what they trigger on in the list,
 * mismatching neighboring cards that stored a source. Checks:
 *
 * 1. The summaries for omitted and explicit `premium` are **identical
 *    character for character** (they're the same track, so they must print
 *    the same sentence);
 * 2. The default must print "期权标记价" (option mark price), with the name
 *    taken from `lib/trigger-source-labels` (source names live in one place
 *    only);
 * 3. Perps are unaffected: single-leg perp rules print no trigger source
 *    (that's an option field), and the rule-list format's "触发价：标记价格"
 *    (trigger price: mark price) goes through the template-level
 *    `triggerPriceType`, unrelated to this fix.
 */
import { describe, expect, test } from 'bun:test';
import type { TpslRule, TpslTemplate } from '@hoko/schemas';
// The same i18n instance as tpsl-summary: in a full `bun test` run the
// language is fixed by whichever file loads first (shared module registry), so
// expected strings must be built with `t()`, never hardcoded Chinese
import { joinList, t } from '../apps/web/src/i18n';
import {
  confirmTpslRows,
  describeTemplate,
  ruleFacets,
} from '../apps/web/src/lib/tpsl-summary';
import {
  labelOf,
  OPTION_TRIGGER_SOURCES,
  optionSourceLabel,
} from '../apps/web/src/lib/trigger-source-labels';
import { optionRulesOfLegs } from '../packages/schemas/src/planners/legs-testkit';

const PREMIUM_LABEL = OPTION_TRIGGER_SOURCES.premium.label;
/**
 * The prefix of the summary's trigger source segment (`触发源：` /
 * `Trigger source: `), taken in the current language
 */
const SOURCE_PREFIX = t('tpsl-trigger-source-v0', { v0: '' });
const PRICE_TYPE_PREFIX = t('tpsl-trigger-price-v0', { v0: '' });

const market = (value: string, extra: Partial<TpslRule> = {}): TpslRule => ({
  triggerType: 'market_trigger',
  value,
  execution: 'market',
  ...extra,
});

/**
 * A template as the api returns it, the case stated in single-leg notation:
 * an option template carries the legs' rule list (`optionRules`, #1491; the
 * summary reads it since #1619); a perp one in this notation is a retired
 * single-leg row and carries no strategy at all
 */
const tpl = (
  scope: TpslTemplate['scope'],
  legs: { takeProfit?: TpslRule; stopLoss?: TpslRule },
): TpslTemplate => ({
  id: '00000000-0000-4000-8000-000000000001',
  name: 'x',
  scope,
  mode: 'all',
  trailingStop: false,
  laddered: false,
  isDefault: false,
  version: 1,
  ...(scope === 'option' ? { optionRules: optionRulesOfLegs(legs) } : {}),
});

describe('option rules default the trigger source to premium (#307)', () => {
  test('the name comes from trigger-source-labels: premium = option mark price', () => {
    // This test locks "the default prints the name of the track engine really
    // uses"; if the name itself changes, change the table in
    // lib/trigger-source-labels and this follows
    expect(optionSourceLabel('premium')).toBe(PREMIUM_LABEL);
    expect(PREMIUM_LABEL).toBe(t('tpsl-option-mark-price'));
  });

  test('ruleFacets: default and explicit premium are identical item by item, including the trigger source', () => {
    const implicit = ruleFacets(market('10'), 'option');
    const explicit = ruleFacets(
      market('10', { triggerPriceSource: 'premium' }),
      'option',
    );
    expect(implicit).toEqual(explicit);
    expect(implicit).toContain(`${SOURCE_PREFIX}${PREMIUM_LABEL}`);
  });

  test('single-leg default: the card summary prints "Trigger source: option mark price"', () => {
    const s = describeTemplate(tpl('option', { stopLoss: market('30') }));
    expect(s).toContain(`${SOURCE_PREFIX}${PREMIUM_LABEL}`);
    expect(s).toContain(t('tpsl-option-mark-price'));
  });

  test('summaries for default and explicit premium are identical character by character', () => {
    const implicit = describeTemplate(
      tpl('option', { takeProfit: market('50'), stopLoss: market('30') }),
    );
    const explicit = describeTemplate(
      tpl('option', {
        takeProfit: market('50', { triggerPriceSource: 'premium' }),
        stopLoss: market('30', { triggerPriceSource: 'premium' }),
      }),
    );
    expect(implicit).toBe(explicit);
    // When both legs' details match they're printed once (audit A8's
    // convention); one leg omitted and the other explicit must not be judged
    // "the legs differ" and printed twice
    expect(implicit.split(SOURCE_PREFIX).length - 1).toBe(1);
  });

  test('one leg default and one explicit premium: still treated as the same source, trigger source printed once', () => {
    const s = describeTemplate(
      tpl('option', {
        takeProfit: market('50'),
        stopLoss: market('30', { triggerPriceSource: 'premium' }),
      }),
    );
    expect(s.split(SOURCE_PREFIX).length - 1).toBe(1);
    expect(s).toContain(`${SOURCE_PREFIX}${PREMIUM_LABEL}`);
  });

  test('other explicit sources still print under their own names, not overridden by the default', () => {
    const s = describeTemplate(
      tpl('option', {
        stopLoss: market('30', { triggerPriceSource: 'underlying' }),
      }),
    );
    expect(s).toContain(
      `${SOURCE_PREFIX}${OPTION_TRIGGER_SOURCES.underlying.label}`,
    );
    expect(s).not.toContain(PREMIUM_LABEL);
  });

  test('PnL ratio / ladder / trailing legs get the default too (trigger source is orthogonal to execution)', () => {
    const rr: TpslRule = {
      triggerType: 'rr_ratio',
      value: '2',
      execution: 'market',
    };
    const staged: TpslRule = {
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '20', ratio: '50' }],
    };
    const trailing: TpslRule = {
      triggerType: 'market_trigger',
      value: '20',
      execution: 'trailing',
      trailingOffset: '5',
    };
    for (const rule of [rr, staged, trailing])
      expect(ruleFacets(rule, 'option')).toContain(
        `${SOURCE_PREFIX}${PREMIUM_LABEL}`,
      );
  });
});

describe('perps are unaffected', () => {
  test('single-leg perp rules: no trigger source printed (that is an option field)', () => {
    expect(ruleFacets(market('10'), 'perp')).not.toContainEqual(
      expect.stringContaining(SOURCE_PREFIX),
    );
    const s = describeTemplate(
      tpl('perp', { takeProfit: market('50'), stopLoss: market('30') }),
    );
    expect(s).not.toContain(SOURCE_PREFIX);
    expect(s).not.toContain(PREMIUM_LABEL);
  });

  test('rule list format: "Trigger price: …" uses the template-level triggerPriceType, without option source names', () => {
    const s = describeTemplate({
      ...tpl('perp', {}),
      triggerPriceType: 'mark',
      rules: [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '30',
          ratio: '100',
          exec: 'market',
        },
      ],
    });
    expect(s).toContain(PRICE_TYPE_PREFIX);
    expect(s).not.toContain(SOURCE_PREFIX);
    expect(s).not.toContain(PREMIUM_LABEL);
  });

  test('per-side types (#1629): one tail when all rules share a price, else each side names its own', () => {
    const rules = [
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'change',
        value: '5',
        ratio: '100',
        exec: 'limit',
      },
      {
        kind: 'fixed',
        side: 'sl',
        basis: 'change',
        value: '3',
        ratio: '100',
        exec: 'market',
      },
    ] as const;
    const name = (k: 'last' | 'mark') =>
      k === 'last' ? t('perp-last-price') : t('order-mark-price');
    const split = describeTemplate({
      ...tpl('perp', {}),
      triggerPriceType: 'last',
      tpTriggerPriceType: 'last',
      slTriggerPriceType: 'mark',
      rules: [...rules],
    });
    expect(split).toContain(
      t('tpsl-side-trigger-price-paren', { v0: name('last') }),
    );
    expect(split).toContain(
      t('tpsl-side-trigger-price-paren', { v0: name('mark') }),
    );
    const same = describeTemplate({
      ...tpl('perp', {}),
      triggerPriceType: 'mark',
      rules: [...rules],
    });
    expect(
      same.endsWith(t('tpsl-trigger-price-v0', { v0: name('mark') })),
    ).toBe(true);
    expect(same).not.toContain(
      t('tpsl-side-trigger-price-paren', { v0: name('mark') }),
    );
  });
});

/**
 * #1640: a limit rule's max slippage is written out wherever the summary
 * marks it as limit (perp "（限价）", option per-stage marks and the whole-leg
 * facets); none stored keeps the plain mark
 */
describe('limit rules write their max slippage (#1640)', () => {
  const fixedRule = (
    side: 'tp' | 'sl',
    value: string,
    extra: {
      exec?: 'market' | 'limit';
      offsetPct?: string;
      ratio?: string;
    } = {},
  ) => ({
    kind: 'fixed' as const,
    side,
    basis: 'change' as const,
    value,
    ratio: extra.ratio ?? '100',
    exec: extra.exec ?? 'market',
    ...(extra.offsetPct !== undefined ? { offsetPct: extra.offsetPct } : {}),
  });

  test('perp: "(limit, max slippage 0.1%)" next to a plain "(limit)"', () => {
    const s = describeTemplate({
      ...tpl('perp', {}),
      triggerPriceType: 'mark',
      rules: [
        fixedRule('tp', '5', { exec: 'limit', offsetPct: '0.1' }),
        fixedRule('sl', '3', { exec: 'limit' }),
      ],
    });
    expect(s).toBe(
      [
        `${t('perp-take-profit')} ${t('tpsl-head-close-ratio', { head: '+5%', ratio: '100' })}${t('tpsl-limit-max-slippage-v0', { v0: '0.1' })}`,
        `${t('perp-stop-loss')} ${t('tpsl-head-close-ratio', { head: '-3%', ratio: '100' })}${t('tpsl-limit')}`,
        t('tpsl-trigger-price-v0', { v0: t('order-mark-price') }),
      ].join(' · '),
    );
  });

  test('option whole leg: the facet follows "Limit execution"; 0 is written too', () => {
    const s = describeTemplate({
      ...tpl('option', {}),
      optionRules: [
        {
          ...fixedRule('tp', '30', { exec: 'limit', offsetPct: '0' }),
          source: 'premium',
        },
        { ...fixedRule('sl', '20'), source: 'premium' },
      ],
    });
    const source = t('tpsl-trigger-source-v0', { v0: PREMIUM_LABEL });
    const side = (text: string, exec: string[]) =>
      t('tpsl-text-v1', {
        text,
        v1: joinList([t('tpsl-market-trigger'), ...exec, source]),
      });
    expect(s).toBe(
      [
        side(`${t('perp-take-profit')} +30%`, [
          t('tpsl-limit-execution'),
          t('tpsl-max-slippage-v0', { v0: '0' }),
        ]),
        side(`${t('perp-stop-loss')} -20%`, [t('tpsl-market-execution')]),
      ].join(' · '),
    );
  });

  test('option staged: each limit stage carries its own', () => {
    const s = describeTemplate({
      ...tpl('option', {}),
      optionRules: [
        {
          ...fixedRule('tp', '20', {
            exec: 'limit',
            offsetPct: '2',
            ratio: '50',
          }),
          source: 'premium',
        },
        {
          ...fixedRule('tp', '50', { exec: 'limit', ratio: '50' }),
          source: 'premium',
        },
      ],
    });
    const stages = [
      t('tpsl-sign-value-close-ratio', {
        sign: '+',
        value: '20',
        ratio: '50',
      }) + t('tpsl-limit-max-slippage-v0', { v0: '2' }),
      t('tpsl-sign-value-close-ratio', {
        sign: '+',
        value: '50',
        ratio: '50',
      }) + t('tpsl-limit'),
    ];
    expect(
      s.startsWith(
        t('tpsl-staged-kind', { kind: t('perp-take-profit') }) +
          stages.join(' / '),
      ),
    ).toBe(true);
  });
});

describe('perp order confirmation rows (demo e2e 2026-11-22)', () => {
  const perpTpl = (over: Partial<TpslTemplate> = {}): TpslTemplate => ({
    ...tpl('perp', {}),
    name: 'swing',
    triggerPriceType: 'last',
    tpTriggerPriceType: 'last',
    slTriggerPriceType: 'mark',
    rules: [
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'change',
        value: '5',
        ratio: '100',
        exec: 'limit',
      },
      {
        kind: 'fixed',
        side: 'sl',
        basis: 'change',
        value: '3',
        ratio: '100',
        exec: 'market',
      },
    ],
    ...over,
  });

  test('no strategy → one "Not set" row, same word as the option confirmation', () => {
    expect(confirmTpslRows(undefined)).toEqual([
      [t('tpsl-tp-sl'), t('tpsl-not-set')],
    ]);
  });

  test('a strategy: its name, then the summary one segment per row', () => {
    const tplv = perpTpl();
    const rows = confirmTpslRows(tplv);
    expect(rows[0]).toEqual([t('tpsl-tp-sl'), 'swing']);
    // Same text as the one-line summary, just not truncated into one cell
    expect(rows.slice(1).map(([, v]) => v)).toEqual(
      describeTemplate(tplv).split(' · '),
    );
    expect(rows.slice(1).every(([label]) => label === '')).toBe(true);
  });

  test('the one-off strategy from the Custom dialog is named "Custom"', () => {
    expect(confirmTpslRows(perpTpl({ adhoc: true }))[0]).toEqual([
      t('tpsl-tp-sl'),
      t('order-custom'),
    ]);
  });

  test('per-side trigger prices use the order editors\' names (last price, not "market price")', () => {
    const s = describeTemplate(perpTpl());
    expect(s).toContain(labelOf({ source: 'last' }));
    expect(s).toContain(labelOf({ source: 'mark' }));
    expect(labelOf({ source: 'last' })).toBe(t('perp-last-price'));
  });
});
