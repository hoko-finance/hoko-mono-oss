import { describe, expect, test } from 'bun:test';
import type {
  ActivityOrder,
  PerpPanelPosition,
  PerpPlanOrder,
} from '@hoko/schemas';
import { t } from '@/i18n';
import {
  distanceFrom,
  firstToExpire,
  fmtHeld,
  orderGroupInfo,
  orderIntent,
  planOrderInfo,
  positionInfo,
} from './chart-line-info';
import type { PriceLevel } from './chart-overlays';

const pos = (extra: Partial<PerpPanelPosition> = {}) =>
  ({
    ref: { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
    side: 'long',
    quantity: '2',
    entryPrice: '100',
    markPrice: '110',
    marginUsed: '20',
    marginMode: 'cross',
    leverage: 10,
    ...extra,
  }) as unknown as PerpPanelPosition;

const order = (extra: Partial<ActivityOrder> = {}) =>
  ({
    orderId: 'o1',
    side: 'buy',
    price: '90',
    quantity: '1',
    filledQuantity: '0',
    reduceOnly: false,
    createdTs: 1_000,
    ...extra,
  }) as unknown as ActivityOrder;

describe('positionInfo', () => {
  const lv = (kind: PriceLevel['kind'], who = 'long:cross') =>
    ({ kind, who }) as Pick<PriceLevel, 'kind' | 'who'>;

  test('liquidation distance from the mark, notional falls back to qty × mark, protection counted per position', () => {
    const info = positionInfo(
      pos({ liquidationPrice: '88', openedTs: 0 }),
      [lv('tp'), lv('tp'), lv('sl'), lv('sl', 'short:cross')],
      true,
      3 * 3_600_000,
    );
    expect(info.liq?.price).toBe(88);
    expect(info.liq?.distance).toBeCloseTo(0.2);
    expect(info.liq?.cross).toBe(true);
    expect(info.notional).toBe(220);
    expect(info.markVsEntry).toBeCloseTo(0.1);
    expect(info.protection).toEqual({
      tp: 2,
      sl: 1,
      backstop: false,
      breakevenOn: true,
    });
    expect(info.heldMs).toBe(3 * 3_600_000);
  });

  test('missing fields stay missing (never a made-up 0)', () => {
    const info = positionInfo(
      pos({
        liquidationPrice: '',
        breakEvenPrice: '0',
        marginUsed: undefined,
        markPrice: '',
        leverage: undefined,
      }),
      [],
      false,
      0,
    );
    expect(info.liq).toBeUndefined();
    expect(info.breakEven).toBeUndefined();
    expect(info.marginUsed).toBeUndefined();
    expect(info.notional).toBeUndefined();
    expect(info.leverage).toBeUndefined();
    expect(info.heldMs).toBeUndefined();
    expect(info.protection.sl).toBe(0);
  });

  test('exchange notional wins over qty × mark', () => {
    expect(
      positionInfo(pos({ notionalUsd: '219.5' }), [], false, 0).notional,
    ).toBe(219.5);
  });
});

describe('fmtHeld', () => {
  test('two units at most, truncated', () => {
    expect(fmtHeld(30_000)).toBe(t('perp-chart-info-held-lt-1m'));
    expect(fmtHeld(59 * 60_000)).toBe(t('perp-chart-info-held-m', { m: 59 }));
    expect(fmtHeld(2 * 3_600_000 + 5 * 60_000 + 59_000)).toBe(
      t('perp-chart-info-held-hm', { h: 2, m: 5 }),
    );
    expect(fmtHeld(3 * 86_400_000 + 4 * 3_600_000 + 59 * 60_000)).toBe(
      t('perp-chart-info-held-dh', { d: 3, h: 4 }),
    );
  });
});

describe('orderGroupInfo', () => {
  test('opening buy: frozen margin ≈ unfilled notional ÷ leverage; new average with the long it adds to', () => {
    const info = orderGroupInfo(
      [order({ leverage: 5, filledQuantity: '0.5' } as Partial<ActivityOrder>)],
      [pos()],
      100,
      'okx',
    );
    expect(info?.notional).toBe(90);
    expect(info?.filled).toBe(0.5);
    expect(info?.distance).toBeCloseTo(-0.1);
    // 0.5 unfilled × 90 / 5
    expect(info?.margin).toBeCloseTo(9);
    expect(info?.leverages).toEqual([5]);
    // (2 × 100 + 0.5 × 90) / 2.5
    expect(info?.effect).toEqual({ kind: 'open', avg: 98, quantity: 2.5 });
  });

  test('no leverage on the order: falls back to the position like the orders table; none anywhere → no margin row', () => {
    expect(orderGroupInfo([order()], [pos()], 100, 'okx')?.margin).toBeCloseTo(
      9,
    );
    expect(
      orderGroupInfo([order()], [pos({ leverage: undefined })], 100, 'okx')
        ?.margin,
    ).toBeUndefined();
  });

  test('reduce-only sell closing the long: est. PnL on the same basis as TP/SL lines, no margin', () => {
    const info = orderGroupInfo(
      [order({ side: 'sell', price: '120', reduceOnly: true })],
      [pos()],
      110,
      'okx',
    );
    expect(info?.margin).toBeUndefined();
    expect(info?.effect?.kind).toBe('close');
    if (info?.effect?.kind === 'close') {
      // (120 − 100) × 1, margin share 20 × 1/2
      expect(info.effect.est.gross).toBeCloseTo(20);
      expect(info.effect.est.ratio).toBeCloseTo(2);
    }
  });

  test('opening against an opposite position (net mode would reduce it) or mixed reduce-only: no effect row', () => {
    expect(
      orderGroupInfo(
        [order({ side: 'sell', price: '120' })],
        [pos()],
        110,
        'okx',
      )?.effect,
    ).toBeUndefined();
    expect(
      orderGroupInfo(
        [order(), order({ orderId: 'o2', reduceOnly: true })],
        [pos({ side: 'short' })],
        100,
        'okx',
      )?.effect,
    ).toBeUndefined();
  });

  test('no position at all: a fresh one at the order price; groups add up', () => {
    const info = orderGroupInfo(
      [
        order({ leverage: 10 } as Partial<ActivityOrder>),
        order({
          orderId: 'o2',
          quantity: '3',
          leverage: 20,
        } as Partial<ActivityOrder>),
      ],
      [],
      undefined,
      'okx',
    );
    expect(info?.count).toBe(2);
    expect(info?.quantity).toBe(4);
    expect(info?.distance).toBeUndefined();
    expect(info?.margin).toBeCloseTo(9 + 13.5);
    expect(info?.leverages).toEqual([10, 20]);
    expect(info?.effect).toEqual({ kind: 'open', avg: 90, quantity: 4 });
  });

  test('cross and isolated longs both held, order says neither: no guess', () => {
    expect(
      orderGroupInfo(
        [order()],
        [pos(), pos({ marginMode: 'isolated' })],
        100,
        'okx',
      )?.effect,
    ).toBeUndefined();
  });
});

describe('small helpers', () => {
  test('orderIntent', () => {
    expect(orderIntent({ side: 'buy', reduceOnly: false })).toEqual({
      open: true,
      posSide: 'long',
    });
    expect(orderIntent({ side: 'buy', reduceOnly: true })).toEqual({
      open: false,
      posSide: 'short',
    });
    expect(orderIntent({ side: 'sell', reduceOnly: true })).toEqual({
      open: false,
      posSide: 'long',
    });
  });
  test('distanceFrom', () => {
    expect(distanceFrom(105, 100)).toBeCloseTo(0.05);
    expect(distanceFrom(105, undefined)).toBeUndefined();
    expect(distanceFrom(105, 0)).toBeUndefined();
  });
  test('firstToExpire', () => {
    const a = order({ orderId: 'a', createdTs: 0, ttlMinutes: 30 });
    const b = order({ orderId: 'b', createdTs: 10 * 60_000, ttlMinutes: 10 });
    expect(firstToExpire([a, b])?.orderId).toBe('b');
    expect(firstToExpire([order()])).toBeUndefined();
  });
});

describe('planOrderInfo (2026-11-13)', () => {
  const plan = (extra: Partial<PerpPlanOrder> = {}) =>
    ({
      planOrderId: 'p1',
      exchange: 'okx',
      symbol: 'BTC-USDT-PERP',
      side: 'buy',
      quantity: '1',
      triggerPrice: '90',
      triggerSource: 'mark',
      execution: 'market',
      reduceOnly: false,
      ...extra,
    }) as PerpPlanOrder;

  test('opening plan: trigger distance, notional at the trigger, margin by the declared leverage, the new average', () => {
    const info = planOrderInfo(
      plan({ leverage: 10, marginMode: 'cross' }),
      [pos()],
      100,
      'okx',
    );
    expect(info).toMatchObject({
      intent: { open: true, posSide: 'long' },
      trigger: 90,
      fillPrice: 90,
      notional: 90,
      margin: 9,
      leverage: 10,
      marginMode: 'cross',
      carrier: 'native',
      legs: [],
    });
    expect(info?.distance).toBeCloseTo(-0.1);
    // 2 @ 100 + 1 @ 90
    expect(info?.effect).toMatchObject({ kind: 'open', quantity: 3 });
    if (info?.effect?.kind === 'open')
      expect(info.effect.avg).toBeCloseTo(290 / 3);
  });

  test('limit execution fills at the limit price; no declared leverage = no margin (none patched in)', () => {
    const info = planOrderInfo(
      plan({ execution: 'limit', price: '91' }),
      [],
      undefined,
      'okx',
    );
    expect(info?.limit).toBe(91);
    expect(info?.fillPrice).toBe(91);
    expect(info?.notional).toBe(91);
    expect(info?.margin).toBeUndefined();
    expect(info?.distance).toBeUndefined();
    expect(info?.effect).toEqual({ kind: 'open', avg: 91, quantity: 1 });
  });

  test('reduce-only: est. PnL on the position it closes, no margin', () => {
    const info = planOrderInfo(
      plan({
        side: 'sell',
        reduceOnly: true,
        triggerPrice: '120',
        leverage: 10,
      }),
      [pos()],
      110,
      'okx',
    );
    expect(info?.intent).toEqual({ open: false, posSide: 'long' });
    expect(info?.margin).toBeUndefined();
    expect(info?.effect?.kind).toBe('close');
    if (info?.effect?.kind === 'close')
      expect(info.effect.est.gross).toBeCloseTo(20);
  });

  test('side not read back: no intent and no after-fill guess; attached legs and missing ones carried', () => {
    const info = planOrderInfo(
      plan({
        side: undefined,
        tpTriggerPrice: '95',
        tpslMissing: ['stopLoss'],
      }),
      [pos()],
      100,
      'okx',
    );
    expect(info?.intent).toBeUndefined();
    expect(info?.effect).toBeUndefined();
    expect(info?.legs).toEqual([{ side: 'tp', price: 95, carrier: 'native' }]);
    expect(info?.missing).toEqual(['stopLoss']);
  });
});
