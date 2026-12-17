import { describe, expect, test } from 'bun:test';
import {
  type ConditionalOrderView,
  type OptionPanelPosition,
  optionProtectionSetRequest,
} from '@hoko/schemas';
import {
  crossCtx,
  type OptionSetCtx,
  optionBreakevenBlocker,
  optionPreviewChanges,
  optionProtectionRequest,
  optionSetProblem,
  optionTakesOverOrderLegs,
  premiumCtx,
  requestSourceOf,
  seedOptionProtection,
  templateBoundOrders,
  withLegsRemoved,
} from './option-protection-set';
import { newRule, type PositionRuleDraft } from './position-tpsl-rules';

/**
 * Pure half of the option protection set editor (#1492 phase 5): what gets
 * seeded from the live legs, what is held read-only, and that the request
 * the drafts make is one the endpoint's own schema accepts.
 */

const ACC = '00000000-0000-4000-8000-0000000000d1';
const OTHER_ACC = '00000000-0000-4000-8000-0000000000d2';
const SYMBOL = 'BTC-25SEP26-65000-C';
const ORDER_A = '00000000-0000-4000-8000-0000000000b1';
const ORDER_B = '00000000-0000-4000-8000-0000000000b2';
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const position = {
  ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
  accountId: ACC,
  side: 'long',
  quantity: '2',
  entryPrice: '0.05',
  markPrice: '0.06',
  unrealizedPnl: '0.02',
  protection: 'partial',
  simulated: false,
} as unknown as OptionPanelPosition;

const ctx: OptionSetCtx = { entry: 0.05, qty: 2, isPut: false };

function leg(
  n: number,
  over: Partial<ConditionalOrderView> = {},
): ConditionalOrderView {
  return {
    id: id(n),
    exchange: 'okx',
    accountId: ACC,
    simulated: false,
    symbol: SYMBOL,
    marketType: 'option',
    kind: 'tp',
    status: 'active',
    scope: 'position',
    trigger: { source: 'premium', direction: 'risesTo', price: '0.08' },
    execution: { type: 'market' },
    quantity: '50',
    baseQty: '2',
    revision: 3,
    createdAt: 0,
    ...over,
  } as ConditionalOrderView;
}

const seed = (
  views: ConditionalOrderView[],
  openOrderIds: ReadonlySet<string> | undefined = new Set(),
) => seedOptionProtection({ views, position, ctx, openOrderIds });

const ctxOf = (r: PositionRuleDraft) =>
  r.src === 'premium' || r.src === 'premium_last'
    ? premiumCtx(ctx)
    : crossCtx(ctx, 90_000);

const requestOf = (
  s: ReturnType<typeof seed>,
  over: {
    drafts?: PositionRuleDraft[];
    removed?: string[];
    breakeven?: boolean;
  } = {},
) =>
  optionProtectionRequest({
    p: position,
    drafts: over.drafts ?? s.drafts,
    existing: s.existing,
    removed: over.removed ?? [],
    breakeven: over.breakeven ?? s.breakeven,
    idempotencyKey: 'ops-test-1',
    ctxOf,
    priceDp: 4,
  });

describe('seedOptionProtection', () => {
  test('seeds position-level legs and legacy order-scoped legs alike, with the revision as CAS baseline', () => {
    const s = seed([
      leg(1),
      // Legacy: created by its opening order, sized off that order's fill
      leg(2, {
        kind: 'sl',
        scope: 'order',
        sourceOrderId: ORDER_A,
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
        baseQty: undefined,
        sourceFilledQty: '1',
        quantity: '100',
        revision: 7,
      }),
    ]);
    expect(s.drafts.map((d) => d.id)).toEqual([`leg:${id(1)}`, `leg:${id(2)}`]);
    expect(s.drafts.map((d) => d.qty)).toEqual(['1', '1']);
    expect(s.existing[`leg:${id(2)}`]?.origin).toEqual({
      type: 'existing',
      carrier: 'platform',
      conditionalId: id(2),
      seen: { revision: 7 },
    });
    expect(s.existing[`leg:${id(2)}`]?.sourceOrderId).toBe(ORDER_A);
    expect(s.readOnly).toEqual([]);
  });

  test('only this position: other accounts, contracts and dead rows are not seeded', () => {
    const s = seed([
      leg(1, { accountId: OTHER_ACC }),
      leg(2, { symbol: 'BTC-25SEP26-70000-C' }),
      leg(3, { status: 'done' }),
      leg(4, { status: 'canceled' }),
      leg(5),
    ]);
    expect(s.drafts.map((d) => d.id)).toEqual([`leg:${id(5)}`]);
  });

  test('the breakeven backstop is shown but never a card', () => {
    const s = seed([
      leg(1, { kind: 'sl', role: 'breakevenBackstop', trigger: undefined }),
      leg(2),
    ]);
    expect(s.backstops.map((b) => b.id)).toEqual([id(1)]);
    expect(s.drafts.map((d) => d.id)).toEqual([`leg:${id(2)}`]);
    expect(requestOf(s).legs.map((l) => l.ref)).toEqual([`leg:${id(2)}`]);
  });

  test('breakeven seeds on while a backstop with a job guards a position whose own stop filled (#1539 re-review B)', () => {
    const bk = (over: Partial<ConditionalOrderView> = {}) =>
      leg(1, {
        kind: 'sl',
        role: 'breakevenBackstop',
        quantity: '100',
        ...over,
      });
    // Armed (has a line), the user's stop gone: on
    expect(seed([bk(), leg(2)]).breakeven).toBe(true);
    // Dormant but still able to arm (server didn't mark it retired): on
    expect(seed([bk({ trigger: undefined }), leg(2)]).breakeven).toBe(true);
    // The server says it can never arm: off
    expect(seed([bk({ backstopRetired: true }), leg(2)]).breakeven).toBe(false);
    // A user stop without breakeven is the user's answer: off
    expect(
      seed([
        bk(),
        leg(2),
        leg(3, {
          kind: 'sl',
          trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
        }),
      ]).breakeven,
    ).toBe(false);
  });

  test("tpFilled is the server's answer on the position's legs (#1539)", () => {
    expect(seed([leg(1), leg(2, { kind: 'sl' })]).tpFilled).toBe(false);
    expect(
      seed([leg(1, { breakevenTpFilled: true }), leg(2, { kind: 'sl' })])
        .tpFilled,
    ).toBe(true);
    // A backstop carrying it counts too
    expect(
      seed([
        leg(1),
        leg(3, {
          kind: 'sl',
          role: 'breakevenBackstop',
          breakevenTpFilled: true,
        }),
      ]).tpFilled,
    ).toBe(true);
  });

  test('the takeover note only while order-scoped legs are sent back (#1580)', () => {
    const order = seed([
      leg(1, {
        scope: 'order',
        sourceOrderId: ORDER_A,
        sourceFilledQty: '2',
        baseQty: undefined,
      }),
    ]);
    expect(optionTakesOverOrderLegs(order)).toBe(true);
    // Removing it isn't taking it over
    expect(optionTakesOverOrderLegs({ ...order, drafts: [] })).toBe(false);
    // Already position-level (taken over by an earlier submit)
    expect(optionTakesOverOrderLegs(seed([leg(1)]))).toBe(false);
  });

  test('a stop whose breakeven the submit switches is amended, saying so (#1580)', () => {
    const s = seed([
      leg(1),
      leg(2, {
        kind: 'sl',
        breakevenAfterTp: true,
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
      }),
    ]);
    const off = optionPreviewChanges({
      ...s,
      removed: [],
      breakeven: false,
      positionQty: 2,
    });
    expect(off.amended).toEqual([
      expect.objectContaining({ id: `leg:${id(2)}`, breakevenTo: false }),
    ]);
    const on = optionPreviewChanges({
      ...s,
      removed: [],
      breakeven: true,
      positionQty: 2,
    });
    expect(on.amended).toEqual([]);
  });

  test('preview says what the submit does to the backstop (#1539 re-review)', () => {
    const bk = leg(1, {
      kind: 'sl',
      role: 'breakevenBackstop',
      quantity: '100',
      trigger: { source: 'premium', direction: 'fallsTo', price: '0.0501' },
    });
    const s = seed([bk, leg(2)]);
    const fate = (breakeven: boolean, drafts = s.drafts) =>
      optionPreviewChanges({
        ...s,
        drafts,
        removed: [],
        breakeven,
        positionQty: 2,
      }).backstop;
    // #1645: a stop-less set carries breakeven, so the tick decides the
    // backstop's fate even with no stop to write it to
    expect(fate(true)).toEqual({ action: 'kept', armedAt: '0.0501' });
    expect(fate(false)?.action).toBe('canceled');
    const stop = {
      ...(s.drafts[0] as PositionRuleDraft),
      id: 'new-sl',
      side: 'sl' as const,
      trigger: '0.03',
      qty: '0.5',
    };
    expect(fate(true, [...s.drafts, stop])?.action).toBe('kept');
    expect(fate(false, [...s.drafts, stop])?.action).toBe('canceled');
  });

  test('legs the server would not adopt are read-only, with a reason, and left out of the request', () => {
    const s = seed(
      [
        leg(1, { status: 'pending', sourceOrderId: ORDER_A, scope: 'order' }),
        leg(2, { status: 'triggered' }),
        leg(3, {
          planRequestId: id(90),
          scope: 'order',
          baseQty: undefined,
        }),
        leg(4, { sourceOrderId: ORDER_B, scope: 'order' }),
        leg(5, { baseQty: undefined }),
        leg(6, {
          kind: 'sl',
          trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
          execution: { type: 'limit', limitOffsetAbs: '0.001' },
        }),
        leg(7),
      ],
      // ORDER_B is still filling
      new Set([ORDER_B]),
    );
    expect(s.readOnly.map((r) => [r.id, r.reason])).toEqual([
      [id(1), 'pending'],
      [id(2), 'triggered'],
      [id(3), 'plan_pending'],
      [id(4), 'source_open'],
      [id(5), 'qty_unknown'],
      [id(6), 'shape_unsupported'],
    ]);
    const req = requestOf(s);
    expect(req.legs.map((l) => l.ref)).toEqual([`leg:${id(7)}`]);
  });

  test('without the open-order list, an order-scoped leg is held read-only rather than assumed filled', () => {
    // Called directly: the helper's default would fill the list in
    const s = seedOptionProtection({
      views: [leg(1, { sourceOrderId: ORDER_A, scope: 'order' }), leg(2)],
      position,
      ctx,
      openOrderIds: undefined,
    });
    expect(s.readOnly.map((r) => [r.id, r.reason])).toEqual([
      [id(1), 'source_unknown'],
    ]);
    expect(s.drafts.map((d) => d.id)).toEqual([`leg:${id(2)}`]);
  });

  test('a leg larger than the position is clamped to it, and the clamp counts as a change', () => {
    // Order leg sized off a 3-coin fill, position now 2 (manual partial close)
    const s = seed([
      leg(1, {
        sourceOrderId: ORDER_A,
        scope: 'order',
        baseQty: undefined,
        sourceFilledQty: '3',
        quantity: '100',
      }),
    ]);
    const d = s.drafts[0] as PositionRuleDraft;
    expect(d.qty).toBe('2');
    expect(s.existing[d.id]?.seed.qty).toBe('3');
    expect(s.existing[d.id]?.clamped).toBe(true);
    const pv = optionPreviewChanges({ ...s, removed: [], positionQty: 2 });
    expect(pv.amended.map((i) => i.id)).toEqual([d.id]);
    expect(requestOf(s).legs[0]?.qty).toBe('2');
  });

  test('breakeven seeds from the editable stop', () => {
    const s = seed([
      leg(1),
      leg(2, {
        kind: 'sl',
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
        breakevenAfterTp: true,
      }),
    ]);
    expect(s.breakeven).toBe(true);
  });

  /**
   * #1511: a buyer's stop the ratchet lifted to 0.055 (the user's own 0.04
   * is below it). The editor seeds the line in effect and remembers both
   * numbers; a stop moved past the floor is previewed with the floor as the
   * line that will fire, a tighter one without
   */
  test('breakeven floor: seeded facts, and the preview names the line in effect', () => {
    const s = seed([
      leg(2, {
        kind: 'sl',
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.055' },
        effectiveTriggerPrice: '0.055',
        breakevenFloorPrice: '0.055',
        userTriggerPrice: '0.04',
        breakevenAfterTp: true,
      }),
    ]);
    const d = s.drafts[0] as PositionRuleDraft;
    const ex = s.existing[d.id];
    expect(ex?.breakevenFloor).toEqual({ price: '0.055', favorableUp: true });
    expect(ex?.floorUserPrice).toBe('0.04');
    const preview = (trigger: string) =>
      optionPreviewChanges({
        ...s,
        drafts: [{ ...d, trigger }],
        removed: [],
        positionQty: 2,
      }).amended[0];
    expect(preview('0.05')?.effective).toBe('0.055');
    expect(preview('0.06')?.effective).toBeUndefined();
  });
});

describe('optionProtectionRequest', () => {
  test('passes the endpoint schema: kept, changed, new fixed / trailing legs and a removal', () => {
    const s = seed([
      leg(1),
      leg(2, {
        kind: 'sl',
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
        execution: { type: 'limit', limitOffsetPct: '2' },
      }),
      leg(3, {
        trigger: { source: 'premium', direction: 'risesTo', price: '0.1' },
      }),
    ]);
    const [kept, sl] = s.drafts as [PositionRuleDraft, PositionRuleDraft];
    const drafts = [
      kept,
      { ...sl, trigger: '0.035' },
      newRule('tp', 'trailing', {
        src: 'premium',
        basis: 'change',
        pct: '50',
        cb: '10',
        qty: '0.5',
      }),
      newRule('tp', 'fixed', {
        src: 'premium',
        basis: 'change',
        trigger: '0.09',
        qty: '0.5',
        exec: 'limit',
        limit: '1',
      }),
    ];
    const req = requestOf(s, { drafts, removed: [`leg:${id(3)}`] });
    const parsed = optionProtectionSetRequest.parse(req);
    expect(parsed.legs.map((l) => l.origin.type)).toEqual([
      'existing',
      'existing',
      'new',
      'new',
    ]);
    // Trailing TP: activation from the card's % on the premium axis
    expect(parsed.legs[2]).toMatchObject({
      kind: 'trailing',
      trigger: '0.075',
      callback: { type: 'pct', value: '10' },
      exec: { type: 'market' },
    });
    expect(parsed.legs[3]?.exec).toEqual({ type: 'limit', offsetPct: '1' });
    expect(parsed.legs[1]?.exec).toEqual({ type: 'limit', offsetPct: '2' });
    expect(parsed.remove).toEqual([
      {
        ref: `leg:${id(3)}`,
        side: 'tp',
        origin: {
          type: 'existing',
          carrier: 'platform',
          conditionalId: id(3),
          seen: { revision: 3 },
        },
      },
    ]);
  });

  test('a new trailing stop carries no activation price (it tracks from the anchor)', () => {
    const s = seed([]);
    const req = requestOf(s, {
      drafts: [
        newRule('sl', 'trailing', {
          src: 'premium',
          basis: 'change',
          cb: '20',
          qty: '2',
        }),
      ],
    });
    const parsed = optionProtectionSetRequest.parse(req);
    expect(parsed.legs[0]?.trigger).toBeUndefined();
  });

  test('with breakeven on, the whole remaining set is sent even if one leg changed', () => {
    const s = seed([
      leg(1, { quantity: '25' }),
      leg(2, {
        trigger: { source: 'premium', direction: 'risesTo', price: '0.1' },
        quantity: '25',
      }),
      leg(3, {
        kind: 'sl',
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
        quantity: '100',
        breakevenAfterTp: true,
      }),
    ]);
    const drafts = s.drafts.map((d, i) =>
      i === 0 ? { ...d, trigger: '0.085' } : d,
    );
    const req = requestOf(s, { drafts });
    expect(req.breakeven).toBe(true);
    expect(req.legs.map((l) => l.ref)).toEqual(s.drafts.map((d) => d.id));
    expect(() => optionProtectionSetRequest.parse(req)).not.toThrow();
  });

  test('an existing leg keeps the server spelling of its source (spot stays spot)', () => {
    const s = seed([
      leg(1, {
        trigger: {
          source: 'spot',
          direction: 'risesTo',
          price: '95000',
          refPrice: '90000',
        },
      }),
    ]);
    const card = s.drafts[0] as PositionRuleDraft;
    // The card prints it as the underlying index
    expect(card.src).toBe('underlying');
    const added = newRule('tp', 'fixed', {
      src: 'underlying',
      basis: 'change',
      trigger: '98000',
      qty: '0.5',
    });
    const drafts = [card, added];
    expect(requestSourceOf(card, s.existing, drafts)).toBe('spot');
    // ...and a new underlying-index leg on that side joins it as spot, so the
    // side isn't "mixed" over a spelling
    expect(requestSourceOf(added, s.existing, drafts)).toBe('spot');
    expect(
      optionSetProblem({
        drafts,
        existing: s.existing,
        breakeven: false,
        positionQty: 2,
        ctxOf,
        refPriceOf: () => undefined,
      }),
    ).toBeUndefined();
  });
});

describe('optionSetProblem', () => {
  const problem = (drafts: PositionRuleDraft[], breakeven = false) =>
    optionSetProblem({
      drafts,
      existing: {},
      breakeven,
      positionQty: 2,
      ctxOf,
      refPriceOf: (r) =>
        r.src === 'premium'
          ? 0.06
          : r.src === 'underlying'
            ? 90_000
            : undefined,
    });
  const tp = (over: Partial<PositionRuleDraft>) =>
    newRule('tp', 'fixed', {
      src: 'premium',
      basis: 'change',
      trigger: '0.08',
      qty: '1',
      ...over,
    });

  test('one trigger source per side', () => {
    expect(problem([tp({}), tp({ src: 'underlying', trigger: '95000' })])).toBe(
      'mixed_trigger_sources',
    );
    // Different sources on different sides are fine
    expect(
      problem([
        tp({}),
        newRule('sl', 'fixed', {
          src: 'underlying',
          basis: 'change',
          trigger: '85000',
          qty: '2',
        }),
      ]),
    ).toBeUndefined();
  });

  test('incomplete and wrong-side legs are named before the shape', () => {
    expect(problem([tp({ trigger: '' })])).toBe('incomplete');
    // A premium TP below the live premium fires at once
    expect(problem([tp({ trigger: '0.055' })])).toBe('wrong_side');
  });

  test('a leg larger than the position is refused', () => {
    expect(problem([tp({ qty: '3' })])).toBe('qty_exceeds_position');
  });

  test('a new trailing TP on an axis without a price has no activation to send', () => {
    const trailing = newRule('tp', 'trailing', {
      src: 'perp',
      basis: 'change',
      pct: '10',
      cb: '5',
      qty: '2',
    });
    expect(
      optionSetProblem({
        drafts: [trailing],
        existing: {},
        breakeven: false,
        positionQty: 2,
        ctxOf: () => crossCtx(ctx, undefined),
        refPriceOf: () => undefined,
      }),
    ).toBe('reference_unavailable');
    expect(problem([trailing])).toBeUndefined();
  });

  test('breakeven needs every stop on the premium axis', () => {
    const sl = newRule('sl', 'fixed', {
      src: 'underlying',
      basis: 'change',
      trigger: '85000',
      qty: '2',
    });
    expect(optionBreakevenBlocker([tp({}), sl], 2)).toBe(
      'breakeven_requires_premium',
    );
    expect(problem([tp({}), sl], true)).toBe('breakeven_requires_premium');
    expect(
      optionBreakevenBlocker(
        [tp({}), { ...sl, src: 'premium', trigger: '0.03' }],
        2,
      ),
    ).toBeUndefined();
    expect(optionBreakevenBlocker([tp({ qty: '2' }), sl], 2)).toBe(
      'tp_closes_all',
    );
  });
});

describe('templateBoundOrders', () => {
  test('only orders bound to a reusable template, among those whose legs are edited', () => {
    const s = seed([
      leg(1, { sourceOrderId: ORDER_A, scope: 'order' }),
      leg(2, { sourceOrderId: ORDER_B, scope: 'order' }),
    ]);
    const order = (localOrderId: string, tpsl: Record<string, unknown>) => ({
      localOrderId,
      filledBaseQty: '1',
      covered: true,
      tpsl: { legs: [], ...tpsl },
    });
    const p = {
      coverage: {
        coveredBaseQty: '2',
        totalBaseQty: '2',
        orders: [
          order(ORDER_A, { templateId: id(50) }),
          order(ORDER_B, { templateId: id(51), templateAdhoc: true }),
        ],
      },
    } as unknown as Pick<OptionPanelPosition, 'coverage'>;
    expect(templateBoundOrders(p, s.existing)).toEqual([ORDER_A]);
  });
});

/**
 * #1492 phase 6: a TP/SL row's cancel opens the editor with its legs
 * deleted. Only editable cards can be named: a read-only leg or the
 * backstop stays out of the request, and the request is the same one a
 * user deleting those cards by hand would send.
 */
describe('optionSetProblem: legs from several opening orders (#1543)', () => {
  /**
   * A 2-contract long built by two orders of 1, each with its own TP and a
   * stop closing only its own fill: legal on the per-order path, and the
   * shape the set editor seeds once order legs carry their fill (#1540)
   */
  const orderLeg = (
    n: number,
    order: string,
    over: Partial<ConditionalOrderView> = {},
  ) =>
    leg(n, {
      scope: 'order',
      sourceOrderId: order,
      baseQty: undefined,
      sourceFilledQty: '1',
      quantity: '100',
      ...over,
    });
  const limitStop = (n: number, order: string, price: string) =>
    orderLeg(n, order, {
      kind: 'sl',
      trigger: { source: 'premium', direction: 'fallsTo', price },
      execution: { type: 'limit', limitOffsetPct: '1' },
    });
  const trailingStop = (n: number, order: string, cb: string) =>
    orderLeg(n, order, {
      kind: 'sl',
      trigger: { source: 'premium', direction: 'fallsTo', price: '0.05' },
      trailing: { callbackPct: cb, activationPrice: '0.05' },
    });
  const problemOf = (
    s: ReturnType<typeof seed>,
    drafts: PositionRuleDraft[] = s.drafts,
  ) =>
    optionSetProblem({
      drafts,
      existing: s.existing,
      breakeven: false,
      positionQty: 2,
      ctxOf,
      refPriceOf: () => 0.06,
    });

  test('two untouched partial limit stops: cancelling a TP row is not refused', () => {
    const s = seed([
      orderLeg(1, ORDER_A, {
        trigger: { source: 'premium', direction: 'risesTo', price: '0.08' },
      }),
      limitStop(2, ORDER_A, '0.03'),
      orderLeg(3, ORDER_B, {
        trigger: { source: 'premium', direction: 'risesTo', price: '0.09' },
      }),
      limitStop(4, ORDER_B, '0.035'),
    ]);
    expect(s.readOnly).toEqual([]);
    expect(problemOf(s)).toBeUndefined();
    const cancelled = withLegsRemoved(s, [id(1)]);
    expect(problemOf(s, cancelled.drafts)).toBeUndefined();
    // Editing one of those stops makes it this submission's shape: refused
    const edited = s.drafts.map((d) =>
      d.id === `leg:${id(2)}` ? { ...d, trigger: '0.032' } : d,
    );
    expect(problemOf(s, edited)).toBe('staged_limit_unsupported');
  });

  test('two untouched trailing stops pass; a new trailing stop next to them does not', () => {
    const s = seed([
      orderLeg(1, ORDER_A, {
        trigger: { source: 'premium', direction: 'risesTo', price: '0.08' },
      }),
      trailingStop(2, ORDER_A, '5'),
      trailingStop(3, ORDER_B, '6'),
    ]);
    expect(s.readOnly).toEqual([]);
    expect(problemOf(s, withLegsRemoved(s, [id(1)]).drafts)).toBeUndefined();
    const added = [
      ...s.drafts,
      newRule('sl', 'trailing', {
        src: 'premium',
        basis: 'change',
        cb: '7',
        qty: '1',
      }),
    ];
    expect(problemOf(s, added)).toBe('multiple_trailing');
  });
});

describe('withLegsRemoved', () => {
  test("the row's editable legs leave the list and become removals; read-only legs and the backstop are left alone", () => {
    const s = seed([
      leg(1),
      leg(2, {
        kind: 'sl',
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
      }),
      leg(3, { status: 'triggered' }),
      leg(4, { kind: 'sl', role: 'breakevenBackstop' }),
    ]);
    const first = withLegsRemoved(s, [id(1), id(3), id(4), id(99)]);
    expect(first.drafts.map((d) => d.id)).toEqual([`leg:${id(2)}`]);
    expect(first.removed).toEqual([`leg:${id(1)}`]);
    const req = optionProtectionSetRequest.parse(
      requestOf(s, { drafts: first.drafts, removed: first.removed }),
    );
    expect(req.remove.map((r) => r.origin.conditionalId)).toEqual([id(1)]);
    expect(req.legs.map((l) => l.ref)).toEqual([`leg:${id(2)}`]);
  });

  test('nothing named: the seed as is', () => {
    const s = seed([leg(1)]);
    expect(withLegsRemoved(s, [])).toEqual({
      drafts: s.drafts,
      removed: [],
    });
  });
});
