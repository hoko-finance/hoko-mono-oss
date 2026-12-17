import { describe, expect, test } from 'bun:test';
import {
  lowerOptionRules,
  lowerPerpRules,
  planPerpLegs,
} from './planners/legs-testkit';
import { perpRulesCover, sortPerpRulesByDistance } from './rules-check';
import type { PerpTpslRule } from './rules-schema';
import {
  type PerpRulesLowerReason,
  perpRulesAtSizing,
  perpRulesNeedLeverage,
} from './rules-shape';
import {
  deriveTemplateFlags,
  PERP_RULES_LOWER_REASON_MESSAGE,
  tpslTemplateUpsert,
} from './tpsl-template';

/**
 * Server-side validation of the rule-list format (option 2b): the form blocks
 * first, but the API can be called directly — this guards the combinations
 * of the "schema lets it through → silently ineffective downstream" kind.
 */

const base = {
  name: '波段 40/30/30',
  scope: 'perp',
  mode: 'all',
  breakevenAfterTp: false,
  isDefault: false,
  triggerPriceType: 'last',
} as const;

const fixed = (
  side: 'tp' | 'sl',
  value: string,
  ratio: string,
  over: Record<string, unknown> = {},
) => ({
  kind: 'fixed',
  side,
  basis: 'change',
  value,
  ratio,
  exec: 'market',
  ...over,
});
const trailing = (
  side: 'tp' | 'sl',
  act: string,
  cb: string,
  over: Record<string, unknown> = {},
) => ({
  kind: 'trailing',
  side,
  actBasis: 'change',
  act,
  cbMode: 'ratio',
  cb,
  ratio: '100',
  ...over,
});
const breakeven = { kind: 'breakeven', side: 'sl' } as const;

function reject(input: unknown): string {
  const r = tpslTemplateUpsert.safeParse(input);
  if (r.success) throw new Error('expected validation to fail');
  return r.error.issues[0]?.message ?? '';
}
function accept(input: unknown) {
  const r = tpslTemplateUpsert.safeParse(input);
  if (!r.success)
    throw new Error(`expected pass, got: ${r.error.issues[0]?.message}`);
  return r.data;
}

describe('rule list: the only format (single legs retired, #1491 phase ④)', () => {
  test('staged TP + trailing fallback + SL + breakeven: valid', () => {
    const tpl = accept({
      ...base,
      rules: [
        fixed('tp', '30', '50'),
        fixed('tp', '60', '30'),
        trailing('tp', '80', '5', { ratio: '20' }),
        fixed('sl', '10', '100'),
        breakeven,
      ],
    });
    expect(tpl.rules?.length).toBe(5);
  });
  test('perp only', () => {
    expect(
      reject({ ...base, scope: 'option', rules: [fixed('tp', '30', '100')] }),
    ).toContain('永续');
  });
  test('cannot be submitted together with takeProfit / stopLoss: the retired format', () => {
    expect(
      reject({
        ...base,
        rules: [fixed('tp', '30', '100')],
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '5',
        },
      }),
    ).toContain('单腿止盈止损格式已停用');
  });
  test('breakeven is a rule, not a strategy-level toggle', () => {
    expect(
      reject({
        ...base,
        breakevenAfterTp: true,
        rules: [fixed('tp', '30', '100')],
      }),
    ).toContain('保本');
  });
  test('trigger price type is required with a rule list; a type without one is still no strategy', () => {
    const { triggerPriceType: _drop, ...noTrigger } = base;
    expect(
      reject({ ...noTrigger, rules: [fixed('tp', '30', '100')] }),
    ).toContain('触发价类型');
    expect(reject({ ...base })).toContain('至少');
  });
  test('at least one rule', () => {
    expect(reject({ ...base, rules: [] })).toContain('至少');
  });
});

describe('rule list: cross-rule invariants', () => {
  test('SL-side trailing needs no activation condition (#698, tracks from entry); TP-side trailing without one is rejected', () => {
    const { act: _sl, ...slNoAct } = trailing('sl', '1', '2');
    accept({ ...base, rules: [slNoAct] });
    // Leftovers in existing templates are accepted too (ignored on read,
    // executed by the new semantics)
    accept({ ...base, rules: [trailing('sl', '3', '2')] });
    const { act: _tp, ...tpNoAct } = trailing('tp', '1', '2');
    expect(reject({ ...base, rules: [tpNoAct] })).toBe(
      '移动止盈需填写激活条件',
    );
  });
  /**
   * #695: perp same-side totals > 100 pass, first come first served (the
   * executor caps at the group's remainder). This used to assert rejection.
   */
  test('same-side cumulative close > 100% allowed (first come first served, #695)', () => {
    accept({
      ...base,
      rules: [fixed('tp', '30', '60'), fixed('tp', '60', '50')],
    });
    accept({
      ...base,
      rules: [
        fixed('tp', '1', '90'),
        trailing('tp', '1.5', '0.5', { ratio: '100' }),
      ],
    });
  });
  test('TP-side cumulative < 100% is only a hint, not blocked (the remainder has no TP but stays SL-protected)', () => {
    accept({ ...base, rules: [fixed('tp', '30', '40')] });
    accept({
      ...base,
      rules: [
        fixed('tp', '1.5', '5'),
        trailing('tp', '2', '1.5', { ratio: '25' }),
        fixed('sl', '1', '100'),
      ],
    });
  });
  test('SL-side cumulative < 100% allowed (#255); > 100% allowed as well (#695, first come first served)', () => {
    accept({ ...base, rules: [fixed('sl', '3', '50')] });
    accept({
      ...base,
      rules: [
        fixed('tp', '1.5', '50'),
        fixed('sl', '1', '50'),
        fixed('sl', '2', '30'),
      ],
    });
    accept({
      ...base,
      rules: [fixed('sl', '3', '60'), fixed('sl', '6', '60')],
    });
    accept({
      ...base,
      rules: [fixed('sl', '3', '50'), fixed('sl', '6', '50')],
    });
    accept({ ...base, rules: [fixed('tp', '30', '40')] });
  });
  test('SL fixed pct ≥100% (non-pnl basis) rejected; pnl basis not subject to this', () => {
    expect(reject({ ...base, rules: [fixed('sl', '100', '100')] })).toContain(
      '小于 100%',
    );
    accept({ ...base, rules: [fixed('sl', '500', '100', { basis: 'pnl' })] });
  });
  test('ratio callback in (0, 100), the same bound as protection sets / standalone trailing; price-distance callback has no upper bound (#981)', () => {
    expect(reject({ ...base, rules: [trailing('tp', '20', '100')] })).toBe(
      '回调幅度需大于 0 且小于 100%',
    );
    // The two values previously rejected under 0.1%–30% now both pass
    accept({ ...base, rules: [trailing('tp', '20', '0.09')] });
    accept({ ...base, rules: [trailing('tp', '20', '50')] });
    accept({
      ...base,
      rules: [trailing('tp', '20', '500', { cbMode: 'spread' })],
    });
  });
  test('breakeven D3: TP closing all at once rejected, one closing 50% allowed; at most one (#974)', () => {
    expect(
      reject({
        ...base,
        rules: [fixed('tp', '30', '100'), fixed('sl', '10', '100'), breakeven],
      }),
    ).toContain('止盈会一次平完');
    accept({
      ...base,
      rules: [fixed('tp', '30', '50'), fixed('sl', '10', '100'), breakeven],
    });
    expect(
      reject({
        ...base,
        rules: [
          fixed('tp', '30', '50'),
          fixed('tp', '60', '50'),
          breakeven,
          breakeven,
        ],
      }),
    ).toContain('最多一条');
  });
  test('breakeven can only be on the SL side', () => {
    expect(
      tpslTemplateUpsert.safeParse({
        ...base,
        rules: [
          fixed('tp', '30', '50'),
          fixed('tp', '60', '50'),
          { kind: 'breakeven', side: 'tp' },
        ],
      }).success,
    ).toBe(false);
  });
  test('limit offset allowed only with limit execution', () => {
    expect(
      reject({
        ...base,
        rules: [fixed('tp', '30', '100', { offsetPct: '1' })],
      }),
    ).toContain('限价');
    accept({
      ...base,
      rules: [fixed('tp', '30', '100', { exec: 'limit', offsetPct: '1' })],
    });
  });
  test('per-side rule limit of 10', () => {
    const rules = Array.from({ length: 11 }, (_, i) =>
      fixed('tp', String(i + 1), '9'),
    );
    expect(reject({ ...base, rules })).toContain('最多');
  });
});

describe('derived: coverage / flags / ordering', () => {
  const rules = [
    fixed('tp', '60', '30'),
    fixed('tp', '30', '50'),
    trailing('tp', '80', '5', { ratio: '20' }),
    fixed('sl', '10', '100'),
    breakeven,
  ] as PerpTpslRule[];
  test('cumulative close excludes breakeven', () => {
    expect(perpRulesCover(rules, 'tp')).toBe(100);
    expect(perpRulesCover(rules, 'sl')).toBe(100);
  });
  test('deriveTemplateFlags: ≥2 fixed rules on one side means staged, any trailing means trailing', () => {
    expect(deriveTemplateFlags({ rules })).toEqual({
      trailingStop: true,
      laddered: true,
    });
    expect(
      deriveTemplateFlags({
        rules: [fixed('sl', '10', '100')] as PerpTpslRule[],
      }),
    ).toEqual({
      trailingStop: false,
      laddered: false,
    });
  });
  test('sorted by trigger distance, breakeven last', () => {
    expect(
      sortPerpRulesByDistance(rules).map((r) =>
        r.kind === 'breakeven' ? 'be' : r.kind === 'trailing' ? r.act : r.value,
      ),
    ).toEqual(['10', '30', '60', '80', 'be']);
  });
});

describe('lowering: rule list → single-leg execution shape', () => {
  const lower = (
    rules: unknown[],
    triggerPriceType: 'last' | 'mark' | 'index' = 'mark',
  ) => lowerPerpRules({ rules: rules as PerpTpslRule[], triggerPriceType });

  test('single-stage TP + single-stage SL (each closing 100%) → market single stage, trigger source passed through', () => {
    const r = lower(
      [
        fixed('tp', '5', '100'),
        fixed('sl', '3', '100', { exec: 'limit', offsetPct: '0.5' }),
      ],
      'last',
    );
    expect(r).toEqual({
      ok: true,
      triggerSource: 'last',
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '5',
        },
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'limit',
          value: '3',
          limitOffset: '0.5',
        },
        breakevenAfterTp: false,
      },
    });
  });
  test('multiple fixed rules on one side → staged (sorted by pct); breakeven → breakevenAfterTp', () => {
    const r = lower([
      fixed('tp', '4', '50'),
      fixed('tp', '2', '50'),
      fixed('sl', '3', '100'),
      breakeven,
    ]);
    expect(r.ok && r.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [
        { value: '2', ratio: '50' },
        { value: '4', ratio: '50' },
      ],
    });
    expect(r.ok && r.rules.breakevenAfterTp).toBe(true);
  });
  test('one trailing (closing 100%) → trailing', () => {
    const r = lower([trailing('tp', '3', '1')]);
    expect(r.ok && r.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'trailing',
      value: '3',
      trailingOffset: '1',
    });
  });
  test('SL-side trailing tracks from entry (#698): no activation pct; leftovers in stored templates are dropped too', () => {
    const expected = {
      triggerType: 'market_trigger',
      execution: 'trailing',
      trailingOffset: '1',
    } as const;
    const legacy = lower([trailing('sl', '3', '1')]);
    expect(legacy.ok && legacy.rules.stopLoss).toEqual(expected);
    const { act: _drop, ...noAct } = trailing('sl', '3', '1');
    const fresh = lower([noAct]);
    expect(fresh.ok && fresh.rules.stopLoss).toEqual(expected);
    // A leftover activation basis that isn't change % isn't blocked either: it
    // takes no effect at all
    const roi = lower([trailing('sl', '3', '1', { actBasis: 'roi' })]);
    expect(roi.ok && roi.rules.stopLoss).toEqual(expected);
  });
  test.each([
    [
      '盈亏额口径不带名义价值（形状没问题，只是此处没有数量可用，#927）',
      [fixed('tp', '30', '100', { basis: 'pnl' })],
      'sizing_required',
    ],
    [
      '收益率口径不带杠杆（形状没问题，只是此处没有杠杆可用，#924）',
      [fixed('tp', '30', '100', { basis: 'roi' })],
      'sizing_required',
    ],
    [
      '多条移动',
      [
        trailing('tp', '3', '1', { ratio: '50' }),
        trailing('tp', '6', '1', { ratio: '50' }),
      ],
      'multiple_trailing',
    ],
    [
      '止损侧分批带限价（止盈侧放行，#696）',
      [fixed('sl', '3', '50', { exec: 'limit' }), fixed('sl', '6', '50')],
      'staged_limit_unsupported',
    ],
    [
      '分批幅度重复',
      [fixed('tp', '3', '50'), fixed('tp', '3', '50')],
      'duplicate_trigger',
    ],
  ] as [string, unknown[], PerpRulesLowerReason][])(
    '%s → rejected',
    (_name, rules, reason) => {
      expect(lower(rules)).toEqual({ ok: false, reason });
    },
  );
  /**
   * #695: perp same-side totals > 100 pass, lowered to staged with ratios as
   * is (first come first served, capped by the executor at the group's
   * remainder); options the same since #729. Both sides used to assert
   * partial_ratio.
   */
  test('same-side total > 100: perps and options both lower to staged with stage ratios unchanged', () => {
    for (const side of ['tp', 'sl'] as const) {
      const r = lower([fixed(side, '3', '60'), fixed(side, '6', '60')]);
      const leg = r.ok
        ? side === 'tp'
          ? r.rules.takeProfit
          : r.rules.stopLoss
        : undefined;
      expect(leg?.execution).toBe('staged');
      expect(leg?.stages?.map((s) => s.ratio)).toEqual(['60', '60']);
      const o = lowerOptionRules({
        rules: [fixed(side, '3', '60'), fixed(side, '6', '60')] as never,
        triggerPriceSource: 'premium',
      });
      const oLeg = o.ok
        ? side === 'tp'
          ? o.rules.takeProfit
          : o.rules.stopLoss
        : undefined;
      expect(oLeg?.execution).toBe('staged');
      expect(oLeg?.stages?.map((s) => s.ratio)).toEqual(['60', '60']);
    }
  });
  /**
   * #710: perp trailing SL (tracking from entry) supports breakeven too;
   * options the same since #735. Both products used to assert
   * breakeven_without_sl.
   */
  test('breakeven with trailing SL: allowed for both perps and options (SL leg trailing + breakevenAfterTp)', () => {
    const rules = [
      fixed('tp', '3', '50'),
      fixed('tp', '6', '50'),
      trailing('sl', '2', '1'),
      breakeven,
    ];
    const r = lower(rules);
    expect(r.ok && r.rules.breakevenAfterTp).toBe(true);
    expect(r.ok && r.rules.stopLoss?.execution).toBe('trailing');
    const o = lowerOptionRules({
      rules: rules as never,
      triggerPriceSource: 'premium',
    });
    expect(o.ok && o.rules.breakevenAfterTp).toBe(true);
    expect(o.ok && o.rules.stopLoss?.execution).toBe('trailing');
    // SL on a cross-contract source is still rejected: its trigger price is a
    // USD level, not comparable with the premium breakeven price
    expect(
      lowerOptionRules({
        rules: rules as never,
        triggerPriceSource: 'underlying',
      }),
    ).toEqual({ ok: false, reason: 'breakeven_requires_premium' });
  });
  /**
   * #1645: breakeven needs no stop of the user's. With none, the planner's
   * breakeven backstop is the whole breakeven stop (it used to be refused
   * breakeven_without_sl on both products).
   */
  test('breakeven with no SL rule: lowered with breakevenAfterTp and no stop leg, perps and options', () => {
    const rules = [fixed('tp', '3', '50'), fixed('tp', '6', '50'), breakeven];
    const r = lower(rules);
    expect(r.ok && r.rules.breakevenAfterTp).toBe(true);
    expect(r.ok && r.rules.stopLoss).toBeUndefined();
    const o = lowerOptionRules({
      rules: rules as never,
      triggerPriceSource: 'premium',
    });
    expect(o.ok && o.rules.breakevenAfterTp).toBe(true);
    expect(o.ok && o.rules.stopLoss).toBeUndefined();
  });
  test('more than 6 staged stages → rejected', () => {
    const rules = Array.from({ length: 7 }, (_, i) =>
      fixed('tp', String(i + 1), i === 6 ? '16' : '14'),
    );
    expect(lower(rules)).toEqual({ ok: false, reason: 'too_many_stages' });
  });
  /**
   * Index price used to be rejected wholesale on shapes that "must go to
   * platform legs" (index_requires_native): engine had no index price feed
   * then. After subscribing to index-tickers + monitor's perpIndexPrice, the
   * carrier no longer limits selectable sources — both shapes must pass, with
   * triggerSource carried through as is (folding back to mark would move the
   * protection line onto another price track).
   */
  test('index price trigger: single stage and staged both allowed, source carried through unchanged', () => {
    expect(lower([fixed('tp', '5', '100')], 'index')).toMatchObject({
      ok: true,
      triggerSource: 'index',
    });
    expect(
      lower([fixed('tp', '2', '50'), fixed('tp', '4', '50')], 'index'),
    ).toMatchObject({ ok: true, triggerSource: 'index' });
  });
});

/**
 * #993: SL-side "fixed + trailing" — a fixed SL guards the bulk, a trailing
 * SL follows the rise. Lowered to SL-side staged + trailingTail (same shape
 * as the TP-side trailing tail), with the planner producing one fixed SL leg
 * per stage and one tail trailing SL leg tracking from entry, all carrying
 * the breakeven flag (engine's applyBreakeven per leg: moves the line for
 * fixed, writes the floor for trailing). The option SL side is still
 * mixed_kinds.
 */
describe('lowering + planning: SL-side fixed + trailing (#993)', () => {
  const rules = [
    fixed('tp', '3', '50'),
    fixed('sl', '3', '50'),
    trailing('sl', '6', '2', { ratio: '50' }),
    breakeven,
  ];
  test('lowers to one staged stage + trailing tail; the tail has no activation pct (tracks from entry)', () => {
    const r = lowerPerpRules({
      rules: rules as PerpTpslRule[],
      triggerPriceType: 'mark',
    });
    expect(r.ok && r.rules).toEqual({
      takeProfit: {
        triggerType: 'market_trigger',
        execution: 'staged',
        stages: [{ value: '3', ratio: '50' }],
      },
      stopLoss: {
        triggerType: 'market_trigger',
        execution: 'staged',
        stages: [{ value: '3', ratio: '50' }],
        trailingTail: { value: '', trailingOffset: '2', ratio: '50' },
      },
      breakevenAfterTp: true,
    });
  });
  test('plans two sl legs: fixed stageIndex 0, trailing stageIndex 1, each with breakeven', () => {
    const r = lowerPerpRules({
      rules: rules as PerpTpslRule[],
      triggerPriceType: 'mark',
    });
    if (!r.ok) throw new Error(r.reason);
    const out = planPerpLegs({
      rules: r.rules,
      side: 'buy',
      anchorPrice: '100',
      tickSize: 0.1,
      triggerSource: 'mark',
    });
    expect(out.skipped).toEqual([]);
    const sl = out.specs.filter((x) => x.kind === 'sl');
    expect(sl).toHaveLength(2);
    expect(sl[0]).toMatchObject({
      trigger: { price: '97', direction: 'fallsTo' },
      ratioPct: '50',
      stageIndex: 0,
      breakevenAfterTp: true,
    });
    expect(sl[0]?.trailing).toBeUndefined();
    expect(sl[1]).toMatchObject({
      ratioPct: '50',
      stageIndex: 1,
      breakevenAfterTp: true,
      trailing: {
        activationPrice: '100',
        callbackPct: '2',
        hardStopPrice: '98',
      },
    });
  });
  test('breakeven unchecked: neither SL carries the breakeven flag', () => {
    const r = lowerPerpRules({
      rules: rules.filter((x) => x !== breakeven) as PerpTpslRule[],
      triggerPriceType: 'mark',
    });
    if (!r.ok) throw new Error(r.reason);
    const out = planPerpLegs({
      rules: r.rules,
      side: 'sell',
      anchorPrice: '100',
      tickSize: 0.1,
    });
    const sl = out.specs.filter((x) => x.kind === 'sl');
    expect(sl).toHaveLength(2);
    expect(sl.every((x) => !('breakevenAfterTp' in x))).toBe(true);
    // Short: the fixed SL is above, and the trailing hard stop line is above
    // too
    expect(sl[0]?.trigger?.price).toBe('103');
    expect(sl[1]?.trailing?.hardStopPrice).toBe('102');
  });
  test('total > 100 allowed (first come first served, #695); SL stage with limit still rejected; options still mixed_kinds', () => {
    const over = lowerPerpRules({
      rules: [
        fixed('sl', '3', '100'),
        trailing('sl', '6', '2', { ratio: '100' }),
      ] as PerpTpslRule[],
    });
    expect(over.ok && over.rules.stopLoss?.trailingTail?.ratio).toBe('100');
    expect(
      lowerPerpRules({
        rules: [
          fixed('sl', '3', '50', { exec: 'limit' }),
          trailing('sl', '6', '2', { ratio: '50' }),
        ] as PerpTpslRule[],
      }),
    ).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
    expect(
      lowerOptionRules({
        rules: [
          fixed('sl', '30', '50'),
          trailing('sl', '6', '20', { ratio: '50' }),
        ] as PerpTpslRule[],
        triggerPriceSource: 'premium',
      }),
    ).toEqual({ ok: false, reason: 'mixed_kinds' });
  });
});

/**
 * TP-side "fixed staged + trailing tail" (internal plan "Perp Tpsl Fixed +
 * Trailing Tail Plan"): "bank a small part first, trail the rest with a
 * trailing TP". Lowered to staged with trailingTail; fixed stages + the tail
 * ratio must total = 100. The SL-side same shape is allowed in the next group
 * (#993).
 */
describe('lowering: TP-side fixed staged + trailing tail', () => {
  const lower = (
    rules: unknown[],
    triggerPriceType: 'last' | 'mark' | 'index' = 'mark',
  ) => lowerPerpRules({ rules: rules as PerpTpslRule[], triggerPriceType });

  test('fixed 5% + trailing 95% → staged + trailingTail; stages contain only the fixed stage', () => {
    const r = lower([
      trailing('tp', '2', '1.5', { ratio: '95' }),
      fixed('tp', '1.5', '5'),
      fixed('sl', '1', '100'),
    ]);
    expect(r.ok && r.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '1.5', ratio: '5' }],
      trailingTail: { value: '2', trailingOffset: '1.5', ratio: '95' },
    });
    expect(r.ok && r.rules.stopLoss?.execution).toBe('market');
  });
  test('multiple fixed stages + tail: fixed stages sorted by pct, the tail stays out of stages', () => {
    const r = lower([
      fixed('tp', '6', '30'),
      trailing('tp', '8', '2', { ratio: '20' }),
      fixed('tp', '3', '50'),
    ]);
    expect(r.ok && r.rules.takeProfit?.stages).toEqual([
      { value: '3', ratio: '50' },
      { value: '6', ratio: '30' },
    ]);
    expect(r.ok && r.rules.takeProfit?.trailingTail?.ratio).toBe('20');
  });
  test('total < 100 including the tail allowed: 5% + 25% (the one in the user screenshot) → one staged stage + tail 25', () => {
    const r = lower([
      fixed('tp', '1.5', '5'),
      trailing('tp', '2', '1.5', { ratio: '25' }),
      fixed('sl', '1', '100'),
    ]);
    expect(r.ok && r.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '1.5', ratio: '5' }],
      trailingTail: { value: '2', trailingOffset: '1.5', ratio: '25' },
    });
    expect(r.ok && r.rules.stopLoss?.execution).toBe('market');
  });
  /**
   * #695: totals > 100 with the tail counted pass, ratios as is (first come
   * first served, capped by the executor). "Fixed 90% + tail 100%" is the
   * user's original picture: close 90% first, exit the rest by trailing; if
   * trailing triggers first, close everything.
   */
  test('total > 100 including the tail allowed: fixed 90% + tail 100%, ratios unchanged', () => {
    const r = lower([
      fixed('tp', '1', '90'),
      trailing('tp', '1.5', '0.5', { ratio: '100' }),
    ]);
    expect(r.ok && r.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '1', ratio: '90' }],
      trailingTail: { value: '1.5', trailingOffset: '0.5', ratio: '100' },
    });
  });
  test('two trailing TPs → multiple_trailing (only one tail allowed)', () => {
    expect(
      lower([
        fixed('tp', '3', '50'),
        trailing('tp', '5', '1', { ratio: '25' }),
        trailing('tp', '8', '1', { ratio: '25' }),
      ]),
    ).toEqual({ ok: false, reason: 'multiple_trailing' });
  });
  test('tail leg: ROE activation needs leverage; price-distance callback becomes callbackAbs (#928)', () => {
    expect(
      lower([
        fixed('tp', '3', '50'),
        trailing('tp', '5', '1', { ratio: '50', actBasis: 'roi' }),
      ]),
    ).toEqual({ ok: false, reason: 'sizing_required' });
    const r = lower([
      fixed('tp', '3', '50'),
      trailing('tp', '5', '300', { ratio: '50', cbMode: 'spread' }),
    ]);
    expect(r.ok && r.rules.takeProfit?.trailingTail).toEqual({
      value: '5',
      callbackAbs: '300',
      ratio: '50',
    });
  });
  test('existing constraints on fixed stages still apply: duplicate pct / more than 6 stages; limit stages allowed (#696)', () => {
    const tail = trailing('tp', '9', '1', { ratio: '10' });
    const limited = lower([
      fixed('tp', '3', '90', { exec: 'limit', offsetPct: '0.2' }),
      tail,
    ]);
    expect(limited.ok && limited.rules.takeProfit?.stages).toEqual([
      { value: '3', ratio: '90', execution: 'limit', limitOffset: '0.2' },
    ]);
    // The tail leg is always market: it has no execution field
    expect(limited.ok && limited.rules.takeProfit?.trailingTail).toEqual({
      value: '9',
      trailingOffset: '1',
      ratio: '10',
    });
    expect(
      lower([fixed('tp', '3', '45'), fixed('tp', '3', '45'), tail]),
    ).toEqual({ ok: false, reason: 'duplicate_trigger' });
    const seven = Array.from({ length: 7 }, (_, i) =>
      fixed('tp', String(i + 1), i === 6 ? '12' : '13'),
    );
    expect(
      lower([...seven, trailing('tp', '9', '1', { ratio: '10' })]),
    ).toEqual({
      ok: false,
      reason: 'too_many_stages',
    });
  });
  test('this shape is always platform: index trigger source still allowed (engine can already evaluate the index price)', () => {
    expect(
      lower(
        [fixed('tp', '3', '50'), trailing('tp', '5', '1', { ratio: '50' })],
        'index',
      ),
    ).toMatchObject({ ok: true, triggerSource: 'index' });
  });
  test('with breakeven + fixed SL: valid, breakevenAfterTp=true', () => {
    const r = lower([
      fixed('tp', '1.5', '5'),
      trailing('tp', '2', '1.5', { ratio: '95' }),
      fixed('sl', '1', '100'),
      breakeven,
    ]);
    expect(r.ok && r.rules.breakevenAfterTp).toBe(true);
    expect(r.ok && r.rules.takeProfit?.trailingTail).toBeDefined();
  });
  test('a lone trailing rule may close less than full size (#929): lowering carries trailingRatio, same on both sides', () => {
    const tp = lower([trailing('tp', '3', '1', { ratio: '50' })]);
    expect(tp.ok && tp.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'trailing',
      value: '3',
      trailingOffset: '1',
      trailingRatio: '50',
    });
    const sl = lower([trailing('sl', '3', '1', { ratio: '50' })]);
    expect(sl.ok && sl.rules.stopLoss).toEqual({
      triggerType: 'market_trigger',
      execution: 'trailing',
      trailingOffset: '1',
      trailingRatio: '50',
    });
    // Closing a full 100% carries no such field: the shape is byte-identical
    // to before #929
    const whole = lower([trailing('tp', '3', '1')]);
    expect(whole.ok && whole.rules.takeProfit?.trailingRatio).toBeUndefined();
  });
  test('options still require a single trailing rule to close the full 100% (the option planner does not know trailingRatio)', () => {
    expect(
      lowerOptionRules({
        rules: [trailing('tp', '3', '1', { ratio: '50' })] as PerpTpslRule[],
        triggerPriceSource: 'premium',
      }),
    ).toEqual({ ok: false, reason: 'partial_ratio' });
  });
});

/**
 * TP-side totals < 100% (product decision 2026-09-15): the remainder has no
 * TP and stays on the position still protected by the SL. Ratios are
 * independent slices per leg; engine's staged reaping checks "same-group TP
 * actual fills ≥ basis", which an under-full total never reaches for the SL
 * — exactly the desired result. The SL side and both option sides are still
 * always = 100%.
 */
describe('lowering: TP-side total < 100%', () => {
  const lower = (
    rules: unknown[],
    triggerPriceType: 'last' | 'mark' | 'index' = 'mark',
  ) => lowerPerpRules({ rules: rules as PerpTpslRule[], triggerPriceType });

  test('single fixed 50% → one-stage staged (the single-stage shape has no ratio field, so the carrier becomes platform)', () => {
    const r = lower([fixed('tp', '3', '50'), fixed('sl', '2', '100')]);
    expect(r).toEqual({
      ok: true,
      triggerSource: 'mark',
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [{ value: '3', ratio: '50' }],
        },
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '2',
        },
        breakevenAfterTp: false,
      },
    });
  });
  test('single fixed 100% is still a market / limit single stage (native carrier unaffected)', () => {
    expect(lower([fixed('tp', '3', '100')])).toMatchObject({
      ok: true,
      rules: { takeProfit: { execution: 'market', value: '3' } },
    });
    expect(
      lower([fixed('tp', '3', '100', { exec: 'limit', offsetPct: '0.5' })]),
    ).toMatchObject({
      ok: true,
      rules: {
        takeProfit: { execution: 'limit', value: '3', limitOffset: '0.5' },
      },
    });
  });
  /**
   * #696: a single TP-side fixed rule not closing the full 100% (lowered to
   * one-stage staged) may be limit; the SL side is still rejected. Both sides
   * used to assert staged_limit_unsupported.
   */
  test('single fixed < 100% goes staged: TP may be limit, SL limit still rejected', () => {
    const tp = lower([fixed('tp', '3', '50', { exec: 'limit' })]);
    expect(tp.ok && tp.rules.takeProfit?.stages).toEqual([
      { value: '3', ratio: '50', execution: 'limit' },
    ]);
    expect(lower([fixed('sl', '3', '50', { exec: 'limit' })])).toEqual({
      ok: false,
      reason: 'staged_limit_unsupported',
    });
    // Options the same (#730): TP staged stages may be limit, SL still
    // rejected
    const o = lowerOptionRules({
      rules: [
        fixed('tp', '3', '50', { exec: 'limit' }),
        fixed('tp', '6', '50'),
      ] as never,
      triggerPriceSource: 'premium',
    });
    expect(o.ok && o.rules.takeProfit?.stages).toEqual([
      { value: '3', ratio: '50', execution: 'limit' },
      { value: '6', ratio: '50' },
    ]);
    expect(
      lowerOptionRules({
        rules: [fixed('sl', '3', '50', { exec: 'limit' })] as never,
        triggerPriceSource: 'premium',
      }),
    ).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
  });
  test('multiple fixed rules totaling < 100% → staged as usual (each rule is a stage)', () => {
    const r = lower([fixed('tp', '6', '30'), fixed('tp', '3', '40')]);
    expect(r.ok && r.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [
        { value: '3', ratio: '40' },
        { value: '6', ratio: '30' },
      ],
    });
  });
  test('a one-stage staged is always platform: index trigger source still allowed', () => {
    expect(lower([fixed('tp', '3', '50')], 'index')).toMatchObject({
      ok: true,
      triggerSource: 'index',
    });
  });
  test('TP < 100 with breakeven + fixed SL: valid (breakeven still needs ≥2 TP batches, guarded by zod)', () => {
    const r = lower([
      fixed('tp', '1.5', '5'),
      trailing('tp', '2', '1.5', { ratio: '25' }),
      fixed('sl', '1', '100'),
      breakeven,
    ]);
    expect(r.ok && r.rules.breakevenAfterTp).toBe(true);
  });
  /**
   * SL-side totals < 100 (Discussion #255, 2026-09-19): allowed like the TP
   * side; the remainder has no SL line, bound only by TP rules. A single
   * under-full rule lowers to one-stage staged (carrier moves from native to
   * platform).
   */
  test('SL-side single 50 → one staged stage; staged 40+40 → two staged stages', () => {
    const one = lower([fixed('tp', '3', '100'), fixed('sl', '2', '50')]);
    expect(one.ok && one.rules.stopLoss).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '2', ratio: '50' }],
    });
    const two = lower([fixed('sl', '2', '40'), fixed('sl', '4', '40')]);
    expect(two.ok && two.rules.stopLoss?.stages).toEqual([
      { value: '2', ratio: '40' },
      { value: '4', ratio: '40' },
    ]);
  });
  test('SL-side single 50 limit → staged_limit_unsupported (a one-stage staged can only be market)', () => {
    expect(lower([fixed('sl', '2', '50', { exec: 'limit' })])).toEqual({
      ok: false,
      reason: 'staged_limit_unsupported',
    });
  });
  test('the user config "1P SL close 50 / 1.5P close 50 / 2P trailing / breakeven": valid and carries breakeven', () => {
    const r = lower([
      fixed('tp', '1.5', '50'),
      trailing('tp', '2', '1', { ratio: '50' }),
      fixed('sl', '1', '50'),
      breakeven,
    ]);
    expect(r.ok && r.rules.breakevenAfterTp).toBe(true);
    expect(r.ok && r.rules.stopLoss?.execution).toBe('staged');
    expect(r.ok && r.rules.takeProfit?.trailingTail?.ratio).toBe('50');
  });
});

describe('lowering: ROE basis converted with the order leverage (#924)', () => {
  const lower = (rules: unknown[], leverage?: number) =>
    lowerPerpRules({
      rules: rules as PerpTpslRule[],
      triggerPriceType: 'mark',
      leverage,
    });

  test('the screenshot one: SL -5% ROE · limit · close 100%, 10x → price change 0.5%', () => {
    const r = lower(
      [fixed('sl', '5', '100', { basis: 'roi', exec: 'limit' })],
      10,
    );
    expect(r.ok && r.rules.stopLoss).toEqual({
      triggerType: 'market_trigger',
      execution: 'limit',
      value: '0.5',
    });
  });
  test('staged TP: each stage converted individually, stage order unchanged', () => {
    const r = lower(
      [
        fixed('tp', '50', '50', { basis: 'roi' }),
        fixed('tp', '100', '50', { basis: 'roi' }),
      ],
      20,
    );
    expect(r.ok && r.rules.takeProfit?.stages).toEqual([
      { value: '2.5', ratio: '50' },
      { value: '5', ratio: '50' },
    ]);
  });
  test('trailing TP: activation pct converted, callback (price ratio) untouched', () => {
    const r = lower([trailing('tp', '30', '1', { actBasis: 'roi' })], 10);
    expect(r.ok && r.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'trailing',
      value: '3',
      trailingOffset: '1',
    });
  });
  test('trailing tail activation pct converted too', () => {
    const r = lower(
      [
        fixed('tp', '20', '50', { basis: 'roi' }),
        trailing('tp', '40', '0.5', { ratio: '50', actBasis: 'roi' }),
      ],
      4,
    );
    expect(r.ok && r.rules.takeProfit?.trailingTail).toEqual({
      value: '10',
      trailingOffset: '0.5',
      ratio: '50',
    });
  });
  test('small ROE under high leverage is not rounded to 0', () => {
    const r = lower([fixed('sl', '0.01', '100', { basis: 'roi' })], 125);
    expect(r.ok && r.rules.stopLoss?.value).toBe('0.00008');
  });
  test('price change and ROE mixed: allowed even if they land on the same price after conversion (duplicates checked only in the original basis, #926)', () => {
    // At 10x roi 20 = change 2: two stages at the same price, equivalent to
    // one stage with merged ratios; rejecting it would make this storable
    // strategy unplaceable at 10x
    const same = lower(
      [fixed('tp', '2', '50'), fixed('tp', '20', '50', { basis: 'roi' })],
      10,
    );
    expect(same.ok && same.rules.takeProfit?.stages).toEqual([
      { value: '2', ratio: '50' },
      { value: '2', ratio: '50' },
    ]);
    // At 5x roi 20 = change 4: clearly ordered, lowered as usual
    const r = lower(
      [fixed('tp', '2', '50'), fixed('tp', '20', '50', { basis: 'roi' })],
      5,
    );
    expect(r.ok && r.rules.takeProfit?.stages).toEqual([
      { value: '2', ratio: '50' },
      { value: '4', ratio: '50' },
    ]);
  });
  test.each([
    ['缺省', undefined],
    ['0', 0],
    ['负数', -5],
    ['NaN', Number.NaN],
  ])('leverage %s → sizing_required', (_name, lev) => {
    expect(lower([fixed('sl', '5', '100', { basis: 'roi' })], lev)).toEqual({
      ok: false,
      reason: 'sizing_required',
    });
  });
  test('when the shape itself cannot be lowered without leverage, gives that reason rather than sizing_required', () => {
    expect(
      lower([
        fixed('sl', '2', '50', { basis: 'roi', exec: 'limit' }),
        fixed('sl', '4', '50', { basis: 'roi' }),
      ]),
    ).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
    expect(
      lower([
        fixed('tp', '30', '100', { basis: 'roi' }),
        trailing('sl', '5', '1', { ratio: '50' }),
        trailing('sl', '3', '1', { ratio: '50' }),
      ]),
    ).toEqual({ ok: false, reason: 'multiple_trailing' });
  });
  test('lists without ROE ignore leverage: same result with or without it', () => {
    const rules = [fixed('tp', '3', '100'), fixed('sl', '2', '100')];
    expect(lower(rules, 10)).toEqual(lower(rules));
  });
  test('PnL-amount basis with leverage but no notional value: sizing_required', () => {
    expect(lower([fixed('tp', '30', '100', { basis: 'pnl' })], 10)).toEqual({
      ok: false,
      reason: 'sizing_required',
    });
  });
  test('perpRulesNeedLeverage: leftover activation basis on SL-side trailing does not count', () => {
    const need = (rules: unknown[]) =>
      perpRulesNeedLeverage(rules as PerpTpslRule[]);
    expect(need([fixed('tp', '30', '100', { basis: 'roi' })])).toBe(true);
    expect(need([trailing('tp', '30', '1', { actBasis: 'roi' })])).toBe(true);
    expect(need([trailing('sl', '30', '1', { actBasis: 'roi' })])).toBe(false);
    expect(need([fixed('tp', '3', '100')])).toBe(false);
  });
  test('perpRulesAtSizing does not mutate the original array', () => {
    const rules = [
      fixed('tp', '30', '100', { basis: 'roi' }),
    ] as PerpTpslRule[];
    const out = perpRulesAtSizing(rules, { leverage: 10 });
    expect(rules[0]).toMatchObject({ basis: 'roi', value: '30' });
    expect(out[0]).toMatchObject({ basis: 'change', value: '3' });
  });
});

describe('save gate: storable means orderable (#926)', () => {
  const save = (rules: unknown[]) => ({ ...base, rules });
  test.each([
    [
      '同侧两条移动',
      [
        trailing('tp', '3', '1', { ratio: '50' }),
        trailing('tp', '6', '1', { ratio: '50' }),
      ],
      'multiple_trailing',
    ],
    [
      '止损分批带限价',
      [fixed('sl', '2', '50', { exec: 'limit' }), fixed('sl', '4', '50')],
      'staged_limit_unsupported',
    ],
    [
      '同侧 7 条固定',
      ['1', '2', '3', '4', '5', '6', '7'].map((v) => fixed('tp', v, '10')),
      'too_many_stages',
    ],
    [
      '同侧同口径同值两档',
      [fixed('tp', '3', '50'), fixed('tp', '3', '50')],
      'duplicate_trigger',
    ],
  ] as const)('%s → 保存即拒，文案是人话', (_name, rules, reason) => {
    expect(reject(save([...rules]))).toBe(
      PERP_RULES_LOWER_REASON_MESSAGE[reason as PerpRulesLowerReason],
    );
  });
  test('SL-side fixed + trailing mix is storable (#993)', () => {
    accept(
      save([
        fixed('tp', '3', '50'),
        fixed('sl', '3', '50'),
        trailing('sl', '6', '2', { ratio: '50' }),
        breakeven,
      ]),
    );
  });
  test('ROE basis is storable (leverage only exists at order time, not a reject)', () => {
    accept(save([fixed('sl', '5', '100', { basis: 'roi', exec: 'limit' })]));
  });
  test('same value in different bases is not a duplicate (collides only at 10x; it cannot and should not be judged at save time)', () => {
    accept(
      save([fixed('tp', '3', '50'), fixed('tp', '3', '50', { basis: 'roi' })]),
    );
  });
  test('no extra lowering reason once single-rule validation already failed', () => {
    const r = tpslTemplateUpsert.safeParse(
      save([fixed('sl', '100', '100'), fixed('sl', '100', '100')]),
    );
    expect(r.success).toBe(false);
    const msgs = r.success ? [] : r.error.issues.map((i) => i.message);
    expect(msgs).not.toContain(
      PERP_RULES_LOWER_REASON_MESSAGE.duplicate_trigger,
    );
  });

  /**
   * Randomized cases for the invariant: randomly assemble rule lists over a
   * small value domain; whatever passes saving must be lowerable at placement
   * with any valid leverage. Fixed seed, failures reproducible.
   */
  test('random rule lists: save allowed ⇒ lowerPerpRules succeeds at any leverage', () => {
    let seed = 926;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]): T =>
      xs[Math.floor(rnd() * xs.length)] as T;
    const rule = () => {
      const side = pick(['tp', 'sl'] as const);
      const kind = pick(['fixed', 'fixed', 'fixed', 'trailing', 'breakeven']);
      if (kind === 'breakeven') return breakeven;
      if (kind === 'trailing')
        return trailing(side, pick(['2', '5', '30']), pick(['0.5', '1', '5']), {
          actBasis: pick(['change', 'roi', 'pnl'] as const),
          cbMode: pick(['ratio', 'ratio', 'spread'] as const),
          ratio: pick(['50', '100']),
        });
      return fixed(
        side,
        pick(['1', '2', '3', '5', '20', '50']),
        pick(['25', '50', '100']),
        {
          basis: pick(['change', 'change', 'roi', 'pnl'] as const),
          exec: pick(['market', 'market', 'limit'] as const),
        },
      );
    };
    let accepted = 0;
    for (let n = 0; n < 3000; n++) {
      const rules = Array.from({ length: 1 + Math.floor(rnd() * 5) }, rule);
      const parsed = tpslTemplateUpsert.safeParse(save(rules));
      if (!parsed.success) continue;
      accepted++;
      for (const [leverage, notional] of [
        [1, 100],
        [3, 5_000],
        [10, 1e6],
        [125, 37.5],
      ] as const) {
        const r = lowerPerpRules({
          rules: rules as PerpTpslRule[],
          triggerPriceType: 'mark',
          leverage,
          notional,
        });
        if (!r.ok)
          throw new Error(
            `保存放行却在 ${leverage}x / 名义 ${notional} 下降不下来（${r.reason}）：${JSON.stringify(rules)}`,
          );
      }
    }
    // The value domain must actually generate passing samples, otherwise this
    // case tests nothing
    expect(accepted).toBeGreaterThan(100);
  });
});

describe('lowering: price-distance callback (#928)', () => {
  const lower = (rules: unknown[]) =>
    lowerPerpRules({
      rules: rules as PerpTpslRule[],
      triggerPriceType: 'mark',
    });
  test('single trailing: distance becomes trailingCallbackAbs, no trailingOffset', () => {
    const tp = lower([trailing('tp', '5', '300', { cbMode: 'spread' })]);
    expect(tp.ok && tp.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'trailing',
      value: '5',
      trailingCallbackAbs: '300',
    });
    const sl = lower([trailing('sl', '5', '200', { cbMode: 'spread' })]);
    expect(sl.ok && sl.rules.stopLoss).toEqual({
      triggerType: 'market_trigger',
      execution: 'trailing',
      trailingCallbackAbs: '200',
    });
  });
  test('options still reject price-distance callback (the option API does not accept it)', () => {
    expect(
      lowerOptionRules({
        rules: [
          trailing('tp', '5', '300', { cbMode: 'spread' }),
        ] as PerpTpslRule[],
        triggerPriceSource: 'premium',
      }),
    ).toEqual({ ok: false, reason: 'spread_callback_unsupported' });
  });
});

describe('lowering: PnL-amount basis converted with notional value (#927)', () => {
  const lower = (rules: unknown[], notional?: number, leverage?: number) =>
    lowerPerpRules({
      rules: rules as PerpTpslRule[],
      triggerPriceType: 'mark',
      notional,
      leverage,
    });
  test('change = amount ÷ (notional value × close ratio) × 100', () => {
    // Notional 1000: TP closing 50% earning 30 → this half must rise 6%; SL
    // closing all losing 20 → falls 2%
    const r = lower(
      [
        fixed('tp', '30', '50', { basis: 'pnl' }),
        fixed('sl', '20', '100', { basis: 'pnl' }),
      ],
      1000,
    );
    expect(r.ok && r.rules.takeProfit?.stages).toEqual([
      { value: '6', ratio: '50' },
    ]);
    expect(r.ok && r.rules.stopLoss).toEqual({
      triggerType: 'market_trigger',
      execution: 'market',
      value: '2',
    });
  });
  test('trailing TP activation condition converts with the ratio of the trailing rule itself', () => {
    const r = lower(
      [trailing('tp', '10', '1', { actBasis: 'pnl', ratio: '50' })],
      1000,
    );
    expect(r.ok && r.rules.takeProfit?.value).toBe('2');
  });
  test('ROE and PnL amount mixed: each needs its own parameter; lowered only when all are given', () => {
    const rules = [
      fixed('tp', '50', '100', { basis: 'roi' }),
      fixed('sl', '20', '100', { basis: 'pnl' }),
    ];
    expect(lower(rules, 1000)).toEqual({
      ok: false,
      reason: 'sizing_required',
    });
    expect(lower(rules, undefined, 10)).toEqual({
      ok: false,
      reason: 'sizing_required',
    });
    const r = lower(rules, 1000, 10);
    expect(r.ok && r.rules.takeProfit?.value).toBe('5');
    expect(r.ok && r.rules.stopLoss?.value).toBe('2');
  });
  test('PnL-amount basis is storable (size only exists at order time, not a reject)', () => {
    accept({
      ...base,
      rules: [fixed('sl', '500', '100', { basis: 'pnl' })],
    });
  });
});
