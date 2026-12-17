import { describe, expect, test } from 'bun:test';
import type { ConditionalSpec } from '../conditional-order';
import type { PerpTpslRule } from '../rules-schema';
import type { PerpRulesSizing } from '../rules-shape';
import type { TpslRule } from '../tpsl-template';
import {
  type OptionPriceAxis,
  type OptionRulesPlanCtx,
  type PerpPriceAxis,
  type PerpRulesPlanCtx,
  planRulesToSpecs,
  planStoredPerpStrategy,
  type TpslLegName,
} from './rules';
import {
  genRules,
  OPTION_PRICES,
  OPTION_SOURCES,
  type Rng,
  rng,
} from './rules-test-gen';

/**
 * The single `rules → specs` planner (#1491). Phases ①–③ proved it produces
 * exactly what the old two-step path (lower → single-leg planner) produced,
 * for every rule list — verdict, specs, skipped, order; phase ④ deleted the
 * old path and pinned that shared output (see "pinned output" below).
 *
 * Randomized over a small value domain that deliberately includes shapes the
 * save gate would refuse (dirty / unvalidated input reaches the planner too:
 * rebind bodies, existing rows), so the reject verdicts are pinned as well.
 * Fixed seeds: failures are reproducible, and the coverage checks below make
 * sure the domain really reaches every branch (a generator that never
 * produced, say, a trailing tail would pin nothing about tails).
 */

/** Feature tags of one outcome, to prove the domain reaches every branch */
function tagsOf(
  out:
    | { ok: false; reason: string }
    | { ok: true; specs: ConditionalSpec[]; skipped: { reason: string }[] },
): string[] {
  if (!out.ok) return [`reject:${out.reason}`];
  const tags = out.skipped.map(
    (s) => `skip:${s.reason.replace(/stage_\d+_/, 'stage_N_').split(':')[0]}`,
  );
  for (const s of out.specs) {
    if (s.kind !== 'tp' && s.kind !== 'sl') continue;
    if (s.kind === 'sl' && s.role === 'breakevenBackstop')
      tags.push('spec:backstop');
    if (s.trailing) {
      tags.push(
        s.stageIndex !== undefined
          ? `spec:${s.kind}_trailing_staged`
          : `spec:${s.kind}_trailing`,
      );
      if (s.trailing.hardStopPrice) tags.push('spec:hard_stop');
      if (s.trailing.callbackAbs) tags.push('spec:callback_abs');
    } else if (s.stageIndex !== undefined) tags.push(`spec:${s.kind}_stage`);
    else tags.push(`spec:${s.kind}_single`);
    if (s.execution.type === 'limit') {
      tags.push(
        s.execution.limitOffsetPct !== undefined
          ? 'spec:limit_offset'
          : 'spec:limit',
      );
    }
    if (s.kind === 'sl' && s.breakevenAfterTp) tags.push('spec:breakeven_flag');
    if (s.trigger?.absolute) tags.push('spec:absolute');
    if (s.trigger?.basis === 'mark') tags.push('spec:basis_mark');
  }
  return tags;
}

// ---------- axes ----------

function genPerpAxis(g: Rng): { axis: PerpPriceAxis; ctx: PerpRulesPlanCtx } {
  const tickSize = g.pick([undefined, 0, 0.1, 0.5, 0.0001, 0.01]);
  const source = g.pick([undefined, 'last', 'mark', 'index'] as const);
  const sizing: PerpRulesSizing = g.pick([
    {},
    { leverage: 10 },
    { notional: 5_000 },
    { leverage: 3, notional: 5_000 },
    { leverage: 125, notional: 37.5 },
    { leverage: 0, notional: 0 },
  ]);
  const baseQty = g.maybe(0.3, () => '0.25');
  const marginMode = g.maybe(0.5, () => g.pick(['cross', 'isolated'] as const));
  return {
    axis: {
      market: 'perp',
      side: g.pick(['buy', 'sell'] as const),
      anchorPrice: g.pick(['84000.5', '0.01234', '100', '2.5', '0']),
      ...(tickSize !== undefined ? { tickSize } : {}),
      ...(source !== undefined ? { source } : {}),
    },
    ctx: {
      sizing,
      ...(baseQty !== undefined
        ? { baseQty, baseManualClosed: '0.05', baseLotId: 'lot-1' }
        : {}),
      ...(marginMode !== undefined ? { marginMode } : {}),
    },
  };
}

function genOptionAxis(g: Rng): {
  axis: OptionPriceAxis;
  ctx: OptionRulesPlanCtx;
} {
  const refPrices = Object.fromEntries(
    (
      [
        ['underlying', '90000'],
        ['spot', '90010'],
        ['perp', '90050'],
        ['perp_mark', '90040'],
      ] as const
    ).filter(() => g.rnd() < 0.85),
  );
  const legs = g.pick<readonly TpslLegName[] | undefined>([
    undefined,
    undefined,
    undefined,
    ['takeProfit'],
    ['stopLoss'],
    ['takeProfit', 'stopLoss'],
  ]);
  const currentPremium = g.maybe(0.3, () => ({
    premium: '0.07',
    premium_last: '0.03',
  }));
  return {
    axis: {
      market: 'option',
      optionType: g.pick(['call', 'put'] as const),
      source:
        g.rnd() < 0.75
          ? g.pick(OPTION_SOURCES)
          : { tp: g.pick(OPTION_SOURCES), sl: g.pick(OPTION_SOURCES) },
      anchorPremium: g.pick(['0.05', '120', '0.0015', '0']),
      refPrices,
      ...(currentPremium ? { currentPremium } : {}),
    },
    ctx: legs ? { legs } : {},
  };
}

// ---------- pinned output ----------

/**
 * Phases ①–③ checked this planner against the old two-step path (lower →
 * single-leg planner) on 20,000 random lists per product — verdict, specs,
 * skipped, order. Phase ④ deleted that oracle; at its last commit the two
 * were equal over this whole domain, so **their shared output is pinned
 * here** as one digest per 1,000 cases (`DIGESTS`). A planner change that
 * moves any output on this domain flips the digest of its chunk: find the
 * case (the chunk index narrows it), confirm the new output is intended, and
 * re-pin in the same PR with the reason.
 *
 * Re-pinned with #1645: breakeven with no stop rule is no longer refused
 * (`breakeven_without_sl`) but plans a breakeven backstop off the first TP.
 * Every moved case was checked against the previous output, one by one: each
 * is a list with a breakeven rule and no stop rule.
 *
 * The coverage checks stay: a domain that never reached a branch would pin
 * nothing about it.
 */
const CHUNK = 1_000;

function digestRun(
  seed: number,
  n: number,
  one: (g: Rng) => ReturnType<typeof planRulesToSpecs>,
  onOutcome: (out: ReturnType<typeof planRulesToSpecs>) => void,
): string[] {
  const g = rng(seed);
  const out: string[] = [];
  let h = new Bun.CryptoHasher('sha256');
  for (let i = 0; i < n; i++) {
    const got = one(g);
    onOutcome(got);
    h.update(JSON.stringify(got));
    h.update('\n');
    if ((i + 1) % CHUNK === 0) {
      out.push(h.digest('hex').slice(0, 16));
      h = new Bun.CryptoHasher('sha256');
    }
  }
  return out;
}

/** Pinned at the phase ④ commit (see above); one entry per 1,000 cases */
const DIGESTS: Record<'perp' | 'option', readonly string[]> = {
  perp: [
    '2d45d38e6707a397',
    '792db6038387a696',
    '8bb3906e00bf9060',
    'd68d599ec10bbd1b',
    '9ca805c87c4d2551',
    '607bddbc44dc4825',
    'dfbb648d74eabfbd',
    'fe57f6223ebd6aec',
    '62570530981aec96',
    '714ca36d579fdec4',
    'ea2bddeec30158b9',
    '7e47de5e7f1dbe69',
    '59fc433ca0583e0b',
    '8e7fb7dad9319702',
    '1427cdf7caf57a5d',
    '78e2039de6a37587',
    '57a6827d7e44f01b',
    '0ff718f600bd74b6',
    '388f4ba0cf597ef9',
    '90fcb7644a336efe',
  ],
  option: [
    '191cfd9ade4a6494',
    'f1af1375ee86eacd',
    '815f7082f6e442b4',
    '6bf75de2f01e7e1a',
    'a9c9502abbf1816a',
    'babb32b8c0c6642d',
    'ef7cf21430ac8181',
    '09da307a79c9bb05',
    'e6282436575eba7c',
    '067ae384720676f3',
    '88dc41d8e50c237e',
    '8385e35d8d828541',
    '9524fe893c846f24',
    '02390e3ce75f65f7',
    '2117cd3babb83301',
    '1349bdc330a134f2',
    'e825225d804d4814',
    '69a0cff18681b518',
    '9a8b0d21de69db7f',
    '2e7b6c821b280281',
  ],
};

describe('planRulesToSpecs: output pinned over random rule lists (#1491)', () => {
  test('perp: random rule lists × sides × ticks × sources × sizing', () => {
    const tags = new Set<string>();
    let planned = 0;
    const N = 20_000;
    const digests = digestRun(
      1491,
      N,
      (g) => {
        const rules = genRules(g, ['84000', '90000']);
        const { axis, ctx } = genPerpAxis(g);
        return planRulesToSpecs(rules, axis, ctx);
      },
      (got) => {
        if (got.ok && got.specs.length) planned++;
        for (const t of tagsOf(got)) tags.add(t);
      },
    );
    expect(digests).toEqual([...DIGESTS.perp]);
    // The domain must reach every branch, or equality proves nothing there
    for (const t of [
      'spec:tp_single',
      'spec:sl_single',
      'spec:tp_stage',
      'spec:sl_stage',
      'spec:tp_trailing',
      'spec:sl_trailing',
      'spec:tp_trailing_staged',
      'spec:sl_trailing_staged',
      'spec:hard_stop',
      'spec:callback_abs',
      'spec:limit',
      'spec:limit_offset',
      'spec:breakeven_flag',
      'spec:backstop',
      'skip:no_anchor',
      'skip:sl_beyond_max_loss',
      'skip:stage_N_invalid',
      'skip:invalid_trigger_value',
      'skip:trailing_params_missing',
      'skip:callback_beyond_zero',
      'reject:duplicate_trigger',
      'reject:sizing_required',
      'reject:multiple_trailing',
      'reject:basis_unsupported',
      'reject:staged_limit_unsupported',
      'reject:too_many_stages',
    ])
      expect([...tags]).toContain(t);
    expect(planned).toBeGreaterThan(N / 4);
  });

  test('option: random rule lists × call/put × premium / cross axes × per-side sources × leg subsets', () => {
    const tags = new Set<string>();
    let planned = 0;
    const N = 20_000;
    const digests = digestRun(
      1493,
      N,
      (g) => {
        const rules = genRules(g, OPTION_PRICES);
        const { axis, ctx } = genOptionAxis(g);
        return planRulesToSpecs(rules, axis, ctx);
      },
      (got) => {
        if (got.ok && got.specs.length) planned++;
        for (const t of tagsOf(got)) tags.add(t);
      },
    );
    expect(digests).toEqual([...DIGESTS.option]);
    for (const t of [
      'spec:tp_single',
      'spec:sl_single',
      'spec:tp_stage',
      'spec:sl_stage',
      'spec:tp_trailing',
      'spec:sl_trailing',
      'spec:tp_trailing_staged',
      'spec:hard_stop',
      'spec:limit',
      'spec:limit_offset',
      'spec:breakeven_flag',
      'spec:backstop',
      'spec:absolute',
      'spec:basis_mark',
      'skip:rule_missing',
      'skip:no_ref_price',
      'skip:trigger_price_crossed',
      'skip:stage_N_price_crossed',
      'skip:sl_beyond_max_loss',
      'skip:trailing_params_missing',
      'skip:trailing_tail_params_missing',
      'reject:mixed_kinds',
      'reject:partial_ratio',
      'reject:spread_callback_unsupported',
      'reject:duplicate_trigger',
      'reject:basis_unsupported',
      'reject:breakeven_requires_premium',
      'reject:too_many_stages',
      'reject:staged_limit_unsupported',
      'reject:multiple_trailing',
    ])
      expect([...tags]).toContain(t);
    // Options reject far more of this domain (ROE / PnL bases, spread
    // callbacks, partial trailing, mixed stops), so the bar is lower
    expect(planned).toBeGreaterThan(N / 20);
  });

  test('stored read: rule lists go to the planner; a retired single-leg body plans as empty (#1491 phase ④)', () => {
    const rules: PerpTpslRule[] = [
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'roi',
        value: '20',
        ratio: '50',
        exec: 'market',
      },
      {
        kind: 'trailing',
        side: 'tp',
        actBasis: 'change',
        act: '3',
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
      { kind: 'breakeven', side: 'sl' },
    ];
    const market = {
      market: 'perp' as const,
      side: 'buy' as const,
      anchorPrice: '84000.5',
      tickSize: 0.1,
    };
    const ctx = { sizing: { leverage: 10 }, marginMode: 'cross' as const };
    expect(
      planStoredPerpStrategy(
        { rules, triggerPriceType: 'mark', breakevenAfterTp: false },
        market,
        ctx,
      ),
    ).toStrictEqual(
      planRulesToSpecs(rules, { ...market, source: 'mark' }, ctx),
    );
    // No stored type → the rule-list default, same as resolvePerpTemplate
    const noType = planStoredPerpStrategy(
      { rules, breakevenAfterTp: false },
      market,
      ctx,
    );
    expect(noType.ok && noType.triggerSource).toBe('last');

    const legacy = {
      takeProfit: {
        triggerType: 'market_trigger',
        execution: 'staged',
        stages: [
          { value: '2', ratio: '50' },
          { value: '4', ratio: '50' },
        ],
      } satisfies TpslRule,
      stopLoss: {
        triggerType: 'market_trigger',
        execution: 'market',
        value: '1.5',
      } satisfies TpslRule,
      breakevenAfterTp: true,
    };
    expect(planStoredPerpStrategy(legacy, market, ctx)).toStrictEqual({
      ok: true,
      specs: [],
      skipped: [],
      triggerSource: 'last',
    });
  });
});

/**
 * #1551: "第 N 档止损触发价已越过现价" named the stage by its sorted
 * position — by raw value ascending, which for price-entered stops is far →
 * near — so it could point at another row than the one the user wrote.
 */
describe('per-stage skip reasons name the stage as entered (#1551)', () => {
  const stop = (value: string, ratio: string): PerpTpslRule => ({
    kind: 'fixed',
    side: 'sl',
    basis: 'price',
    value,
    ratio,
    exec: 'market',
  });
  const optionAxis: OptionPriceAxis = {
    market: 'option',
    optionType: 'call',
    source: 'premium',
    anchorPremium: '0.01',
    refPrices: {},
    currentPremium: { premium: '0.008' },
  };
  const skippedOf = (out: ReturnType<typeof planRulesToSpecs>) =>
    out.ok ? out.skipped.map((s) => s.reason) : [`reject:${out.reason}`];

  test('option call, premium 0.008: stops [0.009, 0.005] → the crossed 0.009 is stage 0 (first as entered), not 1', () => {
    const out = planRulesToSpecs(
      [stop('0.009', '50'), stop('0.005', '50')],
      optionAxis,
    );
    expect(skippedOf(out)).toEqual(['stage_0_price_crossed']);
    // The leg that is placed keeps its execution order
    expect(
      out.ok &&
        out.specs.map((s) => [
          s.kind === 'sl' ? s.trigger?.price : undefined,
          s.kind === 'sl' ? s.stageIndex : undefined,
        ]),
    ).toEqual([['0.005', 0]]);
  });

  test('option call: stops [0.0085, 0.006, 0.007] → the crossed 0.0085 is stage 0', () => {
    const out = planRulesToSpecs(
      [stop('0.0085', '30'), stop('0.006', '30'), stop('0.007', '40')],
      optionAxis,
    );
    expect(skippedOf(out)).toEqual(['stage_0_price_crossed']);
  });

  test('perp short @ 100, TP stages [120%, 5%]: the one past zero is stage 0 (perp rules take no price basis, so sizes are what a user can enter out of order)', () => {
    const tp = (value: string): PerpTpslRule => ({
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value,
      ratio: '50',
      exec: 'market',
    });
    const out = planRulesToSpecs([tp('120'), tp('5')], {
      market: 'perp',
      side: 'sell',
      anchorPrice: '100',
      tickSize: 0.1,
      source: 'mark',
    });
    expect(skippedOf(out)).toEqual(['stage_0_beyond_zero']);
  });
});

/**
 * #1627: a perp rule list's fixed TP and fixed SL each plan on their own
 * side's trigger type; trailing legs stay on the strategy-level type; a row
 * without the per-side fields plans exactly as before.
 */
describe('per-side trigger types (#1627)', () => {
  const rules: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '2',
      ratio: '50',
      exec: 'limit',
    },
    {
      kind: 'trailing',
      side: 'tp',
      actBasis: 'change',
      act: '3',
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
  const market = {
    market: 'perp' as const,
    side: 'buy' as const,
    anchorPrice: '84000.5',
    tickSize: 0.1,
  };
  const sourcesOf = (specs: readonly ConditionalSpec[]) =>
    specs.map((s) => [
      s.kind,
      'trailing' in s && s.trailing ? 'trailing' : 'fixed',
      'trigger' in s ? s.trigger?.source : undefined,
    ]);

  test('fixed legs take their side, trailing the strategy type', () => {
    const planned = planStoredPerpStrategy(
      {
        rules,
        triggerPriceType: 'index',
        tpTriggerPriceType: 'last',
        slTriggerPriceType: 'mark',
      },
      market,
    );
    if (!planned.ok) throw new Error(planned.reason);
    expect(sourcesOf(planned.specs)).toEqual([
      ['sl', 'fixed', 'mark'],
      ['tp', 'fixed', 'last'],
      ['tp', 'trailing', 'index'],
    ]);
    expect(planned.triggerSource).toBe('index');
  });

  test('one side set: the other side falls back to triggerPriceType', () => {
    const planned = planStoredPerpStrategy(
      { rules, triggerPriceType: 'mark', tpTriggerPriceType: 'last' },
      market,
    );
    if (!planned.ok) throw new Error(planned.reason);
    expect(sourcesOf(planned.specs)).toEqual([
      ['sl', 'fixed', 'mark'],
      ['tp', 'fixed', 'last'],
      ['tp', 'trailing', 'mark'],
    ]);
  });

  test('an old row (no per-side fields) plans field-for-field as before', () => {
    for (const type of ['last', 'mark', 'index'] as const) {
      expect(
        planStoredPerpStrategy({ rules, triggerPriceType: type }, market),
      ).toStrictEqual(planRulesToSpecs(rules, { ...market, source: type }));
      // Per-side fields equal to the strategy type change nothing either
      expect(
        planStoredPerpStrategy(
          {
            rules,
            triggerPriceType: type,
            tpTriggerPriceType: type,
            slTriggerPriceType: type,
          },
          market,
        ),
      ).toStrictEqual(planRulesToSpecs(rules, { ...market, source: type }));
    }
  });

  test('off-enum stored values read as absent', () => {
    expect(
      planStoredPerpStrategy(
        {
          rules,
          triggerPriceType: 'mark',
          tpTriggerPriceType: 'bogus',
          slTriggerPriceType: null,
        },
        market,
      ),
    ).toStrictEqual(planRulesToSpecs(rules, { ...market, source: 'mark' }));
  });
});
