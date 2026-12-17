/**
 * Locks the rule-list model of option "自定义" (custom) TP/SL by **behavior**
 * (apps/web/src/lib/option-custom-rules.ts).
 *
 * ## Origin of these checks (#267 / #270 → #325)
 *
 * This was originally an old two-sentence form (`custom-tpsl-form.tsx` +
 * `lib/custom-tpsl-draft.ts`); #325 replaced it with the same rule cards as
 * perps. The same-named checks moved along — **they check behavior, not
 * source text**: there used to be a `web-custom-tpsl-per-leg-source.test.ts`
 * guarding "don't lift the source back to strategy level" with source-text
 * assertions, unreliable both ways (Biome reformatting made it falsely red;
 * writing the strategy-level source as
 * `useState<OptionTriggerPriceSource | undefined>` kept it falsely green),
 * and it was deleted along with the old form. In the rule-list model every
 * rule carries its own `src`, so "changing one doesn't touch another" is a
 * structural guarantee; the component level is covered by the render tests
 * in `option-custom-rules-form.test.tsx`.
 *
 * ## The #267 incident
 *
 * An existing order with TP anchored on premium 0.192 → 0.25 (+30.21%) and
 * SL anchored on the underlying index price −30% went through "更换策略 →
 * 自定义…" (Change strategy → Custom…). The old implementation had a single
 * strategy-level source, prefilled from the SL leg, so the submitted TP leg
 * became `triggerPriceSource='underlying', value='30.21'` and was rebuilt at
 * an index price of 81,106 × 1.3021 ≈ 105,470 — orders of magnitude off,
 * without a word on screen.
 */

import { describe, expect, test } from 'bun:test';
import {
  BREAKEVEN_BLOCKER_MESSAGE,
  type TpslRule,
  type TpslRulesUpsert,
  tpslRulesUpsert,
} from '@hoko/schemas';
import {
  crossTriggerPrice,
  DEFAULT_OPTION_SOURCE,
  draftsBreakevenBlocker,
  draftsFromUpsert,
  inheritedSource,
  premiumSideRef,
  draftsToRuleList as submitDrafts,
} from '@/lib/option-custom-rules';
import { OPTION_RULES_LOWER_REASON_TEXT } from '@/lib/option-rule-gate';
import {
  newRule,
  type PositionRuleDraft,
  ruleComplete,
} from '@/lib/position-tpsl-rules';
import {
  optionRulesOfLegs,
  optionStrategyLegs,
} from '../../../../packages/schemas/src/planners/legs-testkit';

/**
 * Since #1491 phase ② the form submits the rule list itself
 * (`optionRules`). These checks were written against the single legs it
 * used to submit, and they still hold on the list's single-leg view
 * (`optionStrategyLegs`, rebuilt from the side shapes the server reads since
 * #1619) — so they run on that view; what goes on the wire is pinned
 * separately below ("submits the rule list").
 */
const draftsToRuleList = (
  rules: PositionRuleDraft[],
  breakeven: boolean,
): ReturnType<typeof submitDrafts> => {
  const out = submitDrafts(rules, breakeven);
  return out?.ok ? { ok: true, rules: optionStrategyLegs(out.rules) } : out;
};

const rule = (r: Partial<TpslRule>): TpslRule => ({
  triggerType: 'market_trigger',
  value: '30',
  execution: 'limit',
  ...r,
});

/**
 * Prefill from a case stated in single-leg notation: the form takes a stored
 * rule list (#1619: the single-leg refill is gone), so the case is raised to
 * the list the order panel would hand back
 */
const prefill = (initial: TpslRulesUpsert | undefined) =>
  draftsFromUpsert(
    initial && {
      breakevenAfterTp: false,
      optionRules: optionRulesOfLegs(initial),
    },
  );

/**
 * A round trip through the form: prefill → submit unchanged (the user
 * changed nothing)
 */
const roundTrip = (initial: TpslRulesUpsert | undefined) => {
  const seed = prefill(initial);
  const out = draftsToRuleList(seed.rules, seed.breakevenAfterTp);
  return out?.ok ? out.rules : undefined;
};
/** Rule drafts only (the prefill shape checks are written against it) */
const seedOf = (initial: TpslRulesUpsert | undefined) => prefill(initial).rules;
/** Draft → submit (breakeven off by default) */
const submit = (rules: PositionRuleDraft[], breakeven = false) =>
  draftsToRuleList(rules, breakeven);

/**
 * What the editor does when changing one rule: patch by id, leave the rest
 * as is (PositionTpslEditor.set)
 */
const patch = (
  rules: PositionRuleDraft[],
  id: string,
  p: Partial<PositionRuleDraft>,
) => rules.map((r) => (r.id === id ? { ...r, ...p } : r));

describe('prefill: each rule copies its own source', () => {
  test('mixed sources come out as is — the TP stays on the premium track instead of following the SL (the original #267 bug)', () => {
    const out = roundTrip({
      takeProfit: rule({ value: '30.21', triggerPriceSource: 'premium' }),
      stopLoss: rule({ value: '30', triggerPriceSource: 'underlying' }),
      breakevenAfterTp: false,
    });
    expect(out?.takeProfit?.triggerPriceSource).toBe('premium');
    expect(out?.takeProfit?.value).toBe('30.21');
    expect(out?.stopLoss?.triggerPriceSource).toBe('underlying');
    expect(out?.stopLoss?.value).toBe('30');
  });

  test('the reverse works too: cross-instrument TP, premium SL', () => {
    const out = roundTrip({
      takeProfit: rule({ triggerPriceSource: 'perp_mark' }),
      stopLoss: rule({ triggerPriceSource: 'premium' }),
      breakevenAfterTp: false,
    });
    expect(out?.takeProfit?.triggerPriceSource).toBe('perp_mark');
    expect(out?.stopLoss?.triggerPriceSource).toBe('premium');
  });

  test('spot on legacy legs is folded into underlying (same number; the form never shows spot)', () => {
    const [r] = seedOf({
      takeProfit: rule({ triggerPriceSource: 'spot' }),
      breakevenAfterTp: false,
    });
    expect(r?.src).toBe('underlying');
  });

  test('default source is premium (same basis as planRulesToSpecs on the server)', () => {
    expect(DEFAULT_OPTION_SOURCE).toBe('premium');
    const [r] = seedOf({
      takeProfit: rule({}),
      breakevenAfterTp: false,
    });
    expect(r?.src).toBe('premium');
  });

  test('with only one leg the list has only one rule; no empty rule is made up for the other side', () => {
    const initial: TpslRulesUpsert = {
      stopLoss: rule({ triggerPriceSource: 'underlying' }),
      breakevenAfterTp: false,
    };
    const rules = seedOf(initial);
    expect(rules.map((r) => r.side)).toEqual(['sl']);
    expect(roundTrip(initial)?.takeProfit).toBeUndefined();
  });

  // A single-tier leg lifts into one rule that "closes the whole position"
  // (staged legs carry each tier's own ratio; see the next describe)
  test('the ratio of a single-stage leg is filled as 100', () => {
    const rules = seedOf({
      takeProfit: rule({}),
      stopLoss: rule({}),
      breakevenAfterTp: false,
    });
    expect(rules.map((r) => r.qty)).toEqual(['100', '100']);
  });

  test('limit concession and execution are copied too; staged / trailing are never misreported as limit', () => {
    const [lim] = seedOf({
      takeProfit: rule({ execution: 'limit', limitOffset: '0.5' }),
      breakevenAfterTp: false,
    });
    expect(lim?.exec).toBe('limit');
    expect(lim?.limit).toBe('0.5');
    const [mkt] = seedOf({
      takeProfit: rule({ execution: 'market' }),
      breakevenAfterTp: false,
    });
    expect(mkt?.exec).toBe('market');
    // A staged leg lifts into several fixed rules on the same side, each
    // tier at market (calling it "限价" (limit) would show the user a fact
    // that doesn't exist on this leg)
    const staged = seedOf({
      takeProfit: rule({
        execution: 'staged',
        value: undefined,
        stages: [
          { value: '20', ratio: '50' },
          { value: '50', ratio: '50' },
        ],
      }),
      breakevenAfterTp: false,
    });
    expect(staged.map((r) => [r.pct, r.qty, r.exec])).toEqual([
      ['20', '50', 'market'],
      ['50', '50', 'market'],
    ]);
  });
});

describe('submit: the source is taken only from the rule itself', () => {
  test('changing the source of one rule does not touch another (a structural guarantee of the list model)', () => {
    const rules = seedOf({
      takeProfit: rule({ triggerPriceSource: 'premium' }),
      stopLoss: rule({ triggerPriceSource: 'premium' }),
      breakevenAfterTp: false,
    });
    const tpId = rules.find((r) => r.side === 'tp')?.id ?? '';
    const out = submit(patch(rules, tpId, { src: 'perp' }));
    expect(out?.ok && out.rules.takeProfit?.triggerPriceSource).toBe('perp');
    expect(out?.ok && out.rules.stopLoss?.triggerPriceSource).toBe('premium');
  });

  test('no rules at all → undefined (callers disable the submit button on it)', () => {
    expect(submit([])).toBeUndefined();
    /**
     * "Offset empty / 0" isn't blocked at the lowering layer: that's a
     * completeness check belonging to
     * `ruleComplete(r, 'offsetPct', 'relative')` (the form runs it before
     * lowering). Checking it here too means two places judging it, which
     * diverge sooner or later.
     */
    const zero = newRule('tp', 'fixed', {
      src: 'premium',
      pct: '0',
      qty: '100',
    });
    expect(ruleComplete(zero, 'offsetPct', 'relative')).toBe(false);
  });

  test('empty concession does not send an empty string (empty = no concession, placed at the reference price at trigger time)', () => {
    const r = newRule('tp', 'fixed', {
      src: 'premium',
      pct: '30',
      exec: 'limit',
      limit: '  ',
    });
    const out = submit([r]);
    expect(out?.ok && out.rules.takeProfit).not.toHaveProperty('limitOffset');
  });

  test('single-stage TP with breakeven cannot be lowered (the first stage closes everything, nothing left to protect)', () => {
    const rules = seedOf({
      takeProfit: rule({ execution: 'market' }),
      stopLoss: rule({ execution: 'market' }),
      breakevenAfterTp: false,
    });
    const out = submit(rules, true);
    // The lowering function itself lets it through (SL present, source is
    // premium); it's blocked by the schema's checkBreakeven, and the form
    // grays out the toggle as "TP isn't staged" — this locks down that the
    // lowered output really isn't staged
    expect(out?.ok && out.rules.takeProfit?.execution).toBe('market');
  });

  test('throws when the source cannot be expressed instead of falling back to the default (falling back = silently switching source)', () => {
    // Perp leg sources never reach this form; if one does, blow up rather
    // than silently rebuild on the premium axis
    const r = newRule('tp', 'fixed', { src: 'mark', pct: '30', qty: '100' });
    expect(() => submit([r])).toThrow();
  });
});

describe('lowering: staged / trailing / breakeven (#326)', () => {
  const fixed = (
    side: 'tp' | 'sl',
    pct: string,
    qty: string,
    init: Partial<PositionRuleDraft> = {},
  ) =>
    newRule(side, 'fixed', {
      src: 'premium',
      basis: 'change',
      pct,
      qty,
      exec: 'market',
      ...init,
    });
  const trail = (side: 'tp' | 'sl', act: string, cb: string, qty: string) =>
    newRule(side, 'trailing', {
      src: 'premium',
      basis: 'change',
      pct: act,
      cb,
      qty,
      exec: 'market',
    });

  test('several fixed rules on one side → staged (stages ordered by increasing move)', () => {
    const out = submit([fixed('tp', '20', '40'), fixed('tp', '60', '60')]);
    expect(out?.ok && out.rules.takeProfit).toMatchObject({
      execution: 'staged',
      stages: [
        { value: '20', ratio: '40' },
        { value: '60', ratio: '60' },
      ],
      triggerPriceSource: 'premium',
    });
  });

  /**
   * #730: staged TP tiers may be limit (previously both sides were always
   * market and this asserted it couldn't be lowered); staged SL tiers are
   * still rejected, with the reason code from the schema.
   */
  test('limit chosen for a staged TP stage → that stage carries execution / concession; limit on a staged SL stage is still rejected', () => {
    const out = submit([
      fixed('tp', '20', '40', { exec: 'limit', limit: '1' }),
      fixed('tp', '60', '60'),
    ]);
    expect(out?.ok && out.rules.takeProfit?.stages).toEqual([
      { value: '20', ratio: '40', execution: 'limit', limitOffset: '1' },
      { value: '60', ratio: '60' },
    ]);
    expect(
      submit([
        fixed('sl', '20', '40', { exec: 'limit', limit: '1' }),
        fixed('sl', '60', '60'),
      ]),
    ).toEqual({
      ok: false,
      side: 'sl',
      reason: 'staged_limit_unsupported',
    });
  });

  test('two stages with the same move cannot be lowered (triggering at the same moment = one rule split in two)', () => {
    const out = submit([fixed('tp', '20', '40'), fixed('tp', '20', '60')]);
    expect(out).toEqual({ ok: false, side: 'tp', reason: 'duplicate_trigger' });
  });

  /**
   * #734: SL-side trailing tracks from entry — the card has no activation
   * cell, and a leftover value in the draft must not be carried over (the
   * planner doesn't read it either; carrying it would just store a number
   * invisible in the UI).
   */
  test('SL trailing → trailing leg without value; an empty activation move still counts as complete', () => {
    for (const act of ['', '60']) {
      const out = submit([trail('sl', act, '6', '100')]);
      expect(out?.ok && out.rules.stopLoss).toEqual({
        triggerType: 'market_trigger',
        execution: 'trailing',
        trailingOffset: '6',
        triggerPriceSource: 'premium',
      });
    }
  });

  test('a single trailing rule → trailing leg; rejected unless it closes 100%', () => {
    const ok = submit([trail('tp', '60', '6', '100')]);
    expect(ok?.ok && ok.rules.takeProfit).toMatchObject({
      execution: 'trailing',
      value: '60',
      trailingOffset: '6',
    });
    expect(submit([trail('tp', '60', '6', '80')])).toEqual({
      ok: false,
      side: 'tp',
      reason: 'partial_ratio',
    });
  });

  /**
   * #736: fixed + trailing on the TP side = staged + trailing finish
   * (previously options hit mixed_kinds); mixing on the SL side is still
   * rejected.
   */
  test('fixed TP + trailing → staged + trailing final leg; mixing on the SL side is still rejected', () => {
    const out = submit([fixed('tp', '20', '50'), trail('tp', '60', '6', '50')]);
    expect(out?.ok && out.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '20', ratio: '50' }],
      trailingTail: { value: '60', trailingOffset: '6', ratio: '50' },
      triggerPriceSource: 'premium',
    });
    expect(
      submit([fixed('sl', '20', '50'), trail('sl', '', '6', '50')]),
    ).toEqual({ ok: false, side: 'sl', reason: 'mixed_kinds' });
  });

  test('two rules on one side with different sources → rejected, naming the side', () => {
    const out = submit([
      fixed('tp', '20', '40'),
      fixed('tp', '60', '60', { src: 'underlying' }),
    ]);
    expect(out).toEqual({ ok: false, side: 'tp', reason: 'mixed_sources' });
  });

  test('each side using its own source is still allowed (the #267 check still holds after the relaxation)', () => {
    const out = submit([
      fixed('tp', '20', '100'),
      fixed('sl', '30', '100', { src: 'underlying' }),
    ]);
    expect(out?.ok && out.rules.takeProfit?.triggerPriceSource).toBe('premium');
    expect(out?.ok && out.rules.stopLoss?.triggerPriceSource).toBe(
      'underlying',
    );
  });

  test('breakeven: holds with staged TP, with or without a premium SL', () => {
    const staged = [fixed('tp', '20', '40'), fixed('tp', '60', '60')];
    const ok = submit([...staged, fixed('sl', '30', '100')], true);
    expect(ok?.ok && ok.rules.breakevenAfterTp).toBe(true);
    // No SL leg (#1645): breakeven stands alone, the backstop is the stop
    const bare = submit(staged, true);
    expect(bare?.ok && bare.rules.breakevenAfterTp).toBe(true);
    expect(bare?.ok && bare.rules.stopLoss).toBeUndefined();
    // SL triggers on the underlying price: the trigger price and the
    // breakeven price aren't comparable
    expect(
      submit(
        [...staged, fixed('sl', '30', '100', { src: 'underlying' })],
        true,
      ),
    ).toEqual({
      ok: false,
      side: 'sl',
      reason: 'breakeven_requires_premium',
    });
  });

  test('the breakeven rule is excluded from the "mixed sources on one side" check (it never triggers, only moves the line)', () => {
    const out = submit(
      [
        fixed('tp', '20', '40'),
        fixed('tp', '60', '60'),
        fixed('sl', '30', '100'),
      ],
      true,
    );
    expect(out?.ok).toBe(true);
  });

  test('prefill lifting: staged TP + breakeven survive a round trip without losing information', () => {
    const initial = {
      takeProfit: rule({
        triggerPriceSource: 'premium' as const,
        value: undefined,
        execution: 'staged' as const,
        stages: [
          { value: '20', ratio: '40' },
          { value: '60', ratio: '60' },
        ],
      }),
      stopLoss: rule({
        triggerPriceSource: 'premium' as const,
        value: '30',
        execution: 'market' as const,
      }),
      breakevenAfterTp: true,
    };
    const seed = prefill(initial);
    expect(seed.breakevenAfterTp).toBe(true);
    const back = draftsToRuleList(seed.rules, seed.breakevenAfterTp);
    expect(back?.ok && back.rules).toMatchObject({
      takeProfit: { execution: 'staged' },
      stopLoss: { execution: 'market', value: '30' },
      breakevenAfterTp: true,
    });
  });
});

describe('source of a new rule: inherits the one already in the list (#270 item 3)', () => {
  test('an existing rule using the underlying index price → the new rule lands on the same source', () => {
    const rules = seedOf({
      stopLoss: rule({ triggerPriceSource: 'underlying' }),
      breakevenAfterTp: false,
    });
    expect(inheritedSource(rules)).toBe('underlying');
  });

  test('empty list → the default premium axis', () => {
    expect(inheritedSource([])).toBe('premium');
  });

  test('perp sources never leak onto option legs (falls back to the default when a caller passes the wrong form)', () => {
    expect(inheritedSource([newRule('tp', 'fixed', { src: 'mark' })])).toBe(
      'premium',
    );
  });
});

describe('absolute trigger price of cross-instrument legs (#270 item 2)', () => {
  // Same structure as the server's planRulesToSpecs: the favorable
  // direction is up for calls, down for puts; TP sits on the favorable side,
  // SL on the unfavorable side
  test('call: TP above, SL below', () => {
    const ref = 100_000;
    expect(
      crossTriggerPrice({ ref, pct: '30', kind: 'tp', isPut: false }),
    ).toBe(130_000);
    expect(
      crossTriggerPrice({ ref, pct: '30', kind: 'sl', isPut: false }),
    ).toBe(70_000);
  });

  test('put: the whole direction flips', () => {
    const ref = 100_000;
    expect(crossTriggerPrice({ ref, pct: '30', kind: 'tp', isPut: true })).toBe(
      70_000,
    );
    expect(crossTriggerPrice({ ref, pct: '30', kind: 'sl', isPut: true })).toBe(
      130_000,
    );
  });

  test('the 30.21% from the #267 incident: at an index price of 81,106 it comes out around 105,568', () => {
    const px = crossTriggerPrice({
      ref: 81_106,
      pct: '30.21',
      kind: 'tp',
      isPut: false,
    });
    expect(px).toBeCloseTo(105_608.13, 1);
  });

  test('no reference price / no move entered → undefined (callers honestly say "Unavailable" instead of inventing a number)', () => {
    expect(
      crossTriggerPrice({
        ref: undefined,
        pct: '30',
        kind: 'tp',
        isPut: false,
      }),
    ).toBeUndefined();
    expect(
      crossTriggerPrice({ ref: 0, pct: '30', kind: 'tp', isPut: false }),
    ).toBeUndefined();
    expect(
      crossTriggerPrice({ ref: 100, pct: '', kind: 'tp', isPut: false }),
    ).toBeUndefined();
  });

  test('results ≤ 0 give 0 (the server skips it as trigger_beyond_zero and the protection cannot be placed)', () => {
    expect(
      crossTriggerPrice({ ref: 100, pct: '100', kind: 'sl', isPut: false }),
    ).toBe(0);
    expect(
      crossTriggerPrice({ ref: 100, pct: '150', kind: 'tp', isPut: true }),
    ).toBe(0);
  });
});

describe('reason copy for failed lowering: carries no side itself', () => {
  /**
   * The side is always added by the caller (`sideNote`'s `{side}：{why}`);
   * writing it again in the reason copy produces self-contradiction: when
   * `mixed_kinds` reused the perp text with a hard-coded "止损侧" (SL side),
   * adding fixed + trailing rules on the option TP side showed
   * "止盈：**止损侧**固定与移动规则混排" (TP: **SL side** mixes fixed and
   * trailing rules).
   *
   * Fixed + trailing on the TP side is the allowed "trailing finish" (perps;
   * options since #736), so only the SL side hits this reason code.
   *
   * This checks **the contents of those dictionary strings**, not source
   * text: reformatting doesn't affect it, and "copying a sided perp message
   * while adding a reason code" gets caught on the spot.
   */
  test('no reason copy calls itself "TP side" / "SL side"', () => {
    const named = Object.entries(OPTION_RULES_LOWER_REASON_TEXT).filter(
      ([, text]) => text.includes('止盈侧') || text.includes('止损侧'),
    );
    expect(named).toEqual([]);
  });

  test('mixing on the SL side really reaches mixed_kinds (the previous check is not vacuous)', () => {
    const out = draftsToRuleList(
      [
        newRule('sl', 'fixed', {
          src: 'premium',
          basis: 'change',
          pct: '20',
          qty: '50',
          exec: 'market',
        }),
        newRule('sl', 'trailing', {
          src: 'premium',
          basis: 'change',
          pct: '',
          cb: '6',
          qty: '50',
          exec: 'market',
        }),
      ],
      false,
    );
    expect(out).toEqual({ ok: false, side: 'sl', reason: 'mixed_kinds' });
  });
});

/**
 * Rules filled "按价格" (by price) (Issue #492): a draft's `byPrice` +
 * `trigger` submits as `tpslRule.triggerPrice` (not converted to an offset),
 * and prefill maps it back to `byPrice`.
 */
describe('entered by price: submits triggerPrice, prefill restores byPrice', () => {
  test('submit: a byPrice rule lands as triggerPrice without value', () => {
    const out = submit([
      newRule('tp', 'fixed', {
        id: 'p1',
        src: 'underlying',
        basis: 'change',
        byPrice: true,
        trigger: '82000',
        pct: '',
        qty: '100',
        exec: 'limit',
      }),
      newRule('sl', 'fixed', {
        id: 's1',
        src: 'underlying',
        basis: 'change',
        pct: '30',
        qty: '100',
        exec: 'market',
      }),
    ]);
    if (!out?.ok) throw new Error('expected ok');
    expect(out.rules.takeProfit).toEqual({
      triggerType: 'market_trigger',
      execution: 'limit',
      triggerPrice: '82000',
      triggerPriceSource: 'underlying',
    });
    expect(out.rules.stopLoss).toMatchObject({ value: '30' });
  });

  test('prefill: a triggerPrice rule → byPrice=true, trigger=that price, pct empty', () => {
    const [draft] = seedOf({
      takeProfit: rule({
        value: undefined,
        triggerPrice: '82000',
        triggerPriceSource: 'underlying',
      }),
      breakevenAfterTp: false,
    });
    expect(draft).toMatchObject({
      side: 'tp',
      src: 'underlying',
      byPrice: true,
      trigger: '82000',
      pct: '',
      qty: '100',
      exec: 'limit',
    });
    // Nothing lost in a round trip: submitting unchanged yields the same
    // price
    expect(
      roundTrip({
        takeProfit: rule({
          value: undefined,
          triggerPrice: '82000',
          triggerPriceSource: 'underlying',
        }),
        breakevenAfterTp: false,
      })?.takeProfit,
    ).toMatchObject({ triggerPrice: '82000' });
  });

  test('completeness: byPrice checks whether trigger is filled, not pct', () => {
    const byPrice = newRule('tp', 'fixed', {
      src: 'underlying',
      byPrice: true,
      trigger: '82000',
      pct: '',
      qty: '100',
    });
    expect(ruleComplete(byPrice, 'offsetPct', 'relative')).toBe(true);
    expect(
      ruleComplete({ ...byPrice, trigger: '' }, 'offsetPct', 'relative'),
    ).toBe(false);
    // Offset mode still looks at pct
    expect(
      ruleComplete(
        { ...byPrice, byPrice: false, trigger: '', pct: '30' },
        'offsetPct',
        'relative',
      ),
    ).toBe(true);
  });
});

describe('premiumSideRef (absolute premium trigger side reference)', () => {
  test('unfilled order: the entry', () => {
    expect(premiumSideRef('premium', 0.01, false, 0.014)).toBe(0.01);
  });
  test('filled, mark rule: the live mark, entry while it loads', () => {
    expect(premiumSideRef('premium', 0.01, true, 0.014)).toBe(0.014);
    expect(premiumSideRef('premium', 0.01, true, undefined)).toBe(0.01);
  });
  test('filled, last-price rule: not judged on the client', () => {
    expect(premiumSideRef('premium_last', 0.01, true, 0.014)).toBeUndefined();
  });
});

/**
 * #1480: the option forms judge breakeven with the shared definition
 * (`draftsBreakevenBlocker` → `perpRulesBreakevenBlocker`) instead of "TP
 * lowered to staged". Locked against what the server actually does with the
 * lowered payload (`tpslRulesUpsert`'s `checkBreakeven`): for every shape
 * that lowers, "the form allows breakeven" ⇔ "the server accepts it" — so
 * the form neither grays out a valid combination nor lets a 422 through.
 */
describe('breakeven: the form criterion agrees with the server on every lowerable shape (#1480)', () => {
  const fixed = (side: 'tp' | 'sl', pct: string, qty: string) =>
    newRule(side, 'fixed', {
      src: 'premium',
      basis: 'change',
      pct,
      qty,
      exec: 'market',
    });
  const trail = (side: 'tp' | 'sl', qty: string) =>
    newRule(side, 'trailing', {
      src: 'premium',
      basis: 'change',
      pct: side === 'tp' ? '30' : '',
      cb: '5',
      qty,
      exec: 'market',
    });
  const sl = fixed('sl', '30', '100');
  const cases: [string, PositionRuleDraft[], boolean][] = [
    ['one TP 100% + SL', [fixed('tp', '30', '100'), sl], false],
    ['one TP 50% + SL', [fixed('tp', '30', '50'), sl], true],
    [
      'two TPs 40/60 + SL',
      [fixed('tp', '20', '40'), fixed('tp', '60', '60'), sl],
      true,
    ],
    [
      'two TPs 50/30 + SL',
      [fixed('tp', '20', '50'), fixed('tp', '60', '30'), sl],
      true,
    ],
    ['trailing TP 100% + SL', [trail('tp', '100'), sl], false],
    [
      'TP stage + trailing tail + SL',
      [fixed('tp', '20', '50'), trail('tp', '50'), sl],
      true,
    ],
    [
      'one TP 50% + trailing SL',
      [fixed('tp', '30', '50'), trail('sl', '100')],
      true,
    ],
    ['SL only', [sl], false],
  ];
  test.each(cases)('%s', (_name, rules, holds) => {
    expect(draftsBreakevenBlocker(rules) === null).toBe(holds);
    const lowered = draftsToRuleList(rules, true);
    // Where lowering itself rejects, the shared criterion must not claim
    // breakeven holds there either
    if (!lowered?.ok) {
      expect(holds).toBe(false);
      return;
    }
    // The server validates the submitted rule list (#1491 phase ④ refuses
    // the single legs), checking breakeven on its lowered twin
    const submitted = submitDrafts(rules, true);
    if (!submitted?.ok) throw new Error('lowered above, so submits too');
    const parsed = tpslRulesUpsert.safeParse(submitted.rules);
    const beIssue =
      !parsed.success &&
      parsed.error.issues.some((i) =>
        Object.values(BREAKEVEN_BLOCKER_MESSAGE).includes(i.message),
      );
    expect(!beIssue).toBe(holds);
    expect(parsed.success).toBe(holds);
  });

  test('the modify dialog passes coins converted to ratios; empty ratio counts as 0', () => {
    // 0.5 coins of a 0.5 position: by `qty` it'd read as 0.5%, by the
    // converter it is the whole position
    const coins = [fixed('tp', '30', '0.5'), sl];
    expect(draftsBreakevenBlocker(coins)).toBeNull();
    expect(draftsBreakevenBlocker(coins, () => '100')).toBe('tp_closes_all');
    expect(draftsBreakevenBlocker([fixed('tp', '30', ''), sl])).toBeNull();
  });
});

describe('submits the rule list (#1491 phase ②)', () => {
  test('each rule carries its own source; breakeven is a rule, not the flag', () => {
    const rules = prefill({
      takeProfit: rule({
        execution: 'staged',
        value: undefined,
        triggerPriceSource: 'perp',
        stages: [
          { value: '20', ratio: '50' },
          { value: '40', ratio: '50' },
        ],
      }),
      stopLoss: rule({ execution: 'market', value: '30' }),
      breakevenAfterTp: true,
    });
    const out = submitDrafts(rules.rules, rules.breakevenAfterTp);
    expect(out?.ok).toBe(true);
    if (!out?.ok) return;
    expect(out.rules.breakevenAfterTp).toBe(false);
    expect(out.rules.takeProfit).toBeUndefined();
    expect(
      out.rules.optionRules?.map((r) => [
        r.side,
        r.kind,
        r.kind === 'breakeven' ? undefined : r.source,
      ]),
    ).toEqual([
      ['tp', 'fixed', 'perp'],
      ['tp', 'fixed', 'perp'],
      ['sl', 'fixed', 'premium'],
      ['sl', 'breakeven', undefined],
    ]);
    expect(tpslRulesUpsert.safeParse(out.rules).success).toBe(true);
    // Reopening the dialog with what was submitted restores the same cards
    const again = draftsFromUpsert(out.rules);
    expect(again.breakevenAfterTp).toBe(true);
    expect(submitDrafts(again.rules, true)).toEqual(out);
  });
});
