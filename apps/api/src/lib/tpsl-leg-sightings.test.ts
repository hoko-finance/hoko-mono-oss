import { describe, expect, test } from 'bun:test';
import type { Order } from '@hoko/schemas';
import { triggeredTpslByPosition } from './perp-activity';
import {
  type LegSighting,
  legsFromSightings,
  withAlgoTriggerLegs,
} from './tpsl-leg-sightings';

/**
 * OKX child orders don't say TP or SL (2026-12-19): a short's limit stop
 * triggered, OKX rested a reduce-only buy at the stop's order price, the
 * price had run past it, and the position showed no stop while the order
 * read as a plain "买 只减". The leg is named from the algo id against the
 * legs seen resting on that position.
 */

const SYM = 'SOXL-USDT-PERP';
const T = new Date('2026-12-19T03:00:00Z');

const child = (over: Partial<Order> = {}): Order => ({
  ref: { exchange: 'okx', marketType: 'perp', symbol: SYM },
  orderId: 'ord-1',
  clientOrderId: '',
  side: 'buy',
  type: 'limit',
  price: '45.12',
  quantity: '22.49',
  filledQuantity: '0',
  status: 'open',
  reduceOnly: true,
  createdTs: T.getTime(),
  updatedTs: T.getTime(),
  algoOrderId: 'algo-1',
  ...over,
});

const seen = (over: Partial<LegSighting> = {}): LegSighting => ({
  symbol: SYM,
  positionSide: 'short',
  leg: 'stopLoss',
  exchangeOrderId: 'algo-1',
  orderPrice: '45.12',
  lastSeenAt: T,
  ...over,
});

describe('legsFromSightings', () => {
  test('a stop-only algo: its child is the stop, whatever the price', () => {
    const legs = legsFromSightings(
      [child({ price: '45.3' })],
      [seen({ orderPrice: null })],
    );
    expect(legs.get('ord-1')).toBe('sl');
  });

  test('an OKX TP/SL pair under one algo id: the leg whose order price the child rests at', () => {
    const pair = [
      seen({ leg: 'takeProfit', orderPrice: '44.1' }),
      seen({ leg: 'stopLoss', orderPrice: '45.12' }),
    ];
    expect(legsFromSightings([child()], pair).get('ord-1')).toBe('sl');
    expect(
      legsFromSightings([child({ price: '44.1' })], pair).get('ord-1'),
    ).toBe('tp');
  });

  test('a pair it can’t tell apart (no or both prices match) gets no leg rather than a guess', () => {
    const marketPair = [
      seen({ leg: 'takeProfit', orderPrice: null }),
      seen({ leg: 'stopLoss', orderPrice: null }),
    ];
    expect(legsFromSightings([child()], marketPair).size).toBe(0);
    const samePrice = [
      seen({ leg: 'takeProfit', orderPrice: '45.12' }),
      seen({ leg: 'stopLoss', orderPrice: '45.12' }),
    ];
    expect(legsFromSightings([child()], samePrice).size).toBe(0);
  });

  test('the latest sighting of a leg wins (its order price was moved later)', () => {
    const legs = legsFromSightings(
      [child({ price: '45.2' })],
      [
        seen({ leg: 'takeProfit', orderPrice: '44.1' }),
        seen({ orderPrice: '45.5', lastSeenAt: new Date(T.getTime() - 60e3) }),
        seen({ orderPrice: '45.2' }),
      ],
    );
    expect(legs.get('ord-1')).toBe('sl');
  });

  test('only that position’s legs count: another symbol, the other side, another algo don’t match', () => {
    expect(
      legsFromSightings([child()], [seen({ symbol: 'BTC-USDT-PERP' })]).size,
    ).toBe(0);
    // A buy closes a short; a long's leg under the same id isn't it
    expect(
      legsFromSightings([child()], [seen({ positionSide: 'long' })]).size,
    ).toBe(0);
    expect(
      legsFromSightings([child()], [seen({ exchangeOrderId: 'algo-2' })]).size,
    ).toBe(0);
  });

  test('not a resting protection child: no algo id, finished, or already named', () => {
    const sightings = [seen()];
    for (const o of [
      child({ algoOrderId: undefined }),
      child({ status: 'filled' }),
      child({ triggerLeg: 'tp' }),
    ]) {
      expect(legsFromSightings([o], sightings).size).toBe(0);
    }
  });
});

test('hedge mode: a child reading back reduceOnly false is still named — OKX ignores that flag there; the sighting on the position it closes is the proof', () => {
  const hedge = child({ reduceOnly: false });
  expect(legsFromSightings([hedge], [seen()]).get('ord-1')).toBe('sl');
  // Its side still has to close the sighted position: a sell doesn't close
  // a short
  expect(
    legsFromSightings([child({ reduceOnly: false, side: 'sell' })], [seen()])
      .size,
  ).toBe(0);
});

describe('withAlgoTriggerLegs → triggeredTpslByPosition', () => {
  test('a named OKX child lands on its position as "SL triggered, awaiting fill", like Bitget’s', () => {
    const open = [child()];
    const annotated = withAlgoTriggerLegs(
      open,
      legsFromSightings(open, [seen()]),
    );
    const byPos = triggeredTpslByPosition(annotated, new Set());
    expect(byPos.get(`${SYM}|short`)).toEqual([
      {
        leg: 'stopLoss',
        orderId: 'ord-1',
        price: '45.12',
        quantity: '22.49',
        filledQuantity: '0',
        createdTs: T.getTime(),
      },
    ]);
    // The raw reading is untouched (reconciliation and claiming use it)
    expect(open[0]?.triggerLeg).toBeUndefined();
  });

  test('a hedge-mode child (reduceOnly false) lands on its position too, written as reduce-only on the annotated copy only', () => {
    const open = [child({ reduceOnly: false })];
    const annotated = withAlgoTriggerLegs(
      open,
      legsFromSightings(open, [seen()]),
    );
    expect(annotated[0]?.reduceOnly).toBe(true);
    expect(
      triggeredTpslByPosition(annotated, new Set()).get(`${SYM}|short`),
    ).toHaveLength(1);
    expect(open[0]?.reduceOnly).toBe(false);
  });

  test('an unnamed OKX child stays out', () => {
    const open = [child()];
    expect(
      triggeredTpslByPosition(withAlgoTriggerLegs(open, new Map()), new Set())
        .size,
    ).toBe(0);
  });
});
