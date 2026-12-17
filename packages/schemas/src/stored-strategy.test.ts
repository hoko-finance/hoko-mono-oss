import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { planStoredPerpStrategy } from './planners/rules';
import type { OptionTpslRule } from './rules-shape';
import {
  copyStoredOptionStrategy,
  normalizeRuleOffsets,
  optionStrategyHasAbsolutePrice,
  optionStrategyLegSources,
  optionStrategyOfRules,
  optionStrategyOfTemplateRow,
  planStoredOptionStrategy,
} from './stored-strategy';
import {
  isRetiredSingleLegStrategy,
  optionAdhocTemplateCreate,
  TPSL_LEGACY_FORMAT_RETIRED,
  type TpslRule,
  tpslRulesUpsert,
  tpslTemplateUpsert,
} from './tpsl-template';

/**
 * #1491 phase ④: the rule list is the only stored format. A body still in
 * the single-leg format is refused on write with one stable code, and read
 * back as an empty strategy — never planned, never thrown on.
 */

const LEG_TP: TpslRule = {
  triggerType: 'market_trigger',
  execution: 'market',
  value: '30',
};
const LEG_SL: TpslRule = {
  triggerType: 'market_trigger',
  triggerPriceSource: 'underlying',
  execution: 'market',
  value: '5',
};
/** What a row written before the phase ③ backfill holds */
const RETIRED = {
  takeProfit: LEG_TP,
  stopLoss: LEG_SL,
  breakevenAfterTp: false,
};
const AXIS = {
  optionType: 'call' as const,
  anchorPremium: '0.05',
  refPrices: { underlying: '90000' },
};

/** The one issue a retired body gets, if any */
function retiredIssues(r: {
  success: boolean;
  error?: { issues: readonly { params?: unknown; path: PropertyKey[] }[] };
}) {
  return (r.error?.issues ?? []).filter(
    (i) =>
      (i.params as { code?: string } | undefined)?.code ===
      TPSL_LEGACY_FORMAT_RETIRED,
  );
}

describe('write: a single-leg body is refused with one stable code', () => {
  const tpl = {
    name: 't',
    scope: 'option' as const,
    mode: 'all' as const,
    isDefault: false,
  };

  test('templates: legs, a lone breakeven switch, or legs next to a rule list', () => {
    for (const body of [
      { ...tpl, ...RETIRED },
      { ...tpl, takeProfit: LEG_TP, breakevenAfterTp: false },
      { ...tpl, stopLoss: LEG_SL, breakevenAfterTp: false },
      { ...tpl, scope: 'perp' as const, ...RETIRED },
      // The strategy-level switch without a rule list is the old format too
      { ...tpl, breakevenAfterTp: true },
      {
        ...tpl,
        ...RETIRED,
        optionRules: [
          {
            kind: 'fixed',
            side: 'tp',
            basis: 'change',
            value: '20',
            ratio: '100',
            exec: 'market',
          },
        ],
      },
    ]) {
      const r = tpslTemplateUpsert.safeParse(body);
      expect(r.success).toBe(false);
      // Exactly one issue, carrying the code: per-field checks of a retired
      // format would only bury it
      expect(r.error?.issues.length).toBe(1);
      expect(retiredIssues(r).length).toBe(1);
    }
  });

  test('custom rules and the option adhoc entry: the same code', () => {
    for (const schema of [tpslRulesUpsert, optionAdhocTemplateCreate]) {
      const r = schema.safeParse(RETIRED);
      expect(r.success).toBe(false);
      expect(retiredIssues(r).length).toBe(1);
    }
  });

  test('a body with no strategy at all is an ordinary validation failure', () => {
    const r = tpslTemplateUpsert.safeParse({ ...tpl, breakevenAfterTp: false });
    expect(r.success).toBe(false);
    expect(retiredIssues(r)).toEqual([]);
    const c = tpslRulesUpsert.safeParse({ breakevenAfterTp: false });
    expect(c.success).toBe(false);
    expect(retiredIssues(c)).toEqual([]);
  });

  test('rule lists are stored with canonical limit offsets', () => {
    expect(
      optionStrategyOfRules([
        {
          kind: 'fixed',
          side: 'tp',
          basis: 'change',
          value: '20',
          ratio: '100',
          exec: 'limit',
          offsetPct: '5.0',
          source: 'underlying',
        },
      ]),
    ).toEqual({
      breakevenAfterTp: false,
      optionRules: [
        {
          kind: 'fixed',
          side: 'tp',
          basis: 'change',
          value: '20',
          ratio: '100',
          exec: 'limit',
          offsetPct: '5',
          source: 'underlying',
        },
      ],
    });
    expect(
      normalizeRuleOffsets([
        {
          kind: 'fixed',
          side: 'tp',
          basis: 'change',
          value: '2',
          ratio: '100',
          exec: 'limit',
          offsetPct: '-0.50',
        },
      ])[0],
    ).toMatchObject({ offsetPct: '0.5' });
  });
});

describe('read: a retired body is an empty strategy', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  afterEach(() => warn.mockClear());
  // console is process-wide: bun runs every file in one process
  afterAll(() => warn.mockRestore());

  test('the predicate', () => {
    expect(isRetiredSingleLegStrategy(RETIRED)).toBe(true);
    expect(isRetiredSingleLegStrategy({ breakevenAfterTp: true })).toBe(true);
    expect(isRetiredSingleLegStrategy({ breakevenAfterTp: false })).toBe(false);
    // A rule list wins whatever else the row carries
    expect(
      isRetiredSingleLegStrategy({
        ...RETIRED,
        rules: [{ kind: 'breakeven', side: 'sl' }],
      }),
    ).toBe(false);
  });

  test('option helpers: no sources, nothing copied', () => {
    expect(optionStrategyLegSources(RETIRED)).toEqual({});
    expect(optionStrategyHasAbsolutePrice(RETIRED, 'takeProfit')).toBe(false);
    expect(copyStoredOptionStrategy(RETIRED)).toEqual({
      breakevenAfterTp: false,
    });
    expect(
      optionStrategyOfTemplateRow({ scope: 'option', rules: null, ...RETIRED }),
    ).toEqual({ breakevenAfterTp: false });
  });

  test('option planning: every requested leg skipped with the code, warned once when the row is named', () => {
    expect(
      planStoredOptionStrategy(RETIRED, AXIS, {
        legs: ['takeProfit', 'stopLoss'],
        ref: 'order o-1',
      }),
    ).toEqual({
      specs: [],
      skipped: [
        { leg: 'takeProfit', reason: TPSL_LEGACY_FORMAT_RETIRED },
        { leg: 'stopLoss', reason: TPSL_LEGACY_FORMAT_RETIRED },
      ],
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('order o-1');
    // No legs requested (the usual case: sources are empty) → nothing at all
    expect(planStoredOptionStrategy(RETIRED, AXIS, { legs: [] })).toEqual({
      specs: [],
      skipped: [],
    });
    // An empty body is not a retired one
    expect(
      planStoredOptionStrategy({ breakevenAfterTp: false }, AXIS, {
        legs: ['takeProfit'],
        ref: 'order o-2',
      }).skipped,
    ).toEqual([{ leg: 'takeProfit', reason: 'rule_missing' }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('perp planning: an empty plan, never a throw', () => {
    const market = {
      market: 'perp' as const,
      side: 'buy' as const,
      anchorPrice: '84000',
      tickSize: 0.1,
    };
    const planned = planStoredPerpStrategy(RETIRED, market, {
      ref: 'template t-1',
    });
    expect(planned).toMatchObject({ ok: true, specs: [], skipped: [] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('template t-1');
    // Without a ref (web previews) it stays quiet
    planStoredPerpStrategy(RETIRED, market);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('a rule list next to stray legs still plans from the list', () => {
    const planned = planStoredOptionStrategy(
      {
        ...RETIRED,
        optionRules: [
          {
            kind: 'fixed',
            side: 'tp',
            basis: 'change',
            value: '30',
            ratio: '100',
            exec: 'market',
          },
        ],
      },
      AXIS,
      { legs: ['takeProfit'] },
    );
    expect(planned.skipped).toEqual([]);
    expect(planned.specs.map((s) => s.kind)).toEqual(['tp']);
  });
});

describe('option rule list validation (#1491)', () => {
  const base = {
    name: 't',
    scope: 'option' as const,
    mode: 'all' as const,
    isDefault: false,
    breakevenAfterTp: false,
  };
  const tp = (over: Partial<OptionTpslRule> = {}): OptionTpslRule =>
    ({
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '20',
      ratio: '100',
      exec: 'market',
      ...over,
    }) as OptionTpslRule;
  const sl = (over: Partial<OptionTpslRule> = {}): OptionTpslRule =>
    ({
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '10',
      ratio: '100',
      exec: 'market',
      ...over,
    }) as OptionTpslRule;

  test('templates accept option rule lists, per-side sources included', () => {
    expect(
      tpslTemplateUpsert.safeParse({
        ...base,
        optionRules: [tp(), sl({ source: 'underlying' })],
      }).success,
    ).toBe(true);
  });

  test('the same verdicts as the single-leg twin', () => {
    const fails = (optionRules: OptionTpslRule[], extra = {}) =>
      tpslTemplateUpsert.safeParse({ ...base, optionRules, ...extra }).success;
    // Absolute prices: only for one specific order
    expect(fails([tp({ basis: 'price', value: '0.1' })])).toBe(false);
    expect(
      tpslRulesUpsert.safeParse({
        breakevenAfterTp: false,
        optionRules: [tp({ basis: 'price', value: '0.1' })],
      }).success,
    ).toBe(true);
    // One source per side
    expect(fails([tp(), tp({ value: '40', source: 'underlying' })])).toBe(
      false,
    );
    // A stop at ≥ 100% (the single-leg checkRule bound)
    expect(fails([sl({ value: '100' })])).toBe(false);
    // Breakeven on a cross-axis stop
    expect(
      fails([
        tp({ ratio: '50' }),
        sl({ source: 'underlying' }),
        { kind: 'breakeven', side: 'sl' },
      ]),
    ).toBe(false);
    // Breakeven with the TP closing everything (the shared blocker)
    expect(fails([tp(), sl(), { kind: 'breakeven', side: 'sl' }])).toBe(false);
    expect(
      fails([tp({ ratio: '50' }), sl(), { kind: 'breakeven', side: 'sl' }]),
    ).toBe(true);
    // Never together with the single legs (the retired format) or on a perp
    // template
    expect(
      fails([tp()], {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '5',
        },
      }),
    ).toBe(false);
    expect(fails([tp()], { scope: 'perp' })).toBe(false);
  });
});
