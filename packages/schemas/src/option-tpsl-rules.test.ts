import { describe, expect, test } from 'bun:test';
import { isPremiumAxisSource } from './option-source';
import {
  lowerOptionRules,
  optionStrategyLegs,
  raiseLegsToRules,
} from './planners/legs-testkit';
import type { PerpTpslRule } from './rules-schema';
import {
  TPSL_LEGACY_FORMAT_RETIRED,
  tpslRulesUpsert,
  tpslTemplateUpsert,
} from './tpsl-template';

/**
 * Option rule lists and their single-leg **view** (`lowerOptionRules`, what
 * the carrier decision and panels read). Pinned here: a rule list whose
 * lowering succeeds passes the option schema (which checks that lowered twin
 * with the single-leg rules), raising is the inverse of lowering (editing
 * back and forth within the subset loses nothing), and shapes that can't
 * map back give a reason code rather than silently dropping fields. Since
 * #1491 phase ④ the schema takes rule lists only; a single-leg body gets
 * `TPSL_LEGACY_FORMAT_RETIRED`.
 */

const fixed = (
  side: 'tp' | 'sl',
  value: string,
  ratio: string,
  over: Partial<Extract<PerpTpslRule, { kind: 'fixed' }>> = {},
): PerpTpslRule => ({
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
): PerpTpslRule => ({
  kind: 'trailing',
  side,
  actBasis: 'change',
  act,
  cbMode: 'ratio',
  cb,
  ratio: '100',
});
const breakeven: PerpTpslRule = { kind: 'breakeven', side: 'sl' };

/** The option template body for a rule list on one source */
const optionRulesOf = (rules: readonly PerpTpslRule[], source = 'premium') =>
  rules.map((r) => (r.kind === 'breakeven' ? r : { ...r, source }));
const optionPayload = (rules: readonly PerpTpslRule[], source = 'premium') => {
  const lowered = lowerOptionRules({
    rules,
    triggerPriceSource: source as 'premium',
  });
  if (!lowered.ok) throw new Error(`lower failed: ${lowered.reason}`);
  return {
    name: 'opt',
    scope: 'option',
    mode: 'all',
    isDefault: false,
    breakevenAfterTp: false,
    optionRules: optionRulesOf(rules, source),
  };
};
/** Same body without the lowering precondition (for rejected shapes) */
const optionPayloadUnchecked = (rules: readonly PerpTpslRule[]) => ({
  name: 'opt',
  scope: 'option',
  mode: 'all',
  isDefault: false,
  breakevenAfterTp: false,
  optionRules: optionRulesOf(rules),
});
/** The single-leg view of a parsed option template body */
const viewOf = (parsed: { optionRules?: PerpTpslRule[] | undefined }) =>
  optionStrategyLegs({
    breakevenAfterTp: false,
    optionRules: parsed.optionRules as never,
  });
/** A single-leg body is refused with the one stable code (#1491 phase ④) */
const expectRetired = (r: {
  success: boolean;
  error?: { issues: readonly unknown[] } | undefined;
}) => {
  expect(r.success).toBe(false);
  expect(
    r.error?.issues.map(
      (i) => (i as { params?: { code?: string } }).params?.code,
    ),
  ).toEqual([TPSL_LEGACY_FORMAT_RETIRED]);
};

describe('option lowering: rule list → single-leg format', () => {
  test('single-stage limit TP + single-stage market SL → both legs carry a trigger price source and pass the option schema', () => {
    const rules = [
      fixed('tp', '30', '100', { exec: 'limit', offsetPct: '1' }),
      fixed('sl', '20', '100'),
    ];
    const lowered = lowerOptionRules({
      rules,
      triggerPriceSource: 'underlying',
    });
    expect(lowered).toEqual({
      ok: true,
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'limit',
          value: '30',
          limitOffset: '1',
          triggerPriceSource: 'underlying',
        },
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '20',
          triggerPriceSource: 'underlying',
        },
        breakevenAfterTp: false,
      },
    });
    expect(
      tpslTemplateUpsert.safeParse(optionPayload(rules, 'underlying')).success,
    ).toBe(true);
  });

  test('staged TP + SL + breakeven (premium source) → staged + breakevenAfterTp, passes the schema', () => {
    const rules = [
      fixed('tp', '30', '50'),
      fixed('tp', '60', '50'),
      fixed('sl', '20', '100'),
      breakeven,
    ];
    const lowered = lowerOptionRules({ rules, triggerPriceSource: 'premium' });
    expect(lowered.ok).toBe(true);
    if (!lowered.ok) return;
    expect(lowered.rules.takeProfit?.execution).toBe('staged');
    expect(lowered.rules.takeProfit?.stages).toEqual([
      { value: '30', ratio: '50' },
      { value: '60', ratio: '50' },
    ]);
    expect(lowered.rules.breakevenAfterTp).toBe(true);
    expect(tpslTemplateUpsert.safeParse(optionPayload(rules)).success).toBe(
      true,
    );
  });

  test('trailing TP → trailing leg (value=activation pct, trailingOffset=callback)', () => {
    const lowered = lowerOptionRules({
      rules: [trailing('tp', '20', '5')],
      triggerPriceSource: 'premium',
    });
    expect(lowered).toEqual({
      ok: true,
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'trailing',
          value: '20',
          trailingOffset: '5',
          triggerPriceSource: 'premium',
        },
        breakevenAfterTp: false,
      },
    });
  });

  test('breakeven + non-premium source: rejected (monitor moves the line only for premium-source SL legs)', () => {
    const lowered = lowerOptionRules({
      rules: [
        fixed('tp', '30', '50'),
        fixed('tp', '60', '50'),
        fixed('sl', '20', '100'),
        breakeven,
      ],
      triggerPriceSource: 'underlying',
    });
    expect(lowered).toEqual({
      ok: false,
      reason: 'breakeven_requires_premium',
    });
  });

  /**
   * `premium_last` (option last price, Discussion #294) is on the same axis
   * and anchor as premium, and the ratchet raising the SL line to the anchor
   * holds for it too — the check must go through `isPremiumAxisSource`, not
   * enumeration. Hardcoding `!== 'premium'` means a user who picked option
   * last price + breakeven in the form gets the whole strategy rejected with
   * "保本要权利金源" (Breakeven requires premium source), while the dropdown
   * clearly offered that option.
   */
  test('breakeven + option last price (same axis): allowed', () => {
    const lowered = lowerOptionRules({
      rules: [
        fixed('tp', '30', '50'),
        fixed('tp', '60', '50'),
        fixed('sl', '20', '100'),
        breakeven,
      ],
      triggerPriceSource: 'premium_last',
    });
    expect(lowered.ok).toBe(true);
    expect(lowered.ok && lowered.rules.breakevenAfterTp).toBe(true);
    expect(lowered.ok && lowered.rules.stopLoss?.triggerPriceSource).toBe(
      'premium_last',
    );
  });

  test('breakeven without an SL (#1645): lowered, no stop leg', () => {
    const lowered = lowerOptionRules({
      rules: [fixed('tp', '30', '50'), fixed('tp', '60', '50'), breakeven],
      triggerPriceSource: 'premium',
    });
    expect(lowered.ok && lowered.rules.breakevenAfterTp).toBe(true);
    expect(lowered.ok && lowered.rules.stopLoss).toBeUndefined();
  });

  test('single-side lowering reject reasons match perp (single trailing not closing full size / mixing / staged SL with limit)', () => {
    const src = { triggerPriceSource: 'premium' as const };
    expect(
      lowerOptionRules({
        rules: [{ ...trailing('tp', '60', '5'), ratio: '50' } as PerpTpslRule],
        ...src,
      }),
    ).toEqual({ ok: false, reason: 'partial_ratio' });
    // SL-side fixed + trailing mixing is still rejected (the tail is TP-side
    // only, #736)
    expect(
      lowerOptionRules({
        rules: [fixed('sl', '30', '50'), trailing('sl', '60', '5')],
        ...src,
      }),
    ).toEqual({ ok: false, reason: 'mixed_kinds' });
    expect(
      lowerOptionRules({
        rules: [
          fixed('sl', '30', '50', { exec: 'limit' }),
          fixed('sl', '60', '50'),
        ],
        ...src,
      }),
    ).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
  });

  /**
   * #729: same-side totals > 100% pass (first come first served, same as perp
   * #695). Lowered to staged with ratios as is, capping left to the engine
   * executor (capToGroupRemaining, product-agnostic); the lowered shape must
   * pass the option API's single-leg schema — previously the schema's stages
   * guarded total ≤ 100.
   */
  test('same-side total > 100: lowered to staged with ratios unchanged, and passes the option schema', () => {
    for (const side of ['tp', 'sl'] as const) {
      const rules = [fixed(side, '20', '50'), fixed(side, '50', '100')];
      const lowered = lowerOptionRules({
        rules,
        triggerPriceSource: 'premium',
      });
      const leg = lowered.ok
        ? side === 'tp'
          ? lowered.rules.takeProfit
          : lowered.rules.stopLoss
        : undefined;
      expect(leg?.execution).toBe('staged');
      expect(leg?.stages?.map((s) => s.ratio)).toEqual(['50', '100']);
      expect(tpslTemplateUpsert.safeParse(optionPayload(rules)).success).toBe(
        true,
      );
    }
  });

  /**
   * Totals < 100% pass on both sides (Discussion #255, in sync with perps): a
   * single under-full rule lowers to one-stage staged, under-full staged stays
   * staged.
   *
   * #736: TP-side "staged + trailing tail" passes (options used to hit
   * mixed_kinds). What matters is **the tail is still there after zod** —
   * tpslRule isn't strict, and an undeclared key gets silently stripped.
   */
  test('option staged TP + trailing tail: lowers to trailingTail, survives parse, raising maps it back', () => {
    const rules = [
      fixed('tp', '1.5', '5'),
      { ...trailing('tp', '2', '1.5'), ratio: '25' } as PerpTpslRule,
    ];
    const lowered = lowerOptionRules({ rules, triggerPriceSource: 'premium' });
    expect(lowered.ok && lowered.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '1.5', ratio: '5' }],
      trailingTail: { value: '2', trailingOffset: '1.5', ratio: '25' },
      triggerPriceSource: 'premium',
    });
    const parsed = tpslTemplateUpsert.parse(optionPayload(rules));
    expect(viewOf(parsed).takeProfit?.trailingTail).toEqual({
      value: '2',
      trailingOffset: '1.5',
      ratio: '25',
    });
    if (!lowered.ok) return;
    expect(
      viewOf(
        tpslRulesUpsert.parse({
          breakevenAfterTp: false,
          optionRules: optionRulesOf(rules),
        }),
      ).takeProfit?.trailingTail,
    ).toEqual({ value: '2', trailingOffset: '1.5', ratio: '25' });
    const raised = raiseLegsToRules(lowered.rules);
    expect(raised.ok && raised.rules).toEqual(rules);
  });
  /**
   * The single-leg guard (`checkRule`) still checks every rule list's
   * lowered twin, but lowering never puts a tail anywhere but a staged TP, so
   * the bad shapes can only arrive as a single-leg body — refused outright
   * since phase ④
   */
  test('schema: a tail off a staged TP can only come as a single-leg body, which is refused', () => {
    const base = {
      name: 'opt',
      scope: 'option',
      mode: 'all',
      isDefault: false,
      breakevenAfterTp: false,
    };
    const tail = { value: '20', trailingOffset: '5', ratio: '50' };
    for (const bad of [
      {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '30',
          trailingTail: tail,
        },
      },
      {
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [{ value: '20', ratio: '50' }],
          trailingTail: tail,
        },
      },
    ]) {
      expectRetired(tpslTemplateUpsert.safeParse({ ...base, ...bad }));
    }
  });
  test('option side total < 100% allowed: TP 40+40 → two staged stages; single SL 50 → one staged stage', () => {
    const src = { triggerPriceSource: 'premium' as const };
    const tp = lowerOptionRules({
      rules: [fixed('tp', '3', '40'), fixed('tp', '6', '40')],
      ...src,
    });
    expect(tp.ok && tp.rules.takeProfit?.stages).toEqual([
      { value: '3', ratio: '40' },
      { value: '6', ratio: '40' },
    ]);
    const sl = lowerOptionRules({
      rules: [fixed('tp', '30', '100'), fixed('sl', '20', '50')],
      ...src,
    });
    expect(sl.ok && sl.rules.stopLoss).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '20', ratio: '50' }],
      triggerPriceSource: 'premium',
    });
    // Single under-full rule + limit: one-stage staged can only be market
    expect(
      lowerOptionRules({
        rules: [fixed('sl', '20', '50', { exec: 'limit' })],
        ...src,
      }),
    ).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
  });
});

describe('raising: single-leg format → rule list (edit backfill)', () => {
  test('lowering then raising returns the original list (option subset)', () => {
    const rules = [
      fixed('tp', '30', '50'),
      fixed('tp', '60', '50'),
      fixed('sl', '20', '100', { exec: 'limit', offsetPct: '1' }),
      breakeven,
    ];
    const lowered = lowerOptionRules({ rules, triggerPriceSource: 'premium' });
    if (!lowered.ok) throw new Error(lowered.reason);
    const raised = raiseLegsToRules(lowered.rules);
    expect(raised).toEqual({ ok: true, rules, triggerPriceSource: 'premium' });
  });

  test('raising a perp single-leg template (no source): source is undefined, trailing leg ratio=100', () => {
    const raised = raiseLegsToRules({
      takeProfit: {
        triggerType: 'market_trigger',
        execution: 'trailing',
        value: '1',
        trailingOffset: '0.5',
      },
      stopLoss: {
        triggerType: 'market_trigger',
        execution: 'market',
        value: '0.5',
      },
      breakevenAfterTp: false,
    });
    expect(raised).toEqual({
      ok: true,
      rules: [trailing('tp', '1', '0.5'), fixed('sl', '0.5', '100')],
      triggerPriceSource: undefined,
    });
  });

  test('signed legacy limit offsets take the absolute value per H3', () => {
    const raised = raiseLegsToRules({
      stopLoss: {
        triggerType: 'market_trigger',
        execution: 'limit',
        value: '20',
        limitOffset: '-2',
      },
      breakevenAfterTp: false,
    });
    expect(raised.ok && raised.rules[0]).toEqual(
      fixed('sl', '20', '100', { exec: 'limit', offsetPct: '2' }),
    );
  });

  test('risk-reward / order trigger cannot be mapped back: gives a reason code', () => {
    expect(
      raiseLegsToRules({
        takeProfit: {
          triggerType: 'rr_ratio',
          execution: 'market',
          value: '2',
        },
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'market',
          value: '10',
        },
        breakevenAfterTp: false,
      }),
    ).toEqual({ ok: false, reason: 'trigger_type_unsupported' });
    expect(
      raiseLegsToRules({
        takeProfit: {
          triggerType: 'order_trigger',
          execution: 'market',
          value: '20',
        },
        breakevenAfterTp: false,
      }),
    ).toEqual({ ok: false, reason: 'trigger_type_unsupported' });
  });

  test('legs with different trigger price sources cannot be mapped back (the form source is strategy-level)', () => {
    expect(
      raiseLegsToRules({
        takeProfit: {
          triggerType: 'market_trigger',
          triggerPriceSource: 'premium',
          execution: 'market',
          value: '20',
        },
        stopLoss: {
          triggerType: 'market_trigger',
          triggerPriceSource: 'underlying',
          execution: 'market',
          value: '10',
        },
        breakevenAfterTp: false,
      }),
    ).toEqual({ ok: false, reason: 'mixed_sources' });
  });
});

/**
 * The **single** definition of the axis criterion (`isPremiumAxisSource`).
 * The `=== 'premium'` checks scattered around are what this change removes,
 * so the predicate's value domain must be pinned — widen it by one value, and
 * engine's fill re-anchoring and breakeven ratchet would move a line of a
 * completely different unit.
 */
describe('isPremiumAxisSource', () => {
  test('premium axis: premium / premium_last are true', () => {
    expect(isPremiumAxisSource('premium')).toBe(true);
    expect(isPremiumAxisSource('premium_last')).toBe(true);
  });

  test('all other sources are false (including omitted and the order-book placeholder)', () => {
    for (const src of [
      'underlying',
      'spot',
      'perp',
      'perp_mark',
      'last',
      'mark',
      'index',
      'bid',
      'ask',
      'askbid',
      'mid',
      undefined,
    ] as const) {
      expect(isPremiumAxisSource(src)).toBe(false);
    }
  });

  test('prefixes do not count: premium_lastX / Premium and the like must not slip through', () => {
    for (const src of ['premium_lastX', 'premiumlast', 'Premium', '']) {
      expect(isPremiumAxisSource(src)).toBe(false);
    }
  });
});

/**
 * Fixed rules entered by price (`basis='price'`, Issue #492): lowering lands
 * as `triggerPrice` rather than `value`, raising returns to `basis='price'`;
 * the perp rule list rejects it.
 */
describe('price-based fixed rules: lowering → triggerPrice, raising back to basis=price', () => {
  test('single stage: value is that price, stored as triggerPrice; passes tpslRulesUpsert', () => {
    const lowered = lowerOptionRules({
      rules: [
        fixed('tp', '82000', '100', { basis: 'price', exec: 'limit' }),
        fixed('sl', '30', '100'),
      ],
      triggerPriceSource: 'underlying',
    });
    if (!lowered.ok) throw new Error(lowered.reason);
    expect(lowered.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'limit',
      triggerPrice: '82000',
      triggerPriceSource: 'underlying',
    });
    expect(lowered.rules.stopLoss?.value).toBe('30');
    expect(
      tpslRulesUpsert.safeParse({
        breakevenAfterTp: false,
        optionRules: optionRulesOf(
          [
            fixed('tp', '82000', '100', { basis: 'price', exec: 'limit' }),
            fixed('sl', '30', '100'),
          ],
          'underlying',
        ),
      }).success,
    ).toBe(true);
  });

  test('staged: price stages and pct stages go to their own fields; two stages at the same price rejected as duplicate_trigger', () => {
    const lowered = lowerOptionRules({
      rules: [
        fixed('tp', '90000', '50', { basis: 'price' }),
        fixed('tp', '5', '50'),
      ],
      triggerPriceSource: 'underlying',
    });
    if (!lowered.ok) throw new Error(lowered.reason);
    expect(lowered.rules.takeProfit?.execution).toBe('staged');
    expect(lowered.rules.takeProfit?.stages).toEqual([
      { value: '5', ratio: '50' },
      { triggerPrice: '90000', ratio: '50' },
    ]);
    const dup = lowerOptionRules({
      rules: [
        fixed('tp', '90000', '50', { basis: 'price' }),
        fixed('tp', '90000', '50', { basis: 'price' }),
      ],
      triggerPriceSource: 'underlying',
    });
    expect(dup).toEqual({ ok: false, reason: 'duplicate_trigger' });
  });

  test('raising: triggerPrice → basis=price, value=that price (lossless round trip)', () => {
    const raised = raiseLegsToRules({
      takeProfit: {
        triggerType: 'market_trigger',
        execution: 'limit',
        triggerPrice: '82000',
        triggerPriceSource: 'underlying',
      },
      stopLoss: {
        triggerType: 'market_trigger',
        execution: 'staged',
        triggerPriceSource: 'underlying',
        stages: [
          { value: '5', ratio: '50' },
          { triggerPrice: '70000', ratio: '50' },
        ],
      },
      breakevenAfterTp: false,
    });
    if (!raised.ok) throw new Error(raised.reason);
    expect(raised.rules).toEqual([
      fixed('tp', '82000', '100', { basis: 'price', exec: 'limit' }),
      fixed('sl', '5', '50'),
      fixed('sl', '70000', '50', { basis: 'price' }),
    ]);
  });

  test('perp rule lists reject basis=price (would be persisted as a template)', () => {
    const r = tpslTemplateUpsert.safeParse({
      name: 'perp',
      scope: 'perp',
      mode: 'all',
      isDefault: false,
      breakevenAfterTp: false,
      triggerPriceType: 'mark',
      rules: [fixed('tp', '82000', '100', { basis: 'price' })],
    });
    expect(r.success).toBe(false);
    expect(r.success ? '' : r.error.issues[0]?.message).toBe(
      '永续规则清单不支持按价格触发，请改用涨跌幅',
    );
  });
});

/**
 * #730: TP staged stages may be limit (following perp #696). The option
 * lowering output is the API input, and what matters is **the fields are
 * still there after zod** — tpslStage isn't strict, undeclared keys get
 * silently stripped, and a "limit" stage turns back into market on the
 * server. So this asserts the values after parse, not the lowering output.
 */
describe('option staged TP stage limit (#730)', () => {
  const rules = [
    fixed('tp', '20', '50', { exec: 'limit', offsetPct: '1.5' }),
    fixed('tp', '50', '50'),
    fixed('sl', '30', '100'),
  ];

  test('lowered stages carry execution / limitOffset, preserved unchanged after parse', () => {
    const parsed = tpslTemplateUpsert.parse(optionPayload(rules));
    expect(viewOf(parsed).takeProfit?.stages).toEqual([
      { value: '20', ratio: '50', execution: 'limit', limitOffset: '1.5' },
      { value: '50', ratio: '50' },
    ]);
  });

  test('one-off strategy / attach input (tpslRulesUpsert) preserves them too', () => {
    const parsed = tpslRulesUpsert.parse({
      breakevenAfterTp: false,
      optionRules: optionRulesOf(rules),
    });
    expect(viewOf(parsed).takeProfit?.stages?.[0]).toMatchObject({
      execution: 'limit',
      limitOffset: '1.5',
    });
  });

  test('raising is the inverse mapping: limit stages backfill as limit on edit, concession not lost', () => {
    const lowered = lowerOptionRules({ rules, triggerPriceSource: 'premium' });
    if (!lowered.ok) throw new Error(lowered.reason);
    const raised = raiseLegsToRules(lowered.rules);
    expect(raised.ok && raised.rules).toEqual(rules);
  });

  test('schema: staged SL stage with limit rejected; concession without limit rejected', () => {
    const sl = tpslTemplateUpsert.safeParse(
      optionPayloadUnchecked([
        fixed('sl', '20', '50', { exec: 'limit' }),
        fixed('sl', '40', '50'),
      ]),
    );
    expect(sl.success).toBe(false);
    expect(JSON.stringify(sl.error?.issues)).toContain(
      '分批的止损规则须为市价执行',
    );
    const orphan = tpslTemplateUpsert.safeParse(
      optionPayloadUnchecked([
        fixed('tp', '20', '50', { offsetPct: '1' }),
        fixed('tp', '40', '50'),
      ]),
    );
    expect(orphan.success).toBe(false);
    expect(JSON.stringify(orphan.error?.issues)).toContain(
      '限价偏移只在限价执行下生效',
    );
  });
});

/**
 * #734: option trailing SL tracks from entry (same as perp #698). The lowered
 * SL leg carries no value (activation size), and the single-leg schema lets
 * trailing SL omit value; trailing TP still requires it. Activation sizes
 * left over in existing rules are dropped under the new semantics (the
 * user's decision).
 */
describe('option trailing SL tracks from entry (#734)', () => {
  const tp = [fixed('tp', '30', '50'), fixed('tp', '60', '50')];
  test('lowered SL legs carry no value; a leftover activation pct is dropped too', () => {
    for (const sl of [
      { ...trailing('sl', '20', '10') } as PerpTpslRule,
      { ...trailing('sl', '20', '10'), act: undefined } as PerpTpslRule,
    ]) {
      const lowered = lowerOptionRules({
        rules: [...tp, sl],
        triggerPriceSource: 'premium',
      });
      expect(lowered.ok && lowered.rules.stopLoss).toEqual({
        triggerType: 'market_trigger',
        execution: 'trailing',
        trailingOffset: '10',
        triggerPriceSource: 'premium',
      });
    }
  });
  test('schema: trailing SL without activation passes; trailing TP without activation still rejected', () => {
    expect(
      tpslTemplateUpsert.safeParse(
        optionPayload([
          ...tp,
          { ...trailing('sl', '20', '10'), act: undefined } as PerpTpslRule,
        ]),
      ).success,
    ).toBe(true);
    const r = tpslTemplateUpsert.safeParse(
      optionPayloadUnchecked([
        { ...trailing('tp', '20', '10'), act: undefined } as PerpTpslRule,
      ]),
    );
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('移动止盈需填写激活条件');
  });
});

/**
 * #735: breakeven can apply to option trailing SL (following perp #710). The
 * server's checkBreakeven never blocked trailing SL; lowering was the only
 * gate; this pins that the lowering output passes the option schema.
 */
describe('option breakeven with trailing SL (#735)', () => {
  test('staged TP + trailing SL + breakeven: lowering passes and satisfies the schema', () => {
    const rules = [
      fixed('tp', '30', '50'),
      fixed('tp', '60', '50'),
      trailing('sl', '20', '10'),
      breakeven,
    ];
    const payload = optionPayload(rules);
    expect(viewOf(payload)).toMatchObject({
      breakevenAfterTp: true,
      stopLoss: { execution: 'trailing', trailingOffset: '10' },
    });
    expect(tpslTemplateUpsert.safeParse(payload).success).toBe(true);
  });
});
