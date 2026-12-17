import { describe, expect, test } from 'bun:test';
import type { PerpOrderResult, PerpReverseResult } from '@hoko/schemas';
import { ackShowsFill, reverseShowsFill } from './fill-sound';
import {
  EMPTY_TRADE_PREFS,
  fillSoundOf,
  resolveTradePrefs,
} from './trade-prefs';

/**
 * The perp fill sound: rings on a proven fill only, behind the account
 * toggle. Playing it (and the toggle gating the play) is in sounds.test.ts
 */

const ack = (over: Partial<PerpOrderResult> = {}): PerpOrderResult => ({
  orderId: '00000000-0000-4000-8000-000000000001',
  clientOrderId: 'c1',
  exchangeOrderId: 'x1',
  exchange: 'okx',
  symbol: 'BTC-USDT-PERP',
  side: 'buy',
  type: 'market',
  quantity: '0.01',
  status: 'open',
  reduceOnly: false,
  marginMode: 'cross',
  simulated: true,
  ...over,
});

describe('when the ack counts as a fill', () => {
  test('accepted ≠ filled: a resting ack without filledQuantity is silent', () => {
    expect(ackShowsFill(ack({ type: 'limit', status: 'open' }))).toBe(false);
    expect(ackShowsFill(ack({ status: 'open', filledQuantity: '0' }))).toBe(
      false,
    );
  });

  test('filled status or any filled quantity rings (partial fills included)', () => {
    expect(ackShowsFill(ack({ status: 'filled' }))).toBe(true);
    expect(
      ackShowsFill(ack({ status: 'canceled', filledQuantity: '0.004' })),
    ).toBe(true);
  });

  test('reverse: either leg filling changed the position', () => {
    const r = (close: PerpOrderResult, open?: PerpOrderResult) =>
      ({ close, ...(open ? { open } : {}) }) as PerpReverseResult;
    expect(reverseShowsFill(r(ack({ filledQuantity: '0' })))).toBe(false);
    expect(reverseShowsFill(r(ack({ filledQuantity: '0.01' })))).toBe(true);
    expect(
      reverseShowsFill(
        r(ack({ filledQuantity: '0' }), ack({ status: 'filled' })),
      ),
    ).toBe(true);
  });
});

describe('the toggle', () => {
  test('on when never set; an unreadable value falls back to the default', () => {
    expect(fillSoundOf(EMPTY_TRADE_PREFS)).toBe(true);
    expect(fillSoundOf({ fillSound: false })).toBe(false);
    expect(resolveTradePrefs({ fillSound: 'no' })).toEqual(EMPTY_TRADE_PREFS);
    expect(resolveTradePrefs({ fillSound: false, slippagePct: 0.5 })).toEqual({
      fillSound: false,
      slippagePct: 0.5,
    });
  });
});
