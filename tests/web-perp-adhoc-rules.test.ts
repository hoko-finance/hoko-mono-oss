/**
 * The perp order panel's "自定义…" (Custom…) (Issue #444): converting the
 * dialog draft → one-off strategy rules (apps/web/src/lib/perp-adhoc-rules.ts).
 *
 * The stored magnitudes are converted back to trigger prices by the server
 * using the anchor at order time, so a mistake here doesn't show as an error
 * but as an SL placed somewhere else: long/short flipped, ROE not divided by
 * leverage, coin amounts not converted to a ratio — each quietly misplaces
 * the line. What's locked is "converting back equals the price the user saw
 * in the dialog".
 */
import { describe, expect, test } from 'bun:test';
import {
  PERP_NEW_RULE_DEFAULTS,
  perpRulesShape,
  perpRuleTriggerSources,
} from '@hoko/schemas';
import { planPerpTpsl } from '../apps/api/src/lib/perp-tpsl';
import {
  adhocBreakevenBlocker,
  adhocNewRuleInit,
  adhocRulesToDrafts,
  draftsToAdhocRules,
  rebaseAdhocDrafts,
} from '../apps/web/src/lib/perp-adhoc-rules';
import {
  perpPreviewAnchor,
  perpTpslPreviewAnchor,
} from '../apps/web/src/lib/perp-preview-anchor';
import {
  newRule,
  type PositionCtx,
  triggerFromPct,
} from '../apps/web/src/lib/position-tpsl-rules';
import { lowerPerpRules } from '../packages/schemas/src/planners/legs-testkit';

const LONG: PositionCtx = { entry: 100, lev: 10, qty: 2, long: true };
const SHORT: PositionCtx = { ...LONG, long: false };

const fixed = (
  side: 'tp' | 'sl',
  trigger: string,
  over: Parameters<typeof newRule>[2] = {},
) =>
  newRule(side, 'fixed', {
    trigger,
    pct: '0',
    qty: '100',
    qtyPct: true,
    src: 'mark',
    // Market unless a case says otherwise: these cases are about prices and
    // sources, not the new-rule execution default (#1628, own test)
    exec: 'market',
    ...over,
  });

describe('draftsToAdhocRules', () => {
  test('long: TP 110 / SL 95 → price change 10 / 5', () => {
    const r = draftsToAdhocRules([fixed('tp', '110'), fixed('sl', '95')], LONG);
    expect(r).toEqual({
      ok: true,
      // No trailing rule: the strategy-level type is only a fallback, and
      // each side's fixed rules carry their own (#1629)
      triggerPriceType: 'last',
      tpTriggerPriceType: 'mark',
      slTriggerPriceType: 'mark',
      rules: [
        {
          kind: 'fixed',
          side: 'tp',
          basis: 'change',
          value: '10',
          ratio: '100',
          exec: 'market',
        },
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '5',
          ratio: '100',
          exec: 'market',
        },
      ],
    });
  });

  test('short: direction flipped, TP 90 / SL 105 → 10 / 5', () => {
    const r = draftsToAdhocRules(
      [fixed('tp', '90'), fixed('sl', '105')],
      SHORT,
    );
    expect(r.ok && r.rules.map((x) => x.kind === 'fixed' && x.value)).toEqual([
      '10',
      '5',
    ]);
  });

  test('stored magnitudes hold for both directions: the same rules converted back with a short anchor land on the opposite side', () => {
    const r = draftsToAdhocRules([fixed('tp', '110'), fixed('sl', '95')], LONG);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const shaped = perpRulesShape(r.rules);
    expect(shaped.ok).toBe(true);
    if (!shaped.ok) return;
    // The server order path's conversion (what follows resolvePerpTemplate)
    const trig = (side: 'buy' | 'sell') => {
      const p = planPerpTpsl(shaped, '100', side, 0.1, 'mark');
      return p.ok ? p.plan.legs.map((l) => Number(l.triggerPrice)) : p.reason;
    };
    expect(trig('buy')).toEqual([110, 95]);
    expect(trig('sell')).toEqual([90, 105]);
  });

  test('trigger price on the wrong side: rejected (long take-profit below the anchor)', () => {
    expect(draftsToAdhocRules([fixed('tp', '99')], LONG)).toEqual({
      ok: false,
      reason: 'wrong_side',
    });
  });

  test('the coin size track converts to a ratio of the size of this order: closing 1 of 2 contracts = 50%', () => {
    const r = draftsToAdhocRules(
      [
        fixed('tp', '110', { qty: '1', qtyPct: false }),
        fixed('tp', '120', { qty: '1', qtyPct: false }),
      ],
      LONG,
    );
    expect(
      r.ok && r.rules.map((x) => x.kind !== 'breakeven' && x.ratio),
    ).toEqual(['50', '50']);
  });

  test('coin size over the size of this order: rejected', () => {
    expect(
      draftsToAdhocRules(
        [fixed('tp', '110', { qty: '3', qtyPct: false })],
        LONG,
      ),
    ).toEqual({ ok: false, reason: 'bad_ratio' });
  });

  test('trailing rule: activation ROE divided by leverage becomes price change (20% ROI @10x = 2%)', () => {
    const r = draftsToAdhocRules(
      [
        newRule('tp', 'trailing', {
          pct: '20',
          cb: '1',
          qty: '100',
          qtyPct: true,
          src: 'mark',
        }),
      ],
      LONG,
    );
    expect(r).toEqual({
      ok: true,
      triggerPriceType: 'mark',
      rules: [
        {
          kind: 'trailing',
          side: 'tp',
          actBasis: 'change',
          act: '2',
          cbMode: 'ratio',
          cb: '1',
          ratio: '100',
        },
      ],
    });
  });

  /**
   * #698: an SL-side trailing stop tracks from entry, so the card has no
   * activation field — the draft's activation value is empty, which must not
   * be judged "incomplete" or "wrong direction", and the stored rule carries
   * no activation condition.
   */
  test('stop-loss side trailing: can be saved without activation, and the rule has no act', () => {
    const r = draftsToAdhocRules(
      [
        newRule('sl', 'trailing', {
          pct: '',
          cb: '1.5',
          qty: '100',
          qtyPct: true,
          src: 'mark',
        }),
      ],
      LONG,
    );
    expect(r).toEqual({
      ok: true,
      triggerPriceType: 'mark',
      rules: [
        {
          kind: 'trailing',
          side: 'sl',
          actBasis: 'change',
          cbMode: 'ratio',
          cb: '1.5',
          ratio: '100',
        },
      ],
    });
    // The TP side still requires an activation value
    expect(
      draftsToAdhocRules(
        [
          newRule('tp', 'trailing', {
            pct: '',
            cb: '1.5',
            qty: '100',
            qtyPct: true,
            src: 'mark',
          }),
        ],
        LONG,
      ).ok,
    ).toBe(false);
  });

  /**
   * #993: SL-side fixed + trailing (fixed guards the bulk, trailing follows
   * the rise) used to hit mixed_kinds here
   */
  test('stop-loss side fixed 50% + trailing 50% + breakeven: allowed, lowered to staged stop-loss + trailing finish', () => {
    const r = draftsToAdhocRules(
      [
        fixed('tp', '110', { qty: '50' }),
        fixed('sl', '95', { qty: '50' }),
        newRule('sl', 'trailing', {
          pct: '',
          cb: '2',
          qty: '50',
          qtyPct: true,
          src: 'mark',
        }),
      ],
      LONG,
      true,
    );
    if (!r.ok) throw new Error(r.reason);
    const lowered = lowerPerpRules({
      rules: r.rules,
      triggerPriceType: r.triggerPriceType,
    });
    expect(lowered.ok && lowered.rules.stopLoss).toEqual({
      triggerType: 'market_trigger',
      execution: 'staged',
      stages: [{ value: '5', ratio: '50' }],
      trailingTail: { value: '', trailingOffset: '2', ratio: '50' },
    });
    expect(lowered.ok && lowered.rules.breakevenAfterTp).toBe(true);
  });

  test('one source per group (#1629): TP and SL may differ, a group may not', () => {
    const r = draftsToAdhocRules(
      [fixed('tp', '110', { src: 'last' }), fixed('sl', '95', { src: 'mark' })],
      LONG,
    );
    expect(r.ok && [r.tpTriggerPriceType, r.slTriggerPriceType]).toEqual([
      'last',
      'mark',
    ]);
    const half = { qty: '50' };
    expect(
      draftsToAdhocRules(
        [
          fixed('tp', '110', { ...half, src: 'last' }),
          fixed('tp', '120', { ...half, src: 'mark' }),
        ],
        LONG,
      ),
    ).toEqual({ ok: false, reason: 'mixed_sources' });
  });

  test('trailing rules are their own group, stored as the strategy-level type', () => {
    const r = draftsToAdhocRules(
      [
        fixed('tp', '110', { qty: '50', src: 'last' }),
        newRule('tp', 'trailing', {
          pct: '20',
          cb: '1',
          qty: '50',
          qtyPct: true,
          src: 'index',
        }),
        fixed('sl', '95', { src: 'mark' }),
      ],
      LONG,
    );
    expect(
      r.ok && [r.triggerPriceType, r.tpTriggerPriceType, r.slTriggerPriceType],
    ).toEqual(['index', 'last', 'mark']);
  });

  test('shapes that cannot be lowered carry reason codes: staged stop-loss + limit (staged take-profit with limit is allowed, #696)', () => {
    expect(
      draftsToAdhocRules(
        [
          fixed('tp', '110', { qty: '50', exec: 'limit', limit: '0' }),
          fixed('tp', '120', { qty: '50' }),
        ],
        LONG,
      ).ok,
    ).toBe(true);
    expect(
      draftsToAdhocRules(
        [
          fixed('sl', '90', { qty: '50', exec: 'limit', limit: '0' }),
          fixed('sl', '80', { qty: '50' }),
        ],
        LONG,
      ),
    ).toEqual({ ok: false, reason: 'staged_limit_unsupported' });
  });

  test('single limit rule: the concession magnitude is carried as offsetPct as is', () => {
    const r = draftsToAdhocRules(
      [fixed('tp', '110', { exec: 'limit', limit: '0.5' })],
      LONG,
    );
    expect(r.ok && r.rules[0]).toEqual({
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '10',
      ratio: '100',
      exec: 'limit',
      offsetPct: '0.5',
    });
  });

  test('no anchor: rejected instead of computing with 0', () => {
    expect(
      draftsToAdhocRules([fixed('tp', '110')], { ...LONG, entry: 0 }),
    ).toEqual({ ok: false, reason: 'no_anchor' });
  });

  test('a value entered on the ROE basis matches the trigger price: the result is the price change for that trigger price', () => {
    // The trigger price backfilled from entering "收益率 30%" (ROE 30%) on the
    // card
    const trigger = triggerFromPct(LONG, 'roi', '30', 2);
    const r = draftsToAdhocRules(
      [fixed('tp', trigger, { basis: 'roi', pct: '30' })],
      LONG,
    );
    expect(r.ok && r.rules[0]?.kind === 'fixed' && r.rules[0].value).toBe('3');
  });

  // Issue #449: breakeven is a checkbox in the dialog outside the cards,
  // stored as a breakeven rule
  describe('breakeven', () => {
    const half = { qty: '50' };
    const twoTp = [fixed('tp', '110', half), fixed('tp', '120', half)];

    test('two take-profit batches + fixed stop-loss: appends a breakeven rule, and it can be lowered', () => {
      const r = draftsToAdhocRules([...twoTp, fixed('sl', '95')], LONG, true);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.rules.at(-1)).toEqual({ kind: 'breakeven', side: 'sl' });
      const lowered = lowerPerpRules({
        rules: r.rules,
        triggerPriceType: r.triggerPriceType,
      });
      expect(lowered.ok && lowered.rules.breakevenAfterTp).toBe(true);
    });

    test('unchecked: no breakeven', () => {
      const r = draftsToAdhocRules([...twoTp, fixed('sl', '95')], LONG);
      expect(r.ok && r.rules.some((x) => x.kind === 'breakeven')).toBe(false);
    });

    test('one take-profit closing in full: rejected (D3, same check as the schema, #974)', () => {
      const rules = [fixed('tp', '110'), fixed('sl', '95')];
      expect(adhocBreakevenBlocker(rules, LONG)).toBe(
        'breakeven_tp_closes_all',
      );
      expect(draftsToAdhocRules(rules, LONG, true)).toEqual({
        ok: false,
        reason: 'breakeven_tp_closes_all',
      });
    });

    test('one take-profit closing 50% + stop-loss: allowed (D3, #974)', () => {
      const rules = [
        { ...fixed('tp', '110'), qty: '50', qtyPct: true },
        fixed('sl', '95'),
      ];
      expect(adhocBreakevenBlocker(rules, LONG)).toBeUndefined();
      const r = draftsToAdhocRules(rules, LONG, true);
      expect(r.ok && r.rules.at(-1)).toEqual({ kind: 'breakeven', side: 'sl' });
    });

    test('no take-profit: rejected', () => {
      expect(adhocBreakevenBlocker([fixed('sl', '95')], LONG)).toBe(
        'breakeven_no_take_profit',
      );
    });

    test('no stop-loss (#1645): allowed — the breakeven backstop is the whole stop', () => {
      expect(adhocBreakevenBlocker(twoTp, LONG)).toBeUndefined();
      const r = draftsToAdhocRules(twoTp, LONG, true);
      expect(r.ok && r.rules.at(-1)).toEqual({ kind: 'breakeven', side: 'sl' });
    });

    /**
     * #710: breakeven also works when the SL is trailing (tracking from
     * entry); previously only a fixed SL qualified
     */
    test('trailing stop-loss: allowed, with breakeven in the rules', () => {
      const rules = [
        ...twoTp,
        newRule('sl', 'trailing', {
          pct: '',
          cb: '2',
          qty: '100',
          qtyPct: true,
          src: 'mark',
        }),
      ];
      expect(adhocBreakevenBlocker(rules, LONG)).toBeUndefined();
      const r = draftsToAdhocRules(rules, LONG, true);
      expect(r.ok && r.rules.some((x) => x.kind === 'breakeven')).toBe(true);
    });
  });
});

/**
 * Issue #464: when reopening "修改自定义…" (Edit custom…), the stored
 * magnitudes are the source of truth. It used to backfill the previous
 * absolute-price draft and recompute with the current anchor on confirm, so
 * untouched rules drifted with the anchor (three repros).
 */
describe('reopening: rebuilds the draft from the rules', () => {
  const at = (entry: number, long = true): PositionCtx => ({
    entry,
    lev: 10,
    qty: 1,
    long,
  });
  /** Saved at 60,000 as "TP +2% / SL -1%" */
  const saved = () => {
    const r = draftsToAdhocRules(
      [fixed('tp', '61200'), fixed('sl', '59400')],
      at(60000),
    );
    if (!r.ok) throw new Error(r.reason);
    return r;
  };
  const values = (r: ReturnType<typeof draftsToAdhocRules>) =>
    r.ok ? r.rules.map((x) => x.kind === 'fixed' && x.value) : r.reason;
  /**
   * The two rules of `saved()` (indexed reads must be null-checked under
   * noUncheckedIndexedAccess)
   */
  const savedPair = (s: ReturnType<typeof saved>) => {
    const [tp, sl] = s.rules;
    if (tp?.kind !== 'fixed' || sl?.kind !== 'fixed') throw new Error('rules');
    return { tp, sl };
  };

  test('A: price moves to 61,000, only stop-loss changed → take-profit stays +2%', () => {
    const s = saved();
    const { drafts, seeds } = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      at(61000),
      1,
    );
    // Converted at the current anchor: +2% lands at 62,220, not stuck at
    // 61,200
    expect(drafts.map((d) => d.trigger)).toEqual(['62220', '60390']);
    const [tp, sl] = drafts;
    if (!tp || !sl) throw new Error('drafts');
    const edited = [tp, { ...sl, trigger: '59780' }];
    expect(values(draftsToAdhocRules(edited, at(61000), false, seeds))).toEqual(
      ['2', '2'],
    );
  });

  test('nothing touched: the original rules are returned as is (even the ratio decimals unchanged)', () => {
    const r = draftsToAdhocRules(
      [fixed('tp', '61200', { qty: '33.3333' })],
      at(60000),
    );
    if (!r.ok) throw new Error(r.reason);
    // The anchor moves to a price that doesn't divide evenly, so rounding back
    // and forth is bound to change the 4th decimal
    const { drafts, seeds } = adhocRulesToDrafts(
      r.rules,
      perpRuleTriggerSources(r),
      at(61234.5),
      1,
    );
    expect(draftsToAdhocRules(drafts, at(61234.5), false, seeds)).toEqual(r);
  });

  test('B: changing the underlying (anchor from 60,000 to 3,000) → magnitude unchanged, not +2100%', () => {
    const s = saved();
    const { drafts, seeds } = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      at(3000),
      2,
    );
    expect(drafts.map((d) => d.trigger)).toEqual(['3060', '2970']);
    expect(values(draftsToAdhocRules(drafts, at(3000), false, seeds))).toEqual([
      '2',
      '1',
    ]);
  });

  test('C: saved as long, reopened as short → rules land on the opposite side for the short and stay well-defined', () => {
    const s = saved();
    const short = at(60000, false);
    const { drafts, seeds } = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      short,
      1,
    );
    expect(drafts.map((d) => d.trigger)).toEqual(['58800', '60600']);
    expect(values(draftsToAdhocRules(drafts, short, false, seeds))).toEqual([
      '2',
      '1',
    ]);
  });

  test('changed rules: recomputed with the current anchor (the seed protects only untouched ones)', () => {
    const s = saved();
    const { drafts, seeds } = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      at(60000),
      1,
    );
    const [tp, sl] = drafts;
    if (!tp || !sl) throw new Error('drafts');
    expect(
      values(
        draftsToAdhocRules(
          [{ ...tp, trigger: '63000' }, sl],
          at(60000),
          false,
          seeds,
        ),
      ),
    ).toEqual(['5', '1']);
  });

  test('keeps the last display basis and close-size track, numbers recomputed from the rules', () => {
    const tpDraft = fixed('tp', '61200', {
      basis: 'roi',
      pct: '20',
      qty: '0.5',
      qtyPct: false,
    });
    const r = draftsToAdhocRules([tpDraft], at(60000));
    if (!r.ok) throw new Error(r.reason);
    // Size changes from 1 to 2: the 50% ratio stays, the coin amount becomes 1
    const { drafts } = adhocRulesToDrafts(
      r.rules,
      perpRuleTriggerSources(r),
      { ...at(60000), qty: 2 },
      1,
      [tpDraft],
    );
    expect(drafts[0]).toMatchObject({
      id: tpDraft.id,
      basis: 'roi',
      pct: '20',
      qty: '1',
      qtyPct: false,
      trigger: '61200',
    });
  });

  test('trailing rule: activation price change converts back to ROE at the current leverage', () => {
    const r = draftsToAdhocRules(
      [
        newRule('tp', 'trailing', {
          pct: '20',
          cb: '1',
          qty: '100',
          qtyPct: true,
          src: 'mark',
        }),
      ],
      at(60000),
    );
    if (!r.ok) throw new Error(r.reason);
    // 2% was stored; reopening with leverage changed to 5x, the corresponding
    // ROE is 10%
    const { drafts, seeds } = adhocRulesToDrafts(
      r.rules,
      perpRuleTriggerSources(r),
      { ...at(60000), lev: 5 },
      1,
    );
    expect(drafts[0]?.pct).toBe('10');
    expect(
      draftsToAdhocRules(drafts, { ...at(60000), lev: 5 }, false, seeds),
    ).toEqual(r);
  });

  /**
   * Issue #480: changing the trigger source / switching the close size track
   * doesn't count as "changed this rule". sameAdhocDraft used to compare src
   * and qty too, so one source change (which the dialog applies to all rules)
   * recomputed every rule at the current anchor, defeating #464's protection
   * for the whole group.
   */
  test('changing the trigger source: all rules still returned as is, only the strategy-level source changes', () => {
    const s = saved();
    const { drafts, seeds } = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      at(61234.5),
      1,
    );
    const r = draftsToAdhocRules(
      drafts.map((d) => ({ ...d, src: 'last' as const })),
      at(61234.5),
      false,
      seeds,
    );
    // Every card moved to last: both fixed groups now store last (#1629)
    expect(r).toEqual({
      ...s,
      triggerPriceType: 'last',
      tpTriggerPriceType: 'last',
      slTriggerPriceType: 'last',
    });
  });

  test('changing only the close ratio: trigger magnitude still from the seed, ratio replaced', () => {
    const s = saved();
    const { drafts, seeds } = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      at(61234.5),
      1,
    );
    const [tp, sl] = drafts;
    if (!tp || !sl) throw new Error('drafts');
    const r = draftsToAdhocRules(
      [{ ...tp, qty: '40' }, sl],
      at(61234.5),
      false,
      seeds,
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.rules).toEqual([
      { ...savedPair(s).tp, ratio: '40' },
      savedPair(s).sl,
    ]);
  });

  test('switching to the coin size track (same ratio): trigger magnitude still from the seed', () => {
    const s = saved();
    const ctx = { ...at(61234.5), qty: 2 };
    const { drafts, seeds } = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      ctx,
      1,
    );
    const [tp, sl] = drafts;
    if (!tp || !sl) throw new Error('drafts');
    const r = draftsToAdhocRules(
      [{ ...tp, qty: '1', qtyPct: false }, sl],
      ctx,
      false,
      seeds,
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.rules).toEqual([
      { ...savedPair(s).tp, ratio: '50' },
      savedPair(s).sl,
    ]);
  });

  test('rules with only close size changed when switching direction: trigger re-derived from the seed, size carried as is', () => {
    const s = saved();
    const long = at(60000);
    const short = at(60000, false);
    const seeded = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      long,
      1,
    );
    const [tp, sl] = seeded.drafts;
    if (!tp || !sl) throw new Error('drafts');
    const next = rebaseAdhocDrafts(
      [{ ...tp, qty: '40' }, sl],
      seeded.seeds,
      long,
      short,
      1,
    );
    expect(next.drafts.map((d) => [d.trigger, d.qty])).toEqual([
      ['58800', '40'],
      ['60600', '100'],
    ]);
    const r = draftsToAdhocRules(next.drafts, short, false, next.seeds);
    if (!r.ok) throw new Error(r.reason);
    expect(r.rules).toEqual([
      { ...savedPair(s).tp, ratio: '40' },
      savedPair(s).sl,
    ]);
  });

  test('switching direction in the dialog: both untouched and changed rules mirror to the new direction', () => {
    const s = saved();
    const long = at(60000);
    const short = at(60000, false);
    const seeded = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      long,
      1,
    );
    const [tp, sl] = seeded.drafts;
    if (!tp || !sl) throw new Error('drafts');
    // SL changed to -3% (58,200), TP untouched
    const edited = [tp, { ...sl, trigger: '58200' }];
    const next = rebaseAdhocDrafts(edited, seeded.seeds, long, short, 1);
    expect(next.drafts.map((d) => d.trigger)).toEqual(['58800', '61800']);
    expect(
      values(draftsToAdhocRules(next.drafts, short, false, next.seeds)),
    ).toEqual(['2', '3']);
  });

  /**
   * #976: after an edited draft switches direction, its seed must also be
   * reconverted for the new direction. Edited drafts used to keep the old
   * direction's seed, so typing the number back to the old seed's price hit
   * the seed, skipped the direction check, and a short saved "+2%".
   */
  test('changed → switch to short → type back the old seed price: validated against the new direction, returns wrong_side (#976)', () => {
    const s = saved();
    const long = at(60000);
    const short = at(60000, false);
    const seeded = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      long,
      1,
    );
    const [tp, sl] = seeded.drafts;
    if (!tp || !sl) throw new Error('drafts');
    const next = rebaseAdhocDrafts(
      [{ ...tp, trigger: '63000' }, sl],
      seeded.seeds,
      long,
      short,
      1,
    );
    expect(next.drafts[0]?.trigger).toBe('57000');
    const [ntp, nsl] = next.drafts;
    if (!ntp || !nsl) throw new Error('drafts');
    expect(
      draftsToAdhocRules(
        [{ ...ntp, trigger: '61200' }, nsl],
        short,
        false,
        next.seeds,
      ),
    ).toEqual({ ok: false, reason: 'wrong_side' });
  });

  test('changed → switch to short → back to long → type back the original: still hits the seed (returned as is, no rounding)', () => {
    const s = saved();
    const long = at(60000);
    const short = at(60000, false);
    const seeded = adhocRulesToDrafts(
      s.rules,
      perpRuleTriggerSources(s),
      long,
      1,
    );
    const [tp, sl] = seeded.drafts;
    if (!tp || !sl) throw new Error('drafts');
    const toShort = rebaseAdhocDrafts(
      [{ ...tp, trigger: '63000' }, sl],
      seeded.seeds,
      long,
      short,
      1,
    );
    const back = rebaseAdhocDrafts(
      toShort.drafts,
      toShort.seeds,
      short,
      long,
      1,
    );
    const [btp, bsl] = back.drafts;
    if (!btp || !bsl) throw new Error('drafts');
    const r = draftsToAdhocRules(
      [{ ...btp, trigger: '61200' }, bsl],
      long,
      false,
      back.seeds,
    );
    if (!r.ok) throw new Error(r.reason);
    expect(r.rules[0]).toBe(savedPair(s).tp);
  });

  test('trailing rule changed → switch leverage → type back the old seed ROE: converted at the new leverage, old seed not returned (#976)', () => {
    const lev10 = at(60000);
    const lev5 = { ...lev10, lev: 5 };
    const tr = newRule('tp', 'trailing', {
      pct: '20',
      cb: '1',
      qty: '100',
      qtyPct: true,
      src: 'mark',
    });
    const first = draftsToAdhocRules([tr], lev10);
    if (!first.ok) throw new Error(first.reason);
    const seeded = adhocRulesToDrafts(
      first.rules,
      perpRuleTriggerSources(first),
      lev10,
      1,
    );
    const [d] = seeded.drafts;
    if (!d) throw new Error('drafts');
    const next = rebaseAdhocDrafts(
      [{ ...d, pct: '25' }],
      seeded.seeds,
      lev10,
      lev5,
      1,
    );
    const [nd] = next.drafts;
    if (!nd) throw new Error('drafts');
    const r = draftsToAdhocRules(
      [{ ...nd, pct: '20' }],
      lev5,
      false,
      next.seeds,
    );
    if (!r.ok) throw new Error(r.reason);
    // Card says 20% ROE at 5x → stores a 4% price change (old seed was 2%)
    expect(r.rules[0]).toMatchObject({ kind: 'trailing', act: '4' });
  });
});

/**
 * Issue #464: the label and value of the dialog header's anchor price come
 * from the same set of branches
 */
describe('perpPreviewAnchor', () => {
  const base = {
    plan: false,
    planLimit: false,
    bboMode: false,
    needsPrice: true,
    price: 0,
    triggerPrice: 0,
    bboBuy: 0,
    bboSell: 0,
    lastPrice: 100,
  };

  test('plan order without a trigger price: falls back to the last price, labeled last price too (not "trigger price")', () => {
    expect(perpPreviewAnchor({ ...base, plan: true })).toEqual({
      price: 100,
      from: 'last',
    });
    expect(
      perpPreviewAnchor({ ...base, plan: true, triggerPrice: 90 }),
    ).toEqual({ price: 90, from: 'trigger' });
    expect(
      perpPreviewAnchor({
        ...base,
        plan: true,
        planLimit: true,
        price: 95,
        triggerPrice: 90,
      }),
    ).toEqual({ price: 95, from: 'order' });
  });

  test('best price: takes the higher of the two levels, labeled best price; falls back to the last price only when levels are unread', () => {
    expect(
      perpPreviewAnchor({ ...base, bboMode: true, bboBuy: 101, bboSell: 99 }),
    ).toEqual({ price: 101, from: 'bbo' });
    expect(perpPreviewAnchor({ ...base, bboMode: true, price: 98 })).toEqual({
      price: 100,
      from: 'last',
    });
  });

  test('limit with an order price → order price; market → last price', () => {
    expect(perpPreviewAnchor({ ...base, price: 98 })).toEqual({
      price: 98,
      from: 'order',
    });
    expect(
      perpPreviewAnchor({ ...base, needsPrice: false, price: 98 }),
    ).toEqual({ price: 100, from: 'last' });
  });
});

/**
 * #977: the "自定义" (Custom) preview anchor uses the same definition as the
 * server's `tpslAnchorPrice` (buy min / sell max). Previously a marketable
 * limit order converted at the order price while the server anchored at the
 * mark price: mark 99 000, buy limit 100 000, SL shown at 95 000 (−5%) →
 * placed at 94 050 after the order.
 */
describe('perpTpslPreviewAnchor (#977)', () => {
  const base = {
    side: 'buy' as const,
    plan: false,
    planLimit: false,
    bboMode: false,
    needsPrice: true,
    price: 0,
    triggerPrice: 0,
    bboBuy: 0,
    bboSell: 0,
    lastPrice: 99_500,
    markPrice: 99_000,
  };

  test('buy limit above the mark price (marketable) → anchors to the mark price, labeled "mark price"', () => {
    expect(perpTpslPreviewAnchor({ ...base, price: 100_000 })).toEqual({
      price: 99_000,
      from: 'mark',
    });
  });
  test('sell limit below the mark price (marketable) → anchors to the mark price', () => {
    expect(
      perpTpslPreviewAnchor({ ...base, side: 'sell', price: 98_000 }),
    ).toEqual({ price: 99_000, from: 'mark' });
  });
  test('limit orders away from the book unchanged: buy below mark / sell above mark → order price', () => {
    expect(perpTpslPreviewAnchor({ ...base, price: 98_000 })).toEqual({
      price: 98_000,
      from: 'order',
    });
    expect(
      perpTpslPreviewAnchor({ ...base, side: 'sell', price: 100_000 }),
    ).toEqual({ price: 100_000, from: 'order' });
  });
  test('mark price unread → order price', () => {
    expect(
      perpTpslPreviewAnchor({ ...base, price: 100_000, markPrice: 0 }),
    ).toEqual({ price: 100_000, from: 'order' });
  });
  test('plan order with limit execution and the order price beyond the trigger price → anchors to the trigger price', () => {
    expect(
      perpTpslPreviewAnchor({
        ...base,
        plan: true,
        planLimit: true,
        price: 101_000,
        triggerPrice: 100_000,
      }),
    ).toEqual({ price: 100_000, from: 'trigger' });
    expect(
      perpTpslPreviewAnchor({
        ...base,
        plan: true,
        planLimit: true,
        price: 99_000,
        triggerPrice: 100_000,
      }),
    ).toEqual({ price: 99_000, from: 'order' });
  });
  test('best price takes the level for the preview direction, then converges with the mark price', () => {
    const bbo = { ...base, bboMode: true, bboBuy: 99_100, bboSell: 98_900 };
    // The buy-side level 99 100 is above the mark price → clamped to the
    // mark price
    expect(perpTpslPreviewAnchor(bbo)).toEqual({ price: 99_000, from: 'mark' });
    // The sell-side level 98 900 is below the mark price → clamped to the
    // mark price (max)
    expect(perpTpslPreviewAnchor({ ...bbo, side: 'sell' })).toEqual({
      price: 99_000,
      from: 'mark',
    });
    expect(perpTpslPreviewAnchor({ ...bbo, bboBuy: 98_800 })).toEqual({
      price: 98_800,
      from: 'bbo',
    });
  });
  test('market orders: last price (the server recomputes with the then mark price, explained in a footnote)', () => {
    expect(perpTpslPreviewAnchor({ ...base, needsPrice: false })).toEqual({
      price: 99_500,
      from: 'last',
    });
  });
});

/**
 * #1480: a brand-new rule's source in this dialog used to be `last` for every
 * kind, while the position editor's `newRule` gives fixed → mark, trailing →
 * last. Both now read `PERP_NEW_RULE_DEFAULTS`; later rules still join
 * the group's source (one `triggerPriceType` per rule list).
 */
describe('source of a new rule in the order-time dialog (#1480, #1629)', () => {
  test.each([
    ['tp', 'fixed'],
    ['sl', 'fixed'],
    ['tp', 'trailing'],
    ['sl', 'trailing'],
  ] as const)(
    'first %s %s rule of its group → the side × kind default, same as the position editor',
    (side, kind) => {
      const init = adhocNewRuleInit([])(side, kind);
      expect(init).toEqual({ qtyPct: true, qty: '100' });
      expect(newRule(side, kind, init).src).toBe(
        PERP_NEW_RULE_DEFAULTS[side][kind].src,
      );
    },
  );

  test('later rules join their own group only (fixed TP / fixed SL / trailing)', () => {
    const init = adhocNewRuleInit([
      newRule('tp', 'fixed', { src: 'index' }),
      newRule('sl', 'trailing', { src: 'mark' }),
    ]);
    expect(newRule('tp', 'fixed', init('tp', 'fixed')).src).toBe('index');
    // A fixed SL is a group of its own: the TP's index doesn't reach it
    expect(newRule('sl', 'fixed', init('sl', 'fixed')).src).toBe(
      PERP_NEW_RULE_DEFAULTS.sl.fixed.src,
    );
    // Trailing rules of either side share one group
    expect(newRule('tp', 'trailing', init('tp', 'trailing')).src).toBe('mark');
  });
});
