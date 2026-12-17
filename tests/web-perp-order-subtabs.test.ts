/**
 * Classification rules for the four sub-tabs of the perp panel's "当前委托"
 * (open orders) (apps/web/src/lib/order-subtabs.ts).
 *
 * Why lock it: misclassification raises no error; the user just can't find
 * their SL in the "止盈止损" (TP/SL) tab, or sees an order there that would
 * actually open a position. The two rules most prone to "casual
 * simplification":
 *  - A **missing** reduceOnly (Bitget doesn't read it back, and the ledger
 *    can't fill it in) must go to plan orders, never be treated as a
 *    protection order;
 *  - trailing legs go to trailing orders regardless of kind, and fixed legs
 *    go to TP/SL whether or not they have a breakeven ratchet.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-order-leverage-badge).
 */
import { describe, expect, test } from 'bun:test';
import type { ConditionalOrderView, PerpPlanOrder } from '@hoko/schemas';
import {
  closeDirectionOf,
  groupPlanTpslByOco,
  groupPlatformCondByOrder,
  groupPositionTpslByOrder,
  legTriggerUp,
  planLegOf,
  planOrderSubTab,
  platformOrderSubTab,
  tradeDirection,
} from '../apps/web/src/lib/order-subtabs';

const PLAN: PerpPlanOrder = {
  planOrderId: 'p1',
  exchange: 'okx',
  symbol: 'BTC-USDT-SWAP',
  side: 'buy',
  quantity: '1',
  triggerPrice: '60000',
  triggerSource: 'mark',
  execution: 'market',
};

const LEG: ConditionalOrderView = {
  id: '0f2b7a2e-3f6c-4c7e-9d6a-1f4d2b7c8e90',
  exchange: 'okx',
  accountId: '00000000-0000-4000-8000-000000000830',
  simulated: false,
  symbol: 'BTC-USDT-SWAP',
  marketType: 'perp',
  kind: 'sl',
  status: 'active',
  trigger: { source: 'mark', price: '58000', direction: 'fallsTo' },
  quantity: '100',
  createdAt: 1_700_000_000_000,
};

describe('planOrderSubTab (exchange-side plan orders)', () => {
  test('reduceOnly=true → TP/SL (native attach and manually checked reduce-only both close at price)', () => {
    expect(planOrderSubTab({ ...PLAN, reduceOnly: true })).toBe('tpsl');
  });

  test('reduceOnly=false → plan order, still a plan order even with attached TP/SL', () => {
    expect(planOrderSubTab({ ...PLAN, reduceOnly: false })).toBe('plan');
    expect(
      planOrderSubTab({
        ...PLAN,
        reduceOnly: false,
        tpTriggerPrice: '65000',
        slTriggerPrice: '55000',
      }),
    ).toBe('plan');
  });

  test('reduceOnly missing (exchange does not read it back, ledger cannot fill it) → plan order, not treated as protection', () => {
    expect(planOrderSubTab(PLAN)).toBe('plan');
    expect(planOrderSubTab({ ...PLAN, side: undefined })).toBe('plan');
  });
});

describe('tradeDirection (the "direction" column of the trigger order table)', () => {
  test('side × reduceOnly four cells: open long / open short / close short / close long', () => {
    expect(tradeDirection('buy', false)).toBe('openLong');
    expect(tradeDirection('sell', false)).toBe('openShort');
    expect(tradeDirection('buy', true)).toBe('closeShort');
    expect(tradeDirection('sell', true)).toBe('closeLong');
  });

  test('side missing → no direction invented', () => {
    expect(tradeDirection(undefined, true)).toBeUndefined();
    expect(tradeDirection(undefined, undefined)).toBeUndefined();
  });

  test('reduceOnly missing → falls back to buy/sell, never calling a close order an open', () => {
    expect(tradeDirection('buy', undefined)).toBe('buy');
    expect(tradeDirection('sell', undefined)).toBe('sell');
  });

  test('protection legs follow the side of the protected position: long is always close long, short always close short', () => {
    expect(closeDirectionOf('long')).toBe('closeLong');
    expect(closeDirectionOf('short')).toBe('closeShort');
    expect(closeDirectionOf(undefined)).toBeUndefined();
  });
});

describe('platformOrderSubTab (platform-side conditional orders)', () => {
  test('fixed-price tp / sl legs → TP/SL', () => {
    expect(platformOrderSubTab(LEG)).toBe('tpsl');
    expect(platformOrderSubTab({ ...LEG, kind: 'tp' })).toBe('tpsl');
  });

  test('fixed legs raised by the breakeven ratchet are still TP/SL', () => {
    expect(
      platformOrderSubTab({ ...LEG, effectiveTriggerPrice: '60500' }),
    ).toBe('tpsl');
  });

  test('legs with trailing → trailing orders, regardless of kind or activation', () => {
    const trailing = {
      activationPrice: '61000',
      callbackPct: '1',
    };
    expect(platformOrderSubTab({ ...LEG, trailing })).toBe('trail');
    expect(platformOrderSubTab({ ...LEG, kind: 'tp', trailing })).toBe('trail');
    expect(
      platformOrderSubTab({ ...LEG, trailing, trailingExtreme: '62000' }),
    ).toBe('trail');
  });

  test('entry / timed_close (currently options only) land in plan orders instead of disappearing', () => {
    expect(platformOrderSubTab({ ...LEG, kind: 'entry' })).toBe('plan');
    expect(platformOrderSubTab({ ...LEG, kind: 'timed_close' })).toBe('plan');
  });
});

describe('legTriggerUp (whether the "TP/SL" column prints ≥ or ≤)', () => {
  test('long: take-profit up, stop-loss down; short flips entirely', () => {
    expect(legTriggerUp('takeProfit', 'long')).toBe(true);
    expect(legTriggerUp('stopLoss', 'long')).toBe(false);
    expect(legTriggerUp('takeProfit', 'short')).toBe(false);
    expect(legTriggerUp('stopLoss', 'short')).toBe(true);
  });

  test('position side unknown → no comparison sign (printing it reversed is worse than not printing)', () => {
    expect(legTriggerUp('takeProfit', undefined)).toBeUndefined();
    expect(legTriggerUp('stopLoss', undefined)).toBeUndefined();
  });
});

describe('groupPositionTpslByOrder (one row = one exchange protection order)', () => {
  const leg = (orderId: string, l: 'takeProfit' | 'stopLoss') => ({
    orderId,
    leg: l,
  });

  test('two legs with the same orderId form one group: canceling cancels the whole order', () => {
    const out = groupPositionTpslByOrder([
      leg('a1', 'stopLoss'),
      leg('a1', 'takeProfit'),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.orderId).toBe('a1');
    expect(out[0]?.legs.map((x) => x.leg)).toEqual(['takeProfit', 'stopLoss']);
  });

  test('different orders are not merged; groups keep first-appearance order', () => {
    const out = groupPositionTpslByOrder([
      leg('b2', 'stopLoss'),
      leg('a1', 'takeProfit'),
      leg('b2', 'takeProfit'),
    ]);
    expect(out.map((g) => g.orderId)).toEqual(['b2', 'a1']);
    expect(out[0]?.legs.map((x) => x.leg)).toEqual(['takeProfit', 'stopLoss']);
    expect(out[1]?.legs).toHaveLength(1);
  });

  test('single-leg orders still form one row; empty list → zero rows ("no protection" is for the position row to say)', () => {
    expect(groupPositionTpslByOrder([leg('c3', 'stopLoss')])).toHaveLength(1);
    expect(groupPositionTpslByOrder([])).toEqual([]);
  });

  test('input is not mutated (the snapshot is the one read elsewhere too)', () => {
    const legs = [leg('a1', 'stopLoss'), leg('a1', 'takeProfit')];
    groupPositionTpslByOrder(legs);
    expect(legs.map((x) => x.leg)).toEqual(['stopLoss', 'takeProfit']);
  });
});

describe('groupPlatformCondByOrder (one row = all legs placed by one order)', () => {
  const leg = (
    id: string,
    kind: 'tp' | 'sl',
    price: string,
    over: Partial<ConditionalOrderView> = {},
  ): ConditionalOrderView => ({
    ...LEG,
    id: `0f2b7a2e-3f6c-4c7e-9d6a-1f4d2b7c8e${id}`,
    kind,
    trigger: {
      source: 'mark',
      price,
      direction: kind === 'tp' ? 'risesTo' : 'fallsTo',
    },
    ...over,
  });
  const G1 = '11111111-3f6c-4c7e-9d6a-1f4d2b7c8e90';

  test('legs with the same groupId form one group: take-profit first, stop-loss after', () => {
    const out = groupPlatformCondByOrder([
      leg('01', 'sl', '58000', { groupId: G1, positionSide: 'long' }),
      leg('02', 'tp', '65000', { groupId: G1, positionSide: 'long' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.legs.map((l) => l.kind)).toEqual(['tp', 'sl']);
  });

  test('staged take-profits ordered by trigger sequence: ascending for long, descending for short', () => {
    const long = groupPlatformCondByOrder([
      leg('03', 'tp', '67000', { groupId: G1, positionSide: 'long' }),
      leg('04', 'tp', '65000', { groupId: G1, positionSide: 'long' }),
      leg('05', 'sl', '58000', { groupId: G1, positionSide: 'long' }),
    ]);
    expect(long[0]?.legs.map((l) => l.trigger?.price)).toEqual([
      '65000',
      '67000',
      '58000',
    ]);
    const short = groupPlatformCondByOrder([
      leg('06', 'tp', '50000', { groupId: G1, positionSide: 'short' }),
      leg('07', 'tp', '52000', { groupId: G1, positionSide: 'short' }),
    ]);
    expect(short[0]?.legs.map((l) => l.trigger?.price)).toEqual([
      '52000',
      '50000',
    ]);
  });

  test('rows without groupId each form their own group, never merged into a pile of "unknown owner"', () => {
    const out = groupPlatformCondByOrder([
      leg('08', 'tp', '65000'),
      leg('09', 'sl', '58000'),
    ]);
    expect(out).toHaveLength(2);
    expect(out.map((g) => g.legs.length)).toEqual([1, 1]);
  });

  test('different groups are not merged; groups keep first-appearance order', () => {
    const G2 = '22222222-3f6c-4c7e-9d6a-1f4d2b7c8e90';
    const out = groupPlatformCondByOrder([
      leg('10', 'sl', '58000', { groupId: G2 }),
      leg('11', 'tp', '65000', { groupId: G1 }),
      leg('12', 'tp', '66000', { groupId: G2 }),
    ]);
    expect(out.map((g) => g.key)).toEqual([G2, G1]);
    expect(out[0]?.legs.map((l) => l.kind)).toEqual(['tp', 'sl']);
  });

  test('input is not mutated (the panel still renders other columns from the same array)', () => {
    const legs = [
      leg('13', 'sl', '58000', { groupId: G1 }),
      leg('14', 'tp', '65000', { groupId: G1 }),
    ];
    groupPlatformCondByOrder(legs);
    expect(legs.map((l) => l.kind)).toEqual(['sl', 'tp']);
  });
});

describe('planLegOf (whether a reduce-only plan order is take-profit or stop-loss)', () => {
  test('close long (sell): rising to trigger = take-profit, falling = stop-loss; close short flips entirely', () => {
    const ro = { reduceOnly: true } as const;
    expect(
      planLegOf({ ...ro, side: 'sell', triggerDirection: 'risesTo' }),
    ).toBe('takeProfit');
    expect(
      planLegOf({ ...ro, side: 'sell', triggerDirection: 'fallsTo' }),
    ).toBe('stopLoss');
    expect(planLegOf({ ...ro, side: 'buy', triggerDirection: 'fallsTo' })).toBe(
      'takeProfit',
    );
    expect(planLegOf({ ...ro, side: 'buy', triggerDirection: 'risesTo' })).toBe(
      'stopLoss',
    );
  });

  test('direction / side missing, or not reduce-only → no leg name invented (printing it reversed is worse than not printing)', () => {
    expect(
      planLegOf({
        reduceOnly: true,
        side: 'sell',
        triggerDirection: undefined,
      }),
    ).toBeUndefined();
    expect(
      planLegOf({
        reduceOnly: true,
        side: undefined,
        triggerDirection: 'risesTo',
      }),
    ).toBeUndefined();
    // An order that opens at a price has no "TP/SL" to speak of
    expect(
      planLegOf({
        reduceOnly: false,
        side: 'sell',
        triggerDirection: 'risesTo',
      }),
    ).toBeUndefined();
    expect(
      planLegOf({
        reduceOnly: undefined,
        side: 'sell',
        triggerDirection: 'risesTo',
      }),
    ).toBeUndefined();
  });
});

describe('groupPlanTpslByOco (one row = all reduce-only plan orders placed by one attach)', () => {
  const leg = (
    planOrderId: string,
    over: Partial<PerpPlanOrder> = {},
  ): { exchange: 'bitget'; item: PerpPlanOrder } => ({
    exchange: 'bitget',
    item: {
      ...PLAN,
      planOrderId,
      exchange: 'bitget',
      symbol: 'BTC-USDT-PERP',
      side: 'sell',
      reduceOnly: true,
      ...over,
    },
  });

  test('two orders with the same ocoGroupId form one group: take-profit first, stop-loss after (regardless of input order)', () => {
    const out = groupPlanTpslByOco([
      leg('sl', { ocoGroupId: 'g1', triggerDirection: 'fallsTo' }),
      leg('tp', { ocoGroupId: 'g1', triggerDirection: 'risesTo' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.exchange).toBe('bitget');
    expect(out[0]?.legs.map((l) => l.planOrderId)).toEqual(['tp', 'sl']);
  });

  test('rows without ocoGroupId each form their own group (orders from other clients / old rows / the one left after ungrouping)', () => {
    const out = groupPlanTpslByOco([
      leg('a', { triggerDirection: 'fallsTo' }),
      leg('b', { triggerDirection: 'fallsTo' }),
      leg('c', { ocoGroupId: 'g1' }),
    ]);
    expect(out.map((g) => g.legs.map((l) => l.planOrderId))).toEqual([
      ['a'],
      ['b'],
      ['c'],
    ]);
  });

  test('the group key includes the exchange: the same group id on two exchanges never merges into one row', () => {
    const out = groupPlanTpslByOco([
      leg('x', { ocoGroupId: 'g1' }),
      { ...leg('y', { ocoGroupId: 'g1' }), exchange: 'okx' as never },
    ]);
    expect(out).toHaveLength(2);
  });

  test('rows whose leg cannot be determined go last, groups keep first-appearance order, input is not mutated', () => {
    const rows = [
      leg('unknown', { ocoGroupId: 'g2' }),
      leg('tp2', { ocoGroupId: 'g2', triggerDirection: 'risesTo' }),
      leg('sl1', { ocoGroupId: 'g1', triggerDirection: 'fallsTo' }),
    ];
    const out = groupPlanTpslByOco(rows);
    expect(out.map((g) => g.legs.map((l) => l.planOrderId))).toEqual([
      ['tp2', 'unknown'],
      ['sl1'],
    ]);
    expect(rows.map((r) => r.item.planOrderId)).toEqual([
      'unknown',
      'tp2',
      'sl1',
    ]);
  });

  test('extra fields on rows are kept (simulated comes along, the panel uses it to label demo)', () => {
    const out = groupPlanTpslByOco([
      {
        exchange: 'bitget',
        item: { ...leg('s').item, simulated: true } as PerpPlanOrder & {
          simulated: boolean;
        },
      },
    ]);
    expect(out[0]?.legs[0]?.simulated).toBe(true);
  });
});
