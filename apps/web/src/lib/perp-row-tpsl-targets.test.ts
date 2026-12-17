import { describe, expect, test } from 'bun:test';
import type {
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPlanOrder,
  PositionTpslLeg,
} from '@hoko/schemas';
import {
  exchangeRowAmend,
  planRowAmend,
  platformRowAmend,
} from './perp-row-tpsl-targets';

/**
 * TP/SL-tab row → its position (2026-11-13): matched by leg id, TP / SL
 * taken from the position row, and any leg not on that position = no match
 * (the caller keeps the plain per-row dialog).
 */

const pos = (over: Partial<PerpPanelPosition> = {}) =>
  ({
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    side: 'long',
    quantity: '0.01',
    planTpsl: [
      { leg: 'takeProfit', planOrderId: 'p-tp', triggerPrice: '70000' },
      // Labelled SL by the server although above entry: the label is taken
      // as is, not recomputed
      { leg: 'stopLoss', planOrderId: 'p-sl', triggerPrice: '66000' },
    ],
    platformTpsl: [{ leg: 'stopLoss', conditionalId: 'c-sl' }],
    ...over,
  }) as unknown as PerpPanelPosition;
const plan = (id: string) =>
  ({ planOrderId: id, exchange: 'okx' }) as unknown as PerpPlanOrder;
const cond = (id: string) =>
  ({ id, exchange: 'okx', kind: 'tp' }) as unknown as ConditionalOrderView;

describe('planRowAmend', () => {
  test('finds the position listing the orders; TP / SL from the position row', () => {
    const other = pos({ planTpsl: [] });
    const mine = pos();
    const r = planRowAmend([other, mine], [plan('p-tp'), plan('p-sl')]);
    expect(r?.position).toBe(mine);
    expect(
      r?.targets.map((t) => (t.carrier === 'plan' ? t.leg : t.carrier)),
    ).toEqual(['takeProfit', 'stopLoss']);
  });

  test('a leg not on that position, or no position at all → no match', () => {
    expect(planRowAmend([pos()], [plan('p-tp'), plan('gone')])).toBe(undefined);
    expect(planRowAmend([], [plan('p-tp')])).toBe(undefined);
    expect(planRowAmend([pos()], [])).toBe(undefined);
  });

  test('the same id on another exchange is not a match', () => {
    const bitget = pos({
      ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    } as Partial<PerpPanelPosition>);
    expect(planRowAmend([bitget], [plan('p-tp')])).toBe(undefined);
  });
});

describe('platformRowAmend', () => {
  test('matches by conditionalId; the side comes from the position, not `kind`', () => {
    const r = platformRowAmend([pos()], [cond('c-sl')]);
    expect(r?.targets).toEqual([
      { carrier: 'platform', item: cond('c-sl'), leg: 'stopLoss' },
    ]);
  });

  test('a leg still waiting to take over (not in platformTpsl) → no match', () => {
    expect(platformRowAmend([pos()], [cond('c-sl'), cond('c-new')])).toBe(
      undefined,
    );
  });
});

test('exchangeRowAmend: every leg of the order, in order', () => {
  const legs = [
    { leg: 'takeProfit', orderId: 'o' },
    { leg: 'stopLoss', orderId: 'o' },
  ] as unknown as PositionTpslLeg[];
  expect(exchangeRowAmend(pos(), legs).targets).toEqual(
    legs.map((leg) => ({ carrier: 'exchange' as const, leg })),
  );
});
