/**
 * The matcher's pre-filters (#1900): what takes the wallet lock and what
 * does not. The venue functions re-check inside the lock; these cases pin
 * the filters' own rules — strict crossing, trigger direction per kind,
 * adverse-first ordering, and "no mark, no liquidation verdict".
 */
import { describe, expect, test } from 'bun:test';
import type { StoredPaperOrder, StoredPaperPosition } from '@hoko/paper-venue';
import {
  mayLiquidate,
  planInstrument,
  triggerDirectionOf,
  type WalletView,
} from './decide';
import { liquidationLevelId, replayPlan } from './replay-plan';

const SYM = 'BTC-USDT-PERP';

function order(over: Partial<StoredPaperOrder>): StoredPaperOrder {
  return {
    id: crypto.randomUUID(),
    walletId: 'w',
    epoch: 1,
    source: 'okx',
    symbol: SYM,
    marketType: 'perp',
    clientOrderId: 'c',
    kind: 'regular',
    side: 'buy',
    orderType: 'limit',
    timeInForce: 'gtc',
    price: 100,
    quantity: 1,
    triggerPrice: null,
    triggerSource: null,
    triggerDirection: null,
    tpslRole: null,
    parentOrderId: null,
    reduceOnly: false,
    leverage: 10,
    marginMode: 'cross',
    status: 'open',
    statusReason: null,
    filledQuantity: 0,
    avgFillPrice: null,
    fee: 0,
    triggeredAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

function position(
  over: Partial<StoredPaperPosition['position']> & {
    source?: 'okx' | 'bitget';
  },
): StoredPaperPosition {
  const { source = 'okx', ...pos } = over;
  return {
    id: crypto.randomUUID(),
    walletId: 'w',
    epoch: 1,
    source,
    symbol: SYM,
    marketType: 'perp',
    position: {
      side: 'long',
      qty: 1,
      entryPrice: 100,
      marginMode: 'cross',
      leverage: 10,
      isolatedMargin: 0,
      ...pos,
    },
    realizedPnl: 0,
    openedAt: new Date(0),
  };
}

const view = (over: Partial<WalletView>): WalletView => ({
  userId: 'u',
  balance: 10_000,
  orders: [],
  positions: [],
  ...over,
});

const ticker = (p: {
  bid: string;
  ask: string;
  last?: string;
  mark?: string;
}) => ({
  bid: p.bid,
  ask: p.ask,
  last: p.last ?? p.bid,
  lastTradePrice: p.last ?? p.bid,
  markPrice: p.mark ?? p.bid,
});

describe('triggerDirectionOf', () => {
  test('plan orders keep the direction fixed at placement', () => {
    expect(
      triggerDirectionOf({
        triggerDirection: 'fall',
        tpslRole: null,
        side: 'buy',
      }),
    ).toBe('fall');
  });
  test('TP/SL legs follow the position they close (the leg side closes it)', () => {
    expect(
      triggerDirectionOf({
        triggerDirection: null,
        tpslRole: 'sl',
        side: 'sell',
      }),
    ).toBe('fall');
    expect(
      triggerDirectionOf({
        triggerDirection: null,
        tpslRole: 'tp',
        side: 'sell',
      }),
    ).toBe('rise');
    expect(
      triggerDirectionOf({
        triggerDirection: null,
        tpslRole: 'sl',
        side: 'buy',
      }),
    ).toBe('rise');
  });
  test('neither: not judged', () => {
    expect(
      triggerDirectionOf({
        triggerDirection: null,
        tpslRole: null,
        side: 'buy',
      }),
    ).toBeNull();
  });
});

describe('planInstrument', () => {
  test('a resting buy limit is crossed only by an ask strictly below it', () => {
    const o = order({ side: 'buy', price: 100 });
    const v = view({ orders: [o] });
    expect(
      planInstrument(v, 'okx', SYM, ticker({ bid: '99.9', ask: '100' })).fills,
    ).toEqual([]);
    expect(
      planInstrument(v, 'okx', SYM, ticker({ bid: '99.8', ask: '99.9' })).fills,
    ).toEqual([o.id]);
  });

  test('another instrument, or no ticker: nothing', () => {
    const o = order({ side: 'buy', price: 100 });
    const v = view({ orders: [o] });
    expect(
      planInstrument(v, 'bitget', SYM, ticker({ bid: '1', ask: '1' })).fills,
    ).toEqual([]);
    expect(planInstrument(v, 'okx', SYM, undefined).fills).toEqual([]);
  });

  test('a mark-price trigger reads the mark, not the last trade', () => {
    const o = order({
      kind: 'plan',
      status: 'pending',
      orderType: 'market',
      price: null,
      triggerPrice: 95,
      triggerSource: 'mark',
      triggerDirection: 'fall',
    });
    const v = view({ orders: [o] });
    expect(
      planInstrument(
        v,
        'okx',
        SYM,
        ticker({ bid: '94', ask: '94.1', last: '94', mark: '96' }),
      ).triggers,
    ).toEqual([]);
    expect(
      planInstrument(
        v,
        'okx',
        SYM,
        ticker({ bid: '96', ask: '96.1', last: '96', mark: '95' }),
      ).triggers,
    ).toEqual([o.id]);
  });

  test('both legs met in one tick: the stop goes first', () => {
    const parent = order({ status: 'filled', filledQuantity: 1 });
    const leg = (role: 'tp' | 'sl', px: number) =>
      order({
        kind: 'attached_tpsl',
        status: 'pending',
        side: 'sell',
        orderType: 'market',
        price: null,
        reduceOnly: true,
        triggerPrice: px,
        triggerSource: 'last',
        tpslRole: role,
        parentOrderId: parent.id,
      });
    // A long's TP amended below its SL: one price meets both. Listed TP
    // first, the stop still goes first (adverse-first, like the replay)
    const tp = leg('tp', 90);
    const sl = leg('sl', 95);
    const v = view({ orders: [tp, sl] });
    const at = (last: string) =>
      planInstrument(v, 'okx', SYM, ticker({ bid: last, ask: last, last }))
        .triggers;
    expect(at('92')).toEqual([sl.id, tp.id]);
    expect(at('96')).toEqual([tp.id]);
    expect(at('89')).toEqual([sl.id]);
  });
  test('legs of an entry order that has not filled are not judged', () => {
    const parent = order({ status: 'open', filledQuantity: 0, price: 100 });
    const sl = order({
      kind: 'attached_tpsl',
      status: 'pending',
      side: 'sell',
      orderType: 'market',
      price: null,
      reduceOnly: true,
      triggerPrice: 95,
      triggerSource: 'last',
      tpslRole: 'sl',
      parentOrderId: parent.id,
    });
    const v = view({ orders: [parent, sl] });
    expect(
      planInstrument(
        v,
        'okx',
        SYM,
        ticker({ bid: '101', ask: '101.1', last: '90' }),
      ).triggers,
    ).toEqual([]);
  });
});

describe('mayLiquidate', () => {
  test('isolated past its maintenance margin', () => {
    const p = position({ marginMode: 'isolated', isolatedMargin: 10 });
    const v = view({ positions: [p] });
    expect(mayLiquidate(v, new Map([[`okx:${SYM}`, 95]]))).toBe(false);
    expect(mayLiquidate(v, new Map([[`okx:${SYM}`, 90]]))).toBe(true);
  });

  test('cross is judged across sources, and not at all with a mark missing', () => {
    const a = position({ qty: 400, source: 'okx' });
    const b = position({ qty: 400, source: 'bitget' });
    const v = view({ positions: [a, b] });
    expect(mayLiquidate(v, new Map([[`okx:${SYM}`, 80]]))).toBe(false);
    expect(
      mayLiquidate(
        v,
        new Map([
          [`okx:${SYM}`, 80],
          [`bitget:${SYM}`, 100],
        ]),
      ),
    ).toBe(false);
    expect(
      mayLiquidate(
        v,
        new Map([
          [`okx:${SYM}`, 80],
          [`bitget:${SYM}`, 85],
        ]),
      ),
    ).toBe(true);
  });
});

describe('replayPlan', () => {
  test('limits and last triggers on trade candles; mark triggers and liquidation on mark candles', () => {
    const lim = order({ side: 'buy', price: 90 });
    const stop = order({
      kind: 'plan',
      status: 'pending',
      orderType: 'market',
      price: null,
      triggerPrice: 95,
      triggerSource: 'mark',
      triggerDirection: 'fall',
    });
    const p = position({ marginMode: 'isolated', isolatedMargin: 10 });
    const plan = replayPlan(
      view({ orders: [lim, stop], positions: [p] }),
      'okx',
      SYM,
      new Map(),
    );
    expect(plan.trade).toEqual([
      { id: lim.id, price: 90, direction: 'fall', kind: 'limit' },
    ]);
    expect(plan.mark.map((l) => l.id)).toEqual([
      stop.id,
      liquidationLevelId(p.id),
    ]);
    expect(plan.adverse).toBe('down');
    const liq = plan.mark[1];
    expect(liq?.direction).toBe('fall');
    expect(liq?.price).toBeGreaterThan(90);
    expect(liq?.price).toBeLessThan(91);
    expect(plan.actions.get(liquidationLevelId(p.id))).toBe('liquidate');
  });
});
