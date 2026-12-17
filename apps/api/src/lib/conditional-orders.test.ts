import { describe, expect, test } from 'bun:test';
import type { ConditionalSpec } from '@hoko/schemas';
import {
  type CreateDeferredArgs,
  conditionalScopeOf,
  dropCrossedAbsoluteLegs,
  droppedStageSkips,
  needsSourceFilledQty,
  parseConditionalCursor,
  plannerStageSkips,
  planTpslLegs,
} from './conditional-orders';

/**
 * #1492: the view's `scope` — an owning order (claimed, or a plan order not
 * yet triggered) makes a leg order-scoped; neither = the whole position
 */
describe('conditionalScopeOf', () => {
  const id = '11111111-2222-3333-4444-555555555555';
  test('a source order → order', () => {
    expect(conditionalScopeOf({ sourceOrderId: id, planRequestId: null })).toBe(
      'order',
    );
  });
  test('an unclaimed plan-order leg is still an order leg, not a position leg', () => {
    expect(conditionalScopeOf({ sourceOrderId: null, planRequestId: id })).toBe(
      'order',
    );
  });
  test('no owning order → position', () => {
    expect(
      conditionalScopeOf({ sourceOrderId: null, planRequestId: null }),
    ).toBe('position');
  });
});

/**
 * Audit E12: pagination cursor for the conditional order list
 * (`${createdAt ms}:${id}`)
 */
describe('needsSourceFilledQty (#1540)', () => {
  const leg = (
    kind: 'tp' | 'sl' | 'entry',
    extra: Record<string, unknown> = {},
  ) =>
    ({
      kind,
      ratioPct: '50',
      execution: { type: 'market' },
      ...extra,
    }) as unknown as ConditionalSpec;

  test('an option leg attached at entry gets its source fill, like a perp one', () => {
    // The spec carries no market type: the predicate must not gate on it,
    // or the option editor seeds the leg as qty_unknown (read-only)
    expect(needsSourceFilledQty({ spec: leg('tp'), sourceOrderId: 'o1' })).toBe(
      true,
    );
    expect(needsSourceFilledQty({ spec: leg('sl'), sourceOrderId: 'o1' })).toBe(
      true,
    );
  });

  test('a leg with its own base, a position leg and a non-leg row do not', () => {
    expect(
      needsSourceFilledQty({
        spec: leg('tp', { baseQty: '0.2' }),
        sourceOrderId: 'o1',
      }),
    ).toBe(false);
    expect(needsSourceFilledQty({ spec: leg('sl'), sourceOrderId: null })).toBe(
      false,
    );
    expect(
      needsSourceFilledQty({ spec: leg('entry'), sourceOrderId: 'o1' }),
    ).toBe(false);
  });
});

describe('parseConditionalCursor', () => {
  test('valid cursor: parses time and id', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const parsed = parseConditionalCursor(`1700000000000:${id}`);
    expect(parsed?.createdAt.getTime()).toBe(1_700_000_000_000);
    expect(parsed?.id).toBe(id);
  });

  test('missing / empty / malformed cursors are all treated as "first page" without throwing', () => {
    expect(parseConditionalCursor(undefined)).toBeUndefined();
    expect(parseConditionalCursor('')).toBeUndefined();
    expect(parseConditionalCursor('nocolon')).toBeUndefined();
    expect(parseConditionalCursor(':abc')).toBeUndefined();
    expect(parseConditionalCursor('abc:')).toBeUndefined();
    expect(parseConditionalCursor('notanumber:abc')).toBeUndefined();
  });
});

describe('dropCrossedAbsoluteLegs (absolute-price legs are re-checked for crossing against current market data on attach/rebind)', () => {
  const leg = (
    kind: 'tp' | 'sl',
    trigger: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): ConditionalSpec =>
    ({
      kind,
      trigger: { source: 'premium', ...trigger },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '0.04',
      ...extra,
    }) as unknown as ConditionalSpec;

  test('TP 0.060 already crossed by current price 0.080: the whole leg is skipped and reports trigger_price_crossed_now', () => {
    const out = dropCrossedAbsoluteLegs(
      [leg('tp', { direction: 'risesTo', price: '0.06', absolute: true })],
      () => 0.08,
    );
    expect(out.specs).toHaveLength(0);
    expect(out.skipped).toEqual([
      { leg: 'takeProfit', reason: 'trigger_price_crossed_now' },
    ]);
  });

  test('SL 0.039 with price already down to 0.035: also skipped; touching the current price (equal) counts as crossed', () => {
    const sl = leg('sl', {
      direction: 'fallsTo',
      price: '0.039',
      absolute: true,
    });
    expect(dropCrossedAbsoluteLegs([sl], () => 0.035).specs).toHaveLength(0);
    expect(dropCrossedAbsoluteLegs([sl], () => 0.039).specs).toHaveLength(0);
    expect(dropCrossedAbsoluteLegs([sl], () => 0.04).specs).toHaveLength(1);
  });

  test('non-absolute prices (converted), cross-contract sources and trailing legs are never checked', () => {
    const specs = [
      leg('tp', { direction: 'risesTo', price: '0.06' }),
      leg('tp', {
        source: 'underlying',
        direction: 'risesTo',
        price: '82000',
        absolute: true,
      }),
      leg(
        'tp',
        { direction: 'risesTo', price: '0.06', absolute: true },
        { trailing: { activationPrice: '0.06', callbackPct: '5' } },
      ),
    ];
    const out = dropCrossedAbsoluteLegs(specs, () => 0.08);
    expect(out.specs).toHaveLength(3);
    expect(out.skipped).toHaveLength(0);
  });

  /**
   * #734: a trailing stop that tracks from open carries a hard stop line =
   * the fill average from days ago × (1 − drawdown%). If the premium has long
   * since fallen through it at re-attach / rebind time, placing it as is means
   * engine closes it on the spot next round — reject the whole leg.
   */
  test('trailing stop hard-stop line already crossed by current price: rejects hard_stop_crossed_now; placed when not crossed', () => {
    const trail = leg(
      'sl',
      { direction: 'risesTo', price: '0.04' },
      {
        trailing: {
          activationPrice: '0.04',
          callbackPct: '10',
          hardStopPrice: '0.036',
        },
      },
    );
    expect(dropCrossedAbsoluteLegs([trail], () => 0.035)).toEqual({
      specs: [],
      skipped: [{ leg: 'stopLoss', reason: 'hard_stop_crossed_now' }],
    });
    expect(dropCrossedAbsoluteLegs([trail], () => 0.036).specs).toHaveLength(0);
    expect(dropCrossedAbsoluteLegs([trail], () => 0.037).specs).toHaveLength(1);
    // Current price unavailable: same failure direction as absolute-price
    // legs, don't block
    expect(
      dropCrossedAbsoluteLegs([trail], () => undefined).specs,
    ).toHaveLength(1);
  });

  test('current price unavailable: falls back to the anchor check, does not block', () => {
    const out = dropCrossedAbsoluteLegs(
      [leg('tp', { direction: 'risesTo', price: '0.06', absolute: true })],
      () => undefined,
    );
    expect(out.specs).toHaveLength(1);
  });

  test('staged tiers are reported by stageIndex; uncrossed tiers are kept', () => {
    const out = dropCrossedAbsoluteLegs(
      [
        leg(
          'tp',
          { direction: 'risesTo', price: '0.05', absolute: true },
          { stageIndex: 0, ratioPct: '50' },
        ),
        leg(
          'tp',
          { direction: 'risesTo', price: '0.09', absolute: true },
          { stageIndex: 1, ratioPct: '50' },
        ),
      ],
      () => 0.08,
    );
    expect(
      out.specs.map((s) => (s.kind === 'tp' ? s.stageIndex : undefined)),
    ).toEqual([1]);
    expect(out.skipped).toEqual([
      { leg: 'takeProfit', reason: 'stage_0_price_crossed_now' },
    ]);
  });

  test('premium_last prices on its own track (the injected function receives that source)', () => {
    const seen: string[] = [];
    dropCrossedAbsoluteLegs(
      [
        leg('tp', {
          source: 'premium_last',
          direction: 'risesTo',
          price: '0.06',
          absolute: true,
        }),
      ],
      (source) => {
        seen.push(source);
        return 0.01;
      },
    );
    expect(seen).toEqual(['premium_last']);
  });
});

/**
 * #1479: a staged leg where one absolute stage is already crossed keeps its
 * other stages (the planner's decision is unchanged), and the skipped stage
 * now reaches the caller instead of only the [ALERT] log.
 */
describe('planTpslLegs: partial stage skips are returned (#1479)', () => {
  const args = (
    stages: { triggerPrice?: string; value?: string; ratio: string }[],
  ): CreateDeferredArgs =>
    ({
      userId: 'u',
      account: { id: 'a', simulated: true },
      ref: {
        exchange: 'okx',
        marketType: 'option',
        symbol: 'BTC-USD-261225-80000-C',
      },
      orderId: 'o',
      // The stored rule list (#1491): one TP rule per stage, in input order
      template: {
        breakevenAfterTp: false,
        optionRules: stages.map((st) => ({
          kind: 'fixed',
          side: 'tp',
          basis: st.triggerPrice !== undefined ? 'price' : 'change',
          value: st.triggerPrice ?? st.value,
          ratio: st.ratio,
          exec: 'market',
          source: 'premium',
        })),
      },
      deferred: [{ leg: 'takeProfit', reason: 'staged_execution' }],
      anchorPremium: '0.04',
    }) as unknown as CreateDeferredArgs;

  test('one crossed absolute stage → skippedStages names it (input order, 1-based); the other stages are still planned', async () => {
    const r = await planTpslLegs(
      args([
        { triggerPrice: '0.06', ratio: '50' },
        { triggerPrice: '0.03', ratio: '30' },
        { value: '25', ratio: '20' },
      ]),
    );
    expect(r.unusable).toEqual([]);
    expect(r.skippedStages).toEqual([
      { leg: 'takeProfit', stage: 2, reason: 'price_crossed' },
    ]);
    // +25% = 0.05 is nearer the anchor than 0.06, so it is stored first
    expect(r.specs.map((s) => (s.kind === 'tp' ? s.ratioPct : s.kind))).toEqual(
      ['20', '50'],
    );
  });

  test('every stage crossed → the whole leg is unusable and not repeated in skippedStages', async () => {
    const r = await planTpslLegs(
      args([
        { triggerPrice: '0.03', ratio: '50' },
        { triggerPrice: '0.02', ratio: '50' },
      ]),
    );
    expect(r.specs).toEqual([]);
    expect(r.unusable).toEqual(['takeProfit']);
    expect(r.skippedStages).toEqual([]);
  });
});

describe('stage skip mapping (#1479)', () => {
  test('planner reasons carry the input index: stage_i_* → stage i + 1; whole-leg reasons are ignored', () => {
    expect(
      plannerStageSkips([
        { leg: 'takeProfit', reason: 'stage_0_price_crossed' },
        { leg: 'stopLoss', reason: 'stage_2_beyond_zero' },
        { leg: 'takeProfit', reason: 'trigger_price_crossed' },
        { leg: 'takeProfit', reason: 'trailing_tail_params_missing' },
      ]),
    ).toEqual([
      { leg: 'takeProfit', stage: 1, reason: 'price_crossed' },
      { leg: 'stopLoss', stage: 3, reason: 'invalid_price' },
    ]);
  });

  /**
   * The match is by absolute price among the stored list's stages, near →
   * far (the side's staged shape), not by the spec's stageIndex. Note this
   * numbers stages near → far while the planner's own skip reasons name the
   * stage as entered (#1551): for stages typed far → near the two disagree.
   * #1619 kept this numbering as it was; aligning it is a separate change.
   */
  test('a stage dropped by the live re-check is numbered by the position it was entered at, not near → far', () => {
    const dropped = {
      kind: 'tp',
      trigger: {
        source: 'premium',
        direction: 'risesTo',
        price: '0.08',
        absolute: true,
      },
      execution: { type: 'market' },
      ratioPct: '70',
      anchorPremium: '0.04',
      // The spec's own index says nothing about the stored order
      stageIndex: 0,
    } as unknown as ConditionalSpec;
    const stage = (value: string, ratio: string) => ({
      kind: 'fixed' as const,
      side: 'tp' as const,
      basis: 'price' as const,
      value,
      ratio,
      exec: 'market' as const,
      source: 'premium' as const,
    });
    // Entered far then near: 0.08 is the row typed first, so "第 1 档" —
    // the number the planner's own skips would give it (#1551). Near → far
    // it would be the second stage, which is what this used to report
    expect(
      droppedStageSkips([dropped], {
        breakevenAfterTp: false,
        optionRules: [stage('0.08', '70'), stage('0.050', '30')],
      }),
    ).toEqual([{ leg: 'takeProfit', stage: 1, reason: 'price_crossed' }]);
    // Entered near then far: both orders agree, still 2
    expect(
      droppedStageSkips([dropped], {
        breakevenAfterTp: false,
        optionRules: [stage('0.050', '30'), stage('0.08', '70')],
      }),
    ).toEqual([{ leg: 'takeProfit', stage: 2, reason: 'price_crossed' }]);
  });

  test('a price-entered stop typed far then near is numbered as typed', () => {
    // Anchor 0.04: the stop at 0.03 is near, 0.02 far. Typed 0.02 first, so
    // the dropped 0.03 is the row typed second
    const dropped = {
      kind: 'sl',
      trigger: {
        source: 'premium',
        direction: 'fallsTo',
        price: '0.03',
        absolute: true,
      },
      execution: { type: 'market' },
      ratioPct: '50',
      anchorPremium: '0.04',
      stageIndex: 0,
    } as unknown as ConditionalSpec;
    const stop = (value: string) => ({
      kind: 'fixed' as const,
      side: 'sl' as const,
      basis: 'price' as const,
      value,
      ratio: '50',
      exec: 'market' as const,
      source: 'premium' as const,
    });
    expect(
      droppedStageSkips([dropped], {
        breakevenAfterTp: false,
        optionRules: [stop('0.02'), stop('0.03')],
      }),
    ).toEqual([{ leg: 'stopLoss', stage: 2, reason: 'price_crossed' }]);
  });
});
