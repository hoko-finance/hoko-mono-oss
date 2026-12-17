import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
  type ConditionalSpec,
  type OptionTpslRule,
  optionRuleListVerdict,
  planRulesToSpecs,
} from '@hoko/schemas';
import {
  digestCases,
  digestCasesAsync,
  genReaderOptionRules,
  genReaderRules,
  PERP_PRICES,
  type Rng,
} from '../../../../packages/schemas/src/planners/rules-test-gen';
import { droppedStageSkips } from './conditional-orders';
import { attachedRatioPctOf, currentRulesOf } from './option-activity';
import { planPerpTemplateTpsl } from './perp-tpsl';
import { planOptionTpsl } from './tpsl-attach';

/**
 * #1619 pins what the api's rule-list readers produce, so taking them off
 * the single-leg lowering keeps every output: the perp carrier decision and
 * the native attach params, the option carrier reasons, the option stage
 * numbering of dropped legs, and the panel's `currentRules`. Randomized over
 * the planner suite's domain (dirty lists included: readers see rows that
 * predate a check); one digest per 500 cases. A moved digest means some
 * list now reads differently: find the case and decide before re-pinning.
 */

const N = 2_000;
const CHUNK = 500;

const PINNED: Record<string, readonly string[]> = {
  perpCarrier: [
    'e20a76dce49fb90b',
    '438c4bf83c6b61c1',
    '95291ee5bcb1a17a',
    'd775f8715bd38e14',
  ],
  optionCarrier: [
    '5ef7f71e83996612',
    '070dc2373d080348',
    '8d077cd203469e48',
    'b1b58760af5b815d',
  ],
  // Re-pinned with the entered-order numbering fix; the per-case check
  // below ("numbered as entered") shows that is the only change
  droppedStages: [
    'dc2973f8c4249d8c',
    'd357d1fd6586b332',
    '73153405e46cf986',
    '62c0aad650ce82ff',
  ],
  panelRules: [
    '1a63db0fb8d7f5cd',
    '0996cbdc3f4d9e72',
    '770a3068d88173e5',
    'e0cf0f37de44eed2',
  ],
  attachedRatio: [
    'bff0587043334418',
    'e6348d377887d2a5',
    'a1a12c0dfef19de4',
    'dc365a79d1e400cb',
  ],
};

// Dirty lists make the readers log an [ALERT] per case; keep the run quiet
let quiet: ReturnType<typeof spyOn>[] = [];
beforeAll(() => {
  quiet = [
    spyOn(console, 'error').mockImplementation(() => {}),
    spyOn(console, 'warn').mockImplementation(() => {}),
  ];
});
afterAll(() => {
  for (const s of quiet) s.mockRestore();
});

const optionRules = (g: Rng) => genReaderOptionRules(g);

/** The option carrier step as the order path runs it on a template's list */
function optionCarrier(rules: readonly OptionTpslRule[], entry: string) {
  try {
    return planOptionTpsl(
      { breakevenAfterTp: false, optionRules: rules },
      entry,
    );
  } catch (e) {
    return { threw: e instanceof Error ? e.message : String(e) };
  }
}

/** Stage numbers of crossed absolute stages, as the attach path reports them */
function droppedStages(
  rules: readonly OptionTpslRule[],
  dropped: ConditionalSpec[],
) {
  return droppedStageSkips(dropped, {
    breakevenAfterTp: false,
    optionRules: rules,
  });
}

describe('api rule-list readers (#1619 pin)', () => {
  test('perp: carrier decision, native attach params and platform legs', async () => {
    const got = await digestCasesAsync(1619_11, N, CHUNK, async (g) => {
      const rules = genReaderRules(g, PERP_PRICES);
      const known = g.pick([undefined, 10, 125]);
      return planPerpTemplateTpsl({
        template: {
          breakevenAfterTp: false,
          rules,
          triggerPriceType: g.pick([null, 'last', 'mark', 'index']),
        },
        side: g.pick(['buy', 'sell'] as const),
        qty: g.pick([0, 0.01, 2]),
        anchorPrice: g.pick(['84000.5', '100', '2.5', '0']),
        tickSize: g.pick([0, 0.1, 0.5, 0.0001]),
        marginMode: g.pick(['cross', 'isolated'] as const),
        nativeAvailable: g.rnd() < 0.7,
        leverage: {
          known,
          side: g.pick(['long', 'short'] as const),
          read: async () =>
            g.rnd() < 0.5 ? { long: 5, short: 5, perSide: false } : undefined,
        },
      });
    });
    expect(got).toEqual([...(PINNED.perpCarrier ?? [])]);
  });

  test('option: per-leg reasons the exchange carrier reports', () => {
    const got = digestCases(1619_12, N, CHUNK, (g) =>
      optionCarrier(optionRules(g), g.pick(['0.05', '120', '0'])),
    );
    expect(got).toEqual([...(PINNED.optionCarrier ?? [])]);
  });

  test('option: dropped absolute stages, pinned', () => {
    const got = digestCases(1619_13, N, CHUNK, (g) => {
      const rules = optionRules(g);
      const planned = planRulesToSpecs(
        rules,
        {
          market: 'option',
          optionType: g.pick(['call', 'put'] as const),
          source: 'premium',
          anchorPremium: g.pick(['0.05', '120']),
          refPrices: {},
        },
        {},
      );
      const dropped = planned.ok
        ? planned.specs.filter(() => g.rnd() < 0.7)
        : [];
      return droppedStages(rules, dropped);
    });
    expect(got).toEqual([...(PINNED.droppedStages ?? [])]);
  });

  /**
   * Why the droppedStages digests above moved (re-pinned with the fix): a
   * dropped stage is now numbered by the position it was **entered** at, the
   * planner's own numbering (#1551), instead of near → far. Same seeded
   * domain as the pin; the expected number is read straight off the rule
   * list in entered order, so every case — not a digest — shows the output
   * changed in exactly that one way.
   */
  test('option: dropped absolute stages are numbered as entered (the moved pin above)', () => {
    let checked = 0;
    let disagreedWithNearFar = 0;
    digestCases(1619_13, N, CHUNK, (g) => {
      const rules = optionRules(g);
      const planned = planRulesToSpecs(
        rules,
        {
          market: 'option',
          optionType: g.pick(['call', 'put'] as const),
          source: 'premium',
          anchorPremium: g.pick(['0.05', '120']),
          refPrices: {},
        },
        {},
      );
      const dropped = planned.ok
        ? planned.specs.filter(() => g.rnd() < 0.7)
        : [];
      const got = droppedStages(rules, dropped);
      const verdict = optionRuleListVerdict(rules);
      const expected = dropped.flatMap((spec) => {
        if (spec.kind !== 'tp' && spec.kind !== 'sl') return [];
        if (spec.stageIndex === undefined || !spec.trigger?.absolute) return [];
        const level = Number(spec.trigger.price);
        const staged = verdict.ok && verdict[spec.kind].mode === 'staged';
        const entered = rules.filter(
          (r) => r.side === spec.kind && r.kind === 'fixed',
        );
        const at = staged
          ? entered.findIndex(
              (r) =>
                r.kind === 'fixed' &&
                r.basis === 'price' &&
                Math.abs(Number(r.value) - level) <=
                  1e-9 * Math.max(1, Math.abs(level)),
            )
          : -1;
        if (at >= 0 && at !== spec.stageIndex) disagreedWithNearFar++;
        return [
          {
            leg:
              spec.kind === 'tp'
                ? ('takeProfit' as const)
                : ('stopLoss' as const),
            stage: (at >= 0 ? at : spec.stageIndex) + 1,
            reason: 'price_crossed' as const,
          },
        ];
      });
      expect(got).toEqual(expected);
      checked += expected.length;
      return got;
    });
    // The domain does exercise both cases
    expect(checked).toBeGreaterThan(0);
    expect(disagreedWithNearFar).toBeGreaterThan(0);
  });

  test("option panel: currentRules' frozen fallback", () => {
    const got = digestCases(1619_14, N, CHUNK, (g) => {
      const stored = { breakevenAfterTp: false, optionRules: optionRules(g) };
      const current = g.maybe(0.3, () => ({
        breakevenAfterTp: false,
        optionRules: optionRules(g),
      }));
      const attached = (['takeProfit', 'stopLoss'] as const)
        .filter(() => g.rnd() < 0.2)
        .map((leg) => ({ leg }));
      const legs = (['tp', 'sl'] as const)
        .filter(() => g.rnd() < 0.6)
        .map((kind) => ({
          kind,
          spec: { kind, execution: { type: 'market' } },
        }));
      return currentRulesOf(
        {
          tpsl: {
            rules: stored,
            ...(current ? { currentRules: current } : {}),
            attached,
          },
        } as unknown as Parameters<typeof currentRulesOf>[0],
        legs as unknown as Parameters<typeof currentRulesOf>[1],
      );
    });
    expect(got).toEqual([...(PINNED.panelRules ?? [])]);
  });

  test('option panel: exchange-attached coverage', () => {
    const got = digestCases(1619_15, N, CHUNK, (g) =>
      attachedRatioPctOf({
        breakevenAfterTp: false,
        optionRules: optionRules(g),
      }),
    );
    expect(got).toEqual([...(PINNED.attachedRatio ?? [])]);
  });
});
