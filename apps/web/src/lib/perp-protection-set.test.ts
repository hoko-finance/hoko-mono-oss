import { describe, expect, test } from 'bun:test';
import type {
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPlanOrder,
} from '@hoko/schemas';
import { perpProtectionSetRequest } from '@hoko/schemas';
import {
  breakevenBlockerOf,
  breakevenCarried,
  breakevenLineAhead,
  breakevenOnOf,
  derivedPriceString,
  draftQty,
  type ExistingLeg,
  ladderBlockerOf,
  ladderOnOf,
  liveBackstopsOf,
  nativeExistingOrigin,
  nativeRowLeg,
  platformLimitPrice,
  previewChangeCount,
  previewChanges,
  protectionRequest,
  rowAmendViaProtectionSet,
  rowProtectionRequest,
  seedProtection,
  truncQty,
} from './perp-protection-set';
import {
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
} from './position-tpsl-rules';

/**
 * Pure draft ↔ request functions of the protection set editor (#958):
 * attached legs carry the CAS baseline, new legs' absolute price / coin size /
 * absolute order price go into the request as is, percentage shortcuts are
 * truncated to contract precision, migration in the preview, breakeven
 * conditions (D3).
 */

const ACC = '11111111-1111-4111-8111-111111111111';
const COND = '22222222-2222-4222-8222-222222222222';
const ctx: PositionCtx = { entry: 65000, lev: 10, qty: 0.01, long: true };
const grid = { qtyDp: 3, lotSize: 0.001, priceDp: 1 };

const position = (over: Partial<PerpPanelPosition> = {}) =>
  ({
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    side: 'long',
    quantity: '0.01',
    entryPrice: '65000',
    markPrice: '66000',
    unrealizedPnl: '0',
    marginMode: 'cross',
    leverage: 10,
    simulated: true,
    accountId: ACC,
    tpsl: [
      {
        leg: 'stopLoss',
        orderId: 'oco-1',
        triggerPrice: '60000',
        source: 'mark',
        execution: 'limit',
        orderPrice: '59990',
        quantity: '0.01',
      },
    ],
    planTpsl: [
      { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '70000' },
    ],
    platformTpsl: [
      {
        leg: 'takeProfit',
        triggerPrice: '72000',
        conditionalId: COND,
      },
    ],
    ...over,
  }) as unknown as PerpPanelPosition;

const planOrder = {
  planOrderId: 'plan-1',
  exchange: 'okx',
  symbol: 'BTC-USDT-PERP',
  triggerPrice: '70000',
  triggerSource: 'last',
  quantity: '0.005',
  execution: 'market',
} as unknown as PerpPlanOrder;

const platformItem = {
  id: COND,
  kind: 'tp',
  status: 'active',
  revision: 7,
  trigger: { source: 'mark', direction: 'risesTo', price: '72000' },
  execution: { type: 'limit', limitOffsetAbs: '20' },
  quantity: '50',
  baseQty: '0.01',
} as unknown as ConditionalOrderView;

const triggers = { exchangeSide: [planOrder], platformSide: [platformItem] };

describe('seedProtection: existing legs → draft + CAS baseline', () => {
  test('each of the three carriers carries seen; the concession of platform legs folds back into an absolute order price', () => {
    const s = seedProtection(position(), triggers, ctx);
    expect(s.missing).toEqual([]);
    const byCarrier = Object.values(s.existing);
    expect(byCarrier.map((e) => e.origin)).toEqual([
      {
        type: 'existing',
        carrier: 'exchange',
        orderId: 'oco-1',
        seen: {
          triggerPrice: '60000',
          quantity: '0.01',
          orderPrice: '59990',
          source: 'mark',
        },
      },
      {
        type: 'existing',
        carrier: 'plan',
        planOrderId: 'plan-1',
        seen: { triggerPrice: '70000', quantity: '0.005', source: 'last' },
      },
      {
        type: 'existing',
        carrier: 'platform',
        conditionalId: COND,
        seen: { revision: 7 },
      },
    ]);
    const platformDraft = s.drafts[2];
    // Long TP sells: order price = trigger price − offset
    expect(platformDraft?.limit).toBe('71980');
    expect(platformDraft?.qty).toBe('0.005');
    // Attached legs collapsed by default
    expect(s.drafts.every((d) => d.open === false)).toBe(true);
  });

  test('full object of a plan order / platform leg not read → reports missing instead of opening the editor with an incomplete draft', () => {
    const s = seedProtection(
      position(),
      { exchangeSide: [], platformSide: [] },
      ctx,
    );
    expect(s.missing).toEqual(['plan-1', COND]);
  });
});

describe('platformLimitPrice: sub-1e-8 ticks keep the limit on the fill side', () => {
  // OKX SHIB-USDT-SWAP has tickSz 1e-9 and Bitget PEPEUSDT ten decimals. The
  // limit used to be rounded to 8 places, which moved a leg resting at its
  // trigger to the far side of it — and since #2041 judges every leg of the
  // set, that one rounded number blocked every later edit of the position.
  const item = (
    price: string,
    execution: Record<string, string>,
  ): ConditionalOrderView =>
    ({
      ...platformItem,
      trigger: { source: 'mark', direction: 'risesTo', price },
      execution: { type: 'limit', ...execution },
    }) as unknown as ConditionalOrderView;

  test('no offset → the limit is the trigger, digit for digit', () => {
    expect(platformLimitPrice(item('0.000007123', {}), false)).toBe(
      '0.000007123',
    );
    expect(platformLimitPrice(item('0.000007126', {}), true)).toBe(
      '0.000007126',
    );
    expect(platformLimitPrice(item('0.0000071234', {}), true)).toBe(
      '0.0000071234',
    );
  });

  test('absolute offset finer than 1e-8 survives; coarse prices are unchanged', () => {
    expect(
      platformLimitPrice(
        item('0.000007126', { limitOffsetAbs: '0.000000003' }),
        true,
      ),
    ).toBe('0.000007123');
    expect(
      platformLimitPrice(
        item('0.000007126', { limitOffsetAbs: '0.000000003' }),
        false,
      ),
    ).toBe('0.000007129');
    expect(
      platformLimitPrice(item('72000', { limitOffsetAbs: '20' }), true),
    ).toBe('71980');
    expect(
      platformLimitPrice(item('37.65', { limitOffsetPct: '1' }), true),
    ).toBe('37.2735');
  });

  test('seeded draft of a short position passes the limit side check', () => {
    const short: PositionCtx = {
      entry: 0.000008,
      lev: 10,
      qty: 1000000,
      long: false,
    };
    const s = seedProtection(
      position({
        side: 'short',
        entryPrice: '0.000008',
        tpsl: [],
        planTpsl: [],
        platformTpsl: [
          {
            leg: 'takeProfit',
            triggerPrice: '0.000007123',
            conditionalId: COND,
          },
        ],
      } as unknown as Partial<PerpPanelPosition>),
      { exchangeSide: [], platformSide: [item('0.000007123', {})] },
      short,
    );
    expect(s.drafts[0]?.limit).toBe('0.000007123');
  });

  test('derivedPriceString: precision of the finest source, never under 8', () => {
    expect(derivedPriceString(0.000007123, '0.000007123')).toBe('0.000007123');
    expect(derivedPriceString(0.1 + 0.2, '0.1', '0.2')).toBe('0.3');
    expect(derivedPriceString(1.23456789012, '1.5', undefined)).toBe(
      '1.23456789',
    );
  });
});

describe('protectionRequest: draft → request', () => {
  const s = seedProtection(position(), triggers, ctx);
  const build = (
    drafts = s.drafts,
    removed: string[] = [],
    breakeven = false,
  ) =>
    protectionRequest({
      p: position(),
      drafts,
      existing: s.existing,
      removed,
      breakeven,
      ladder: false,
      tpFilled: false,
      idempotencyKey: 'k1',
      ctx,
      grid,
    });

  test('existing legs → existing + seen; absolute trigger price / coin qty / absolute order price of new legs go into the request as is', () => {
    const fresh = newRule('tp', 'fixed', {
      src: 'mark',
      trigger: '68000',
      // The card's "按幅度填" (fill by distance) field is only a derived
      // display: what's submitted is the trigger price
      pct: '46.15',
      qty: '0.004',
      exec: 'limit',
      limit: '67990',
    });
    const req = build([...s.drafts, fresh]);
    expect(perpProtectionSetRequest.safeParse(req).success).toBe(true);
    expect(req.legs.slice(0, 3).map((l) => l.origin.type)).toEqual([
      'existing',
      'existing',
      'existing',
    ]);
    expect(req.legs[3]).toEqual({
      ref: fresh.id,
      side: 'tp',
      kind: 'fixed',
      trigger: '68000',
      qty: '0.004',
      exec: { type: 'limit', price: '67990' },
      src: 'mark',
      origin: { type: 'new' },
    });
  });

  test('deleted existing legs go into remove (with seen), not into legs', () => {
    const exId = s.drafts[0]?.id as string;
    const req = build(
      s.drafts.filter((d) => d.id !== exId),
      [exId],
    );
    expect(req.remove).toEqual([
      { ref: exId, side: 'sl', origin: s.existing[exId]?.origin as never },
    ]);
    expect(req.legs.some((l) => l.ref === exId)).toBe(false);
  });

  test('a new trailing stop has no activation price (trails from open); a trailing TP converts the activation ROE to a price', () => {
    const tsl = newRule('sl', 'trailing', { cb: '2', qty: '0.01' });
    const ttp = newRule('tp', 'trailing', { pct: '10', cb: '1', qty: '0.01' });
    const req = build([tsl, ttp]);
    expect(req.legs[0]?.trigger).toBeUndefined();
    expect(req.legs[0]?.callback).toEqual({ type: 'pct', value: '2' });
    // 10% ROE, 10x → price +1% → 65650
    expect(req.legs[1]?.trigger).toBe('65650');
    expect(perpProtectionSetRequest.safeParse(req).success).toBe(true);
  });

  test('quick percentages converted to coin qty are truncated to contract precision (not rounded)', () => {
    const r = newRule('tp', 'fixed', {
      trigger: '68000',
      qty: '33.33',
      qtyPct: true,
    });
    // 0.01 × 33.33% = 0.003333 → truncated to 0.003, not 0.004
    expect(draftQty(r, { ...ctx, qty: 0.01 }, grid)).toBe('0.003');
    const r2 = newRule('tp', 'fixed', {
      trigger: '68000',
      qty: '75',
      qtyPct: true,
    });
    expect(draftQty(r2, { ...ctx, qty: 0.019 }, grid)).toBe('0.014');
  });

  /**
   * #1430: lots that aren't a power of ten. Truncating by decimals alone left
   * 17 / 0.07 standing, which the server rejects as `qty_off_grid` since #1427
   */
  test('truncQty / draftQty floor to whole lots: lot = 10, lot = 0.05', () => {
    expect(truncQty(17, { qtyDp: 0, lotSize: 10 })).toBe('10');
    expect(truncQty(30, { qtyDp: 0, lotSize: 10 })).toBe('30');
    expect(truncQty(9, { qtyDp: 0, lotSize: 10 })).toBe('');
    expect(truncQty(0.07, { qtyDp: 2, lotSize: 0.05 })).toBe('0.05');
    // 0.15 / 0.05 = 2.9999999999999996 in floats: still three lots
    expect(truncQty(0.15, { qtyDp: 2, lotSize: 0.05 })).toBe('0.15');
    expect(truncQty(0.04, { qtyDp: 2, lotSize: 0.05 })).toBe('');
    // Tolerance in lots, same as the server (PR #1444 review): a large size
    // isn't knocked down a lot by float noise
    expect(truncQty(16777.314, { qtyDp: 3, lotSize: 0.001 })).toBe('16777.314');
    // Lot unknown: decimals only, as before
    expect(truncQty(0.0157, { qtyDp: 3, lotSize: 0 })).toBe('0.015');
    const half = newRule('tp', 'fixed', {
      trigger: '68000',
      qty: '50',
      qtyPct: true,
    });
    // 35 × 50% = 17.5 → 10 on a lot of 10
    expect(draftQty(half, { ...ctx, qty: 35 }, { qtyDp: 0, lotSize: 10 })).toBe(
      '10',
    );
    // 0.35 × 50% = 0.175 → 0.15 on a lot of 0.05
    expect(
      draftQty(half, { ...ctx, qty: 0.35 }, { qtyDp: 2, lotSize: 0.05 }),
    ).toBe('0.15');
  });
});

describe('previewChanges', () => {
  const s = seedProtection(position(), triggers, ctx);
  test('breakeven checked → target carrier is the platform: exchange legs and plan-order legs are "migrate", platform legs are "keep"', () => {
    const pv = previewChanges({
      drafts: s.drafts,
      existing: s.existing,
      removed: [],
      breakeven: true,
      nativeUnavailable: false,
      backstops: [],
      tpFilled: false,
      ctx,
      grid,
    });
    expect(pv.target).toBe('platform');
    expect(pv.migrated.map((i) => [i.side, i.from, i.to])).toEqual([
      ['sl', 'exchange', 'platform'],
      ['tp', 'plan', 'platform'],
    ]);
    expect(pv.kept.map((i) => i.from)).toEqual(['platform']);
  });

  test('edited plan-order legs → amend; deleted → cancel; new → place', () => {
    const [ex, plan, pf] = s.drafts;
    if (!ex || !plan || !pf) throw new Error('seed');
    const pv = previewChanges({
      drafts: [
        { ...plan, trigger: '71000' },
        pf,
        newRule('tp', 'fixed', { trigger: '75000', qty: '0.001' }),
      ],
      existing: s.existing,
      removed: [ex.id],
      breakeven: false,
      nativeUnavailable: false,
      backstops: [],
      tpFilled: false,
      ctx,
      grid,
    });
    // The retained platform leg remains → the target is still platform, so the
    // plan order leg is migrated (only native → platform)
    expect(pv.target).toBe('platform');
    expect(pv.migrated.map((i) => i.from)).toEqual(['plan']);
    expect(pv.canceled.map((i) => i.from)).toEqual(['exchange']);
    expect(pv.placed.map((i) => i.to)).toEqual(['platform']);
  });
});

describe('breakevenBlockerOf (D3)', () => {
  const sl = newRule('sl', 'fixed', { trigger: '60000', qty: '0.01' });
  test('existing SL + one 50% TP → can be checked', () => {
    const tp = newRule('tp', 'fixed', { trigger: '70000', qty: '0.005' });
    expect(breakevenBlockerOf([sl, tp], ctx, grid, false)).toBeNull();
  });
  test('single 100% TP → cannot be checked (tp_closes_all), stop or not; no SL needed otherwise (#1645)', () => {
    const tp = newRule('tp', 'fixed', { trigger: '70000', qty: '0.01' });
    expect(breakevenBlockerOf([sl, tp], ctx, grid, false)).toBe(
      'tp_closes_all',
    );
    expect(breakevenBlockerOf([tp], ctx, grid, false)).toBe('tp_closes_all');
    const half = newRule('tp', 'fixed', { trigger: '70000', qty: '0.005' });
    expect(breakevenBlockerOf([half], ctx, grid, false)).toBeNull();
  });
  test('a TP already filled (#1539): a single TP covering the rest no longer blocks, stop or not', () => {
    const tp = newRule('tp', 'fixed', { trigger: '70000', qty: '0.01' });
    expect(breakevenBlockerOf([sl, tp], ctx, grid, true)).toBeNull();
    expect(breakevenBlockerOf([sl], ctx, grid, true)).toBeNull();
    expect(breakevenBlockerOf([tp], ctx, grid, true)).toBeNull();
  });
});

describe('breakevenOnOf: one place for "is breakeven on" (four copies before)', () => {
  const position = {
    platformTpsl: [
      { leg: 'stopLoss', conditionalId: 'c-sl' },
      { leg: 'takeProfit', conditionalId: 'c-tp' },
    ],
  } as unknown as PerpPanelPosition;
  test("on when the platform stop-loss carries breakevenAfterTp; a TP's flag doesn't count", () => {
    expect(
      breakevenOnOf(position, {
        platformSide: [{ id: 'c-sl', breakevenAfterTp: true }],
      } as never),
    ).toBe(true);
    expect(
      breakevenOnOf(position, {
        platformSide: [{ id: 'c-tp', breakevenAfterTp: true }],
      } as never),
    ).toBe(false);
    expect(breakevenOnOf(position, undefined)).toBe(false);
  });

  // #1539 re-review B: the user's own stop filled, the backstop guards the
  // rest — read as off, the next submit with a new stop switched breakeven
  // off and the server cancelled the armed backstop
  const onlyBackstop = {
    platformTpsl: [{ leg: 'takeProfit', conditionalId: 'c-tp' }],
    platformBackstops: [
      { conditionalId: 'c-bk', effectiveTriggerPrice: '100' },
    ],
  } as unknown as PerpPanelPosition;
  test('no user stop left + a backstop with a job → on; a retired one / a user stop without breakeven → off', () => {
    const views = (bk: Record<string, unknown>) =>
      ({
        platformSide: [
          { id: 'c-tp' },
          { id: 'c-bk', role: 'breakevenBackstop', ...bk },
        ],
      }) as never;
    expect(breakevenOnOf(onlyBackstop, views({}))).toBe(true);
    expect(liveBackstopsOf(onlyBackstop, views({}))).toHaveLength(1);
    // Server says it can never arm any more (engine reaps it shortly)
    expect(breakevenOnOf(onlyBackstop, views({ backstopRetired: true }))).toBe(
      false,
    );
    // A user stop without breakeven is the user's answer, not the backstop's
    const withStop = {
      ...onlyBackstop,
      platformTpsl: [
        ...(onlyBackstop.platformTpsl ?? []),
        { leg: 'stopLoss', conditionalId: 'c-sl' },
      ],
    } as unknown as PerpPanelPosition;
    expect(breakevenOnOf(withStop, views({}))).toBe(false);
    // A native stop can't carry breakeven: it doesn't switch it off (#1539
    // third review 3 — an add order's attached stop next to the backstop)
    const withNative = {
      ...onlyBackstop,
      planTpsl: [{ leg: 'stopLoss', planOrderId: 'p1' }],
      tpsl: [{ leg: 'stopLoss', orderId: 'x1' }],
    } as unknown as PerpPanelPosition;
    expect(breakevenOnOf(withNative, views({}))).toBe(true);
    // …and its row amend stays native instead of migrating it without
    // breakeven
    expect(rowAmendViaProtectionSet(withNative, views({}))).toBe(false);
    expect(
      rowAmendViaProtectionSet(
        { platformBackstops: onlyBackstop.platformBackstops },
        views({ backstopRetired: true }),
      ),
    ).toBe(true);
    // Views not read yet: no guess
    expect(breakevenOnOf(onlyBackstop, undefined)).toBe(false);
    // ① dormant (awaiting TP1, the user's stop filled first): on too
    const dormant = {
      ...onlyBackstop,
      platformBackstops: [{ conditionalId: 'c-bk' }],
    } as unknown as PerpPanelPosition;
    expect(breakevenOnOf(dormant, views({ trigger: undefined }))).toBe(true);
  });
});

describe('breakevenCarried: what the set submits (#1539 re-review B)', () => {
  test('a set with no stop carries it too (#1645); one that closes all at once carries none', () => {
    const tp = newRule('tp', 'fixed', { trigger: '70000', qty: '0.005' });
    const sl = newRule('sl', 'fixed', { trigger: '62000', qty: '0.003' });
    expect(breakevenCarried(true, [tp], ctx, grid, false)).toBe(true);
    const all = { ...tp, qty: '0.01' };
    expect(breakevenCarried(true, [all], ctx, grid, false)).toBe(false);
    expect(breakevenCarried(true, [tp, sl], ctx, grid, false)).toBe(true);
    expect(breakevenCarried(false, [tp, sl], ctx, grid, false)).toBe(false);
  });
});

describe('preview: what the submit does to the breakeven backstop (#1539 re-review)', () => {
  // Long 0.01; the user's own stop filled, TP1 filled; TP2 is 0.002
  const tp2 = newRule('tp', 'fixed', {
    id: 'tp2',
    trigger: '70000',
    qty: '0.002',
  });
  const newSl = newRule('sl', 'fixed', {
    id: 'sl2',
    trigger: '62000',
    qty: '0.003',
  });
  const armed = [
    {
      groupId: 'g1',
      trigger: { source: 'mark', direction: 'fallsTo', price: '65065' },
    },
  ] as Pick<ConditionalOrderView, 'trigger' | 'groupId'>[];
  const pv = (over: {
    drafts: PositionRuleDraft[];
    breakeven: boolean;
    removed?: string[];
    existing?: Record<string, ExistingLeg>;
    backstops?: Pick<ConditionalOrderView, 'trigger' | 'groupId'>[];
  }) =>
    previewChanges({
      drafts: over.drafts,
      existing: over.existing ?? {},
      removed: over.removed ?? [],
      breakeven: over.breakeven,
      nativeUnavailable: false,
      backstops: over.backstops ?? armed,
      tpFilled: false,
      ctx,
      grid,
    }).backstop;
  test('② no stop in the set: the backstop stays, at its line (breakeven ticked but not carried)', () => {
    expect(pv({ drafts: [tp2], breakeven: true })).toEqual({
      action: 'kept',
      armedAt: '65065',
    });
    // Dormant (awaiting TP1): kept, no line yet
    expect(pv({ drafts: [tp2], breakeven: true, backstops: [{}] })).toEqual({
      action: 'kept',
    });
  });
  test('③ a stop added with breakeven ticked: the backstop stays (moves with its line)', () => {
    expect(pv({ drafts: [tp2, newSl], breakeven: true })?.action).toBe('kept');
  });
  test('④ breakeven unticked, then a stop: the backstop is canceled', () => {
    expect(pv({ drafts: [tp2, newSl], breakeven: false })?.action).toBe(
      'canceled',
    );
  });
  test('⑤ the only stop removed, none added: kept while breakeven stays ticked (#1645), canceled with it unticked (#1548)', () => {
    const sl = newRule('sl', 'fixed', {
      id: 'x-sl',
      trigger: '62000',
      qty: '0.003',
    });
    const removing = (breakeven: boolean) =>
      pv({
        drafts: [tp2],
        breakeven,
        removed: ['x-sl'],
        existing: {
          'x-sl': {
            carrier: 'platform',
            side: 'sl',
            seed: sl,
            groupId: 'g1',
            origin: {
              type: 'existing',
              carrier: 'platform',
              conditionalId: 'c-x-sl',
              seen: { revision: 1 },
            },
          } as unknown as ExistingLeg,
        },
      })?.action;
    expect(removing(true)).toBe('kept');
    expect(removing(false)).toBe('canceled');
  });
  // A removal-only submit (no drafts) carries no breakeven: there the
  // removed stop alone decides
  test("L3 (#1539 third review): a native stop or another group's stop removed says nothing about the backstop", () => {
    const sl = newRule('sl', 'fixed', {
      id: 'x-sl',
      trigger: '62000',
      qty: '0.003',
    });
    const removedAs = (leg: Partial<ExistingLeg>) =>
      pv({
        drafts: [],
        breakeven: true,
        removed: ['x-sl'],
        existing: {
          'x-sl': { side: 'sl', seed: sl, ...leg } as unknown as ExistingLeg,
        },
      })?.action;
    expect(removedAs({ carrier: 'exchange' })).toBe('kept');
    expect(removedAs({ carrier: 'platform', groupId: 'g2' })).toBe('kept');
    expect(removedAs({ carrier: 'platform', groupId: 'g1' })).toBe('canceled');
  });
  test('L3 (#1539 third review): the last TP of a dormant backstop removed → it can never arm: canceled', () => {
    const stop = { ...newSl, qty: '0.005' };
    // Dormant, the stop keeps breakeven, no TP left and none filled
    expect(
      pv({ drafts: [stop], breakeven: true, backstops: [{ groupId: 'g1' }] })
        ?.action,
    ).toBe('canceled');
  });
  test('stops raised to the whole position: canceled; no live backstop: one placed with breakeven on, else nothing to say', () => {
    const full = { ...newSl, qty: '0.01' };
    expect(pv({ drafts: [tp2, full], breakeven: true })?.action).toBe(
      'canceled',
    );
    // TPs only + breakeven (#1645): the backstop is the whole stop
    expect(pv({ drafts: [tp2], breakeven: true, backstops: [] })).toEqual({
      action: 'placed',
      armsNow: false,
    });
    expect(
      pv({ drafts: [tp2], breakeven: false, backstops: [] }),
    ).toBeUndefined();
  });
});

describe('preview lists every write (#1580)', () => {
  const tp2 = newRule('tp', 'fixed', {
    id: 'tp2',
    trigger: '70000',
    qty: '0.002',
  });
  const sl = newRule('sl', 'fixed', {
    id: 'x-sl',
    trigger: '62000',
    qty: '0.003',
  });
  const existingSl = (
    breakevenAfterTp: boolean,
    breakevenLadder = false,
  ): Record<string, ExistingLeg> => ({
    'x-sl': {
      carrier: 'platform',
      side: 'sl',
      seed: sl,
      origin: {
        type: 'existing',
        carrier: 'platform',
        conditionalId: 'c-x-sl',
        seen: { revision: 1 },
      },
      ...(breakevenAfterTp ? { breakevenAfterTp: true } : {}),
      ...(breakevenLadder ? { breakevenLadder: true } : {}),
    } as unknown as ExistingLeg,
  });
  const pv = (o: {
    breakeven: boolean;
    ladder?: boolean;
    existing?: Record<string, ExistingLeg>;
    drafts?: PositionRuleDraft[];
    tpFilled?: boolean;
  }) =>
    previewChanges({
      drafts: o.drafts ?? [tp2, sl],
      existing: o.existing ?? existingSl(false),
      removed: [],
      breakeven: o.breakeven,
      ...(o.ladder !== undefined ? { ladder: o.ladder } : {}),
      nativeUnavailable: false,
      backstops: [],
      tpFilled: o.tpFilled ?? false,
      ctx,
      grid,
    });
  test('① ticking breakeven on a set with stops < 100%: the new backstop is listed', () => {
    expect(pv({ breakeven: true }).backstop).toEqual({
      action: 'placed',
      armsNow: false,
    });
    // After TP1 with no TP left: placed, armed on placing (#1579)
    expect(
      pv({ breakeven: true, tpFilled: true, drafts: [sl] }).backstop,
    ).toEqual({ action: 'placed', armsNow: true });
    // Breakeven off: nothing
    expect(pv({ breakeven: false }).backstop).toBeUndefined();
  });
  test('② a stop whose breakeven the submit switches is amended, saying so; unswitched stays kept', () => {
    const on = pv({ breakeven: true, existing: existingSl(false) });
    expect(on.amended).toEqual([
      expect.objectContaining({ id: 'x-sl', breakevenTo: true }),
    ]);
    expect(on.kept).toEqual([]);
    const off = pv({ breakeven: false, existing: existingSl(true) });
    expect(off.amended).toEqual([
      expect.objectContaining({ id: 'x-sl', breakevenTo: false }),
    ]);
    const same = pv({ breakeven: true, existing: existingSl(true) });
    expect(same.amended).toEqual([]);
    expect(same.kept.map((i) => i.id)).toEqual(['x-sl']);
  });
  test('#2232 switching only the ladder with breakeven already on is a change to confirm (2026-12-18)', () => {
    // Breakeven on, stop stored plain: ticking "按档位移动" alone used to
    // leave every stop "kept" → "确认 0 项变更", footer disabled
    const on = pv({
      breakeven: true,
      ladder: true,
      existing: existingSl(true),
    });
    expect(on.amended).toEqual([
      expect.objectContaining({ id: 'x-sl', ladderTo: true }),
    ]);
    expect(on.amended[0]).not.toHaveProperty('breakevenTo');
    expect(on.kept).toEqual([]);
    // And back off
    const off = pv({
      breakeven: true,
      ladder: false,
      existing: existingSl(true, true),
    });
    expect(off.amended).toEqual([
      expect.objectContaining({ id: 'x-sl', ladderTo: false }),
    ]);
    // Unchanged ladder: kept
    const same = pv({
      breakeven: true,
      ladder: true,
      existing: existingSl(true, true),
    });
    expect(same.amended).toEqual([]);
    expect(same.kept.map((i) => i.id)).toEqual(['x-sl']);
    // The flip is one more line than the same set left as is (this fixture's
    // TP draft and backstop are new in both)
    expect(previewChangeCount(on, true)).toBe(
      previewChangeCount(same, false) + 1,
    );
  });
  test('#2232 breakeven switched off: the row says breakeven off, not a separate ladder line', () => {
    const out = pv({
      breakeven: false,
      ladder: true,
      existing: existingSl(true, true),
    });
    expect(out.amended).toEqual([
      expect.objectContaining({ id: 'x-sl', breakevenTo: false }),
    ]);
    expect(out.amended[0]).not.toHaveProperty('ladderTo');
  });
  test('#2232 breakeven and ladder ticked together: the row carries both', () => {
    const out = pv({
      breakeven: true,
      ladder: true,
      existing: existingSl(false),
    });
    expect(out.amended).toEqual([
      expect.objectContaining({
        id: 'x-sl',
        breakevenTo: true,
        ladderTo: true,
      }),
    ]);
  });
  test('#1595 a plan-carried stop migrated by ticking breakeven: the migrate row carries the switch, the TP row does not', () => {
    const plan = (id: string, side: 'tp' | 'sl', seed: PositionRuleDraft) =>
      ({
        carrier: 'plan',
        side,
        seed,
        origin: { type: 'existing', carrier: 'plan', orderId: `o-${id}` },
      }) as unknown as ExistingLeg;
    const out = pv({
      breakeven: true,
      existing: {
        'x-sl': plan('x-sl', 'sl', sl),
        [tp2.id]: plan('tp', 'tp', tp2),
      },
    });
    expect(out.target).toBe('platform');
    expect(out.migrated).toEqual([
      expect.not.objectContaining({ breakevenTo: expect.anything() }),
      expect.objectContaining({ id: 'x-sl', breakevenTo: true }),
    ]);
    expect(out.amended).toEqual([]);
    // Two migrate rows + the new backstop line = 3, nothing for the tick
    expect(previewChangeCount(out, true)).toBe(3);
  });
});

describe('previewChangeCount (#1595: one per preview line)', () => {
  const item = { id: 'a', side: 'sl', kind: 'fixed', price: '1' } as const;
  const empty = { amended: [], canceled: [], placed: [], migrated: [] };
  test('the tick alone, landing on no leg, is not an item', () => {
    expect(previewChangeCount(empty, true)).toBe(0);
  });
  test('every stop deleted with breakeven on: the cancel and the backstop line', () => {
    expect(
      previewChangeCount(
        { ...empty, canceled: [item], backstop: { action: 'canceled' } },
        true,
      ),
    ).toBe(2);
  });
  test('a backstop line counts when the tick caused it, even with no leg row', () => {
    const p = { ...empty, backstop: { action: 'canceled' as const } };
    expect(previewChangeCount(p, true)).toBe(1);
    // …but is not on its own a reason to submit
    expect(previewChangeCount(p, false)).toBe(0);
  });
  test('a kept backstop is not a write', () => {
    expect(
      previewChangeCount(
        {
          ...empty,
          amended: [item],
          backstop: { action: 'kept', line: '1' } as never,
        },
        false,
      ),
    ).toBe(1);
  });
});

describe('order-tab row amend through the protection set (#1489)', () => {
  const snapGrid = {
    snapPx: (v: string) => Math.round(Number(v) * 10) / 10,
    snapQty: (v: string) => Math.floor(Number(v) * 1000) / 1000,
    priceDp: 1,
    qtyDp: 3,
  };
  const exchangeTarget = {
    carrier: 'exchange' as const,
    leg: position().tpsl?.[0] as NonNullable<PerpPanelPosition['tpsl']>[0],
  };
  const planTarget = {
    carrier: 'plan' as const,
    order: planOrder,
    leg: 'takeProfit' as const,
  };

  test('breakeven: only a position known to have it off goes through the set', () => {
    // No platform legs at all: nothing can carry breakeven
    expect(
      rowAmendViaProtectionSet(position({ platformTpsl: [] }), undefined),
    ).toBe(true);
    expect(rowAmendViaProtectionSet(position(), triggers)).toBe(true);
    // Platform legs not read yet: unknown, keep the native amend
    expect(rowAmendViaProtectionSet(position(), undefined)).toBe(false);
    const sl = {
      ...platformItem,
      id: 'c-sl',
      kind: 'sl',
      breakevenAfterTp: true,
    } as unknown as ConditionalOrderView;
    expect(
      rowAmendViaProtectionSet(
        position({
          platformTpsl: [
            { leg: 'stopLoss', triggerPrice: '61000', conditionalId: 'c-sl' },
          ],
        } as Partial<PerpPanelPosition>),
        { platformSide: [sl] },
      ),
    ).toBe(false);
  });

  test('the editor and the row name a native leg with the same CAS baseline', () => {
    const s = seedProtection(position(), triggers, ctx);
    const origins = Object.values(s.existing).map((e) => e.origin);
    expect(origins[0]).toEqual(nativeExistingOrigin(exchangeTarget));
    expect(origins[1]).toEqual(nativeExistingOrigin(planTarget));
  });

  test('exchange leg: the snapped trigger changes, untouched fields go back as read', () => {
    const rule = newRule('sl', 'fixed', {
      src: 'mark',
      trigger: '61000.04',
      qty: '0.01',
      exec: 'limit',
      limit: '59990',
    });
    const leg = nativeRowLeg({
      ref: 'leg:0',
      target: exchangeTarget,
      rule,
      grid: snapGrid,
      positionQty: '0.01',
    });
    expect(leg).toEqual({
      ref: 'leg:0',
      side: 'sl',
      kind: 'fixed',
      trigger: '61000',
      qty: '0.01',
      exec: { type: 'limit', price: '59990' },
      src: 'mark',
      origin: nativeExistingOrigin(exchangeTarget),
    });
  });

  test('plan leg: trigger unaligned for the server, switched to limit with a price', () => {
    const rule = newRule('tp', 'fixed', {
      src: 'last',
      trigger: '70500',
      qty: '0.005',
      exec: 'limit',
      limit: '70490',
    });
    const leg = nativeRowLeg({
      ref: 'leg:1',
      target: planTarget,
      rule,
      grid: snapGrid,
      positionQty: '0.01',
    });
    expect(leg).toMatchObject({
      trigger: '70500',
      qty: '0.005',
      exec: { type: 'limit', price: '70490' },
      src: 'last',
    });
  });

  test('the request names only the given legs, removes nothing, breakeven off — and parses', () => {
    const rule = newRule('tp', 'fixed', {
      src: 'last',
      exec: 'market',
      trigger: '70500',
      qty: '0.005',
    });
    const req = rowProtectionRequest({
      p: position(),
      legs: [
        nativeRowLeg({
          ref: 'leg:0',
          target: planTarget,
          rule,
          grid: snapGrid,
          positionQty: '0.01',
        }),
      ],
      idempotencyKey: 'ps-row',
    });
    expect(req.legs).toHaveLength(1);
    expect(req.remove).toEqual([]);
    expect(req.breakeven).toBe(false);
    expect(perpProtectionSetRequest.safeParse(req).success).toBe(true);
  });
});

describe('preview: the breakeven line past the price (#1586)', () => {
  const ctx104 = { entry: 104, lev: 10, qty: 1, long: true };
  const ahead = (over: Partial<Parameters<typeof breakevenLineAhead>[0]>) =>
    breakevenLineAhead({
      breakeven: true,
      tpFilled: true,
      hasStop: true,
      floors: [],
      ctx: ctx104,
      refPrice: 103.5,
      priceTick: 0.01,
      ...over,
    });
  test('nothing held yet → the server refuses; a line held in the group → engine holds it', () => {
    expect(ahead({})?.action).toBe('refused');
    expect(ahead({ floors: ['100.1'] })).toEqual({
      line: '104.13',
      held: '100.1',
      action: 'held',
    });
    // The held line itself past the price (that protection is firing)
    expect(ahead({ floors: ['100.1'], refPrice: 100 })?.action).toBe(
      'floorCrossed',
    );
  });
  test('price on the safe side, no TP filled, or no breakeven: nothing to say', () => {
    expect(ahead({ refPrice: 105 })).toBeUndefined();
    expect(ahead({ tpFilled: false })).toBeUndefined();
    expect(ahead({ breakeven: false })).toBeUndefined();
    expect(ahead({ hasStop: false })).toBeUndefined();
  });
});

describe('breakeven ladder (#2232)', () => {
  test('ladderOnOf: read off the platform stops’ views', () => {
    const p = {
      platformTpsl: [
        { leg: 'stopLoss', triggerPrice: '95', conditionalId: 'c-sl' },
      ],
      platformBackstops: [],
    } as unknown as PerpPanelPosition;
    const views = (mode?: 'ladder') => ({
      platformSide: [
        {
          id: 'c-sl',
          breakevenAfterTp: true,
          ...(mode ? { breakevenMode: mode } : {}),
        },
      ] as unknown as ConditionalOrderView[],
    });
    expect(ladderOnOf(p, views('ladder'))).toBe(true);
    expect(ladderOnOf(p, views())).toBe(false);
    expect(ladderOnOf(p, undefined)).toBe(false);
  });

  test('ladderBlockerOf: a filled TP means one left is enough', () => {
    const one = [
      newRule('tp', 'fixed', { trigger: '72000', qty: String(ctx.qty) }),
    ];
    expect(ladderBlockerOf(one, ctx, grid, false)).toBe('ladder_too_few_rungs');
    expect(ladderBlockerOf(one, ctx, grid, true)).toBeNull();
  });
});
