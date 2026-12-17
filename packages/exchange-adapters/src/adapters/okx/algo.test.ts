import { describe, expect, test } from 'bun:test';
import { InvalidOrderError } from '../../core/errors';
import type { PlaceConditionalOrderRequest } from '../../core/requests';
import { buildOkxAlgoOrderBody, mapOkxAlgoOrder } from './rest-private';

const REF = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: 'BTC-USDT-PERP',
};
/** BTC-USDT-SWAP: 1 contract = 0.01 BTC */
const META = { multiplier: '0.01', lotSz: '1', minSz: '1', tickSz: '0.1' };

const baseReq: PlaceConditionalOrderRequest = {
  ref: REF,
  side: 'buy',
  quantity: '0.05',
  trigger: { source: 'mark', price: '120000.04', direction: 'risesTo' },
  execution: { type: 'market' },
  marginMode: 'cross',
  clientOrderId: 'abc123',
};

describe('buildOkxAlgoOrderBody', () => {
  test('basic trigger body: contract conversion, trigger price aligned to step, market orderPx=-1', () => {
    const body = buildOkxAlgoOrderBody(baseReq, 'BTC-USDT-SWAP', META, 'BRK');
    expect(body.ordType).toBe('trigger');
    expect(body.sz).toBe('5'); // 0.05 ÷ 0.01
    // 0.1 tick; risesTo always rounds up (nearest rounding can push the trigger
    // back below the current price and flip its direction)
    expect(body.triggerPx).toBe('120000.1');
    expect(body.triggerPxType).toBe('mark');
    expect(body.orderPx).toBe('-1');
    expect(body.algoClOrdId).toBe('BRKabc123');
    expect(body.tag).toBe('BRK');
    expect(body.tdMode).toBe('cross');
  });

  test('fallsTo trigger price rounds down (opposite direction, opposite rounding)', () => {
    const body = buildOkxAlgoOrderBody(
      {
        ...baseReq,
        side: 'sell',
        trigger: { source: 'mark', price: '120000.04', direction: 'fallsTo' },
      },
      'BTC-USDT-SWAP',
      META,
    );
    expect(body.triggerPx).toBe('120000');
  });

  test('a trigger price already on the grid is not pushed one more tick (float noise guard)', () => {
    const body = buildOkxAlgoOrderBody(
      {
        ...baseReq,
        trigger: { source: 'mark', price: '120000.3', direction: 'risesTo' },
      },
      'BTC-USDT-SWAP',
      META,
    );
    expect(body.triggerPx).toBe('120000.3');
  });

  test('limit execution: orderPx takes the execution price; with posSide reduceOnly is no longer sent', () => {
    const body = buildOkxAlgoOrderBody(
      {
        ...baseReq,
        execution: { type: 'limit', price: '119900' },
        positionSide: 'long',
        reduceOnly: true,
      },
      'BTC-USDT-SWAP',
      META,
    );
    expect(body.orderPx).toBe('119900');
    expect(body.posSide).toBe('long');
    // In hedge mode, open/close is expressed by side × posSide; also sending
    // reduceOnly is a parameter conflict
    expect(body.reduceOnly).toBeUndefined();
  });

  test('net mode (no posSide): reduceOnly must be sent', () => {
    const body = buildOkxAlgoOrderBody(
      { ...baseReq, reduceOnly: true },
      'BTC-USDT-SWAP',
      META,
    );
    expect(body.posSide).toBeUndefined();
    expect(body.reduceOnly).toBe(true);
  });

  test('attached TP/SL → single-element attachAlgoOrds (market leg OrdPx=-1)', () => {
    const body = buildOkxAlgoOrderBody(
      {
        ...baseReq,
        attached: {
          takeProfit: {
            triggerPrice: '130000',
            source: 'mark',
            execution: 'market',
          },
          stopLoss: {
            triggerPrice: '110000',
            source: 'mark',
            execution: 'limit',
            price: '109900',
          },
        },
      },
      'BTC-USDT-SWAP',
      META,
    );
    const attach = (body.attachAlgoOrds as Record<string, string>[])[0];
    expect(attach?.tpTriggerPx).toBe('130000');
    expect(attach?.tpOrdPx).toBe('-1');
    expect(attach?.slTriggerPx).toBe('110000');
    expect(attach?.slOrdPx).toBe('109900');
  });

  test('trailingOffset does not belong to the trigger type → rejected', () => {
    expect(() =>
      buildOkxAlgoOrderBody(
        { ...baseReq, trailingOffset: '100' },
        'BTC-USDT-SWAP',
        META,
      ),
    ).toThrow(InvalidOrderError);
  });

  test('quantity off the contract grid → QTY_NOT_REPRESENTABLE', () => {
    expect(() =>
      buildOkxAlgoOrderBody(
        { ...baseReq, quantity: '0.015' },
        'BTC-USDT-SWAP',
        { ...META, lotSz: '2' },
      ),
    ).toThrow(InvalidOrderError);
  });
});

describe('mapOkxAlgoOrder', () => {
  test('contracts → base conversion + Broker prefix restored + attached TP/SL read back', () => {
    const c = mapOkxAlgoOrder(
      {
        instType: 'SWAP',
        instId: 'BTC-USDT-SWAP',
        algoId: 'a1',
        algoClOrdId: 'BRKabc123',
        side: 'buy',
        sz: '5',
        triggerPx: '120000',
        triggerPxType: 'mark',
        ordPx: '-1',
        state: 'live',
        reduceOnly: 'false',
        cTime: '1755700000000',
        slTriggerPx: '110000',
        slOrdPx: '-1',
        slTriggerPxType: 'mark',
      },
      '0.01',
      'BRK',
    );
    expect(c?.ref.symbol).toBe('BTC-USDT-PERP');
    expect(c?.clientOrderId).toBe('abc123');
    expect(c?.request.quantity).toBe('0.05');
    expect(c?.request.trigger.source).toBe('mark');
    expect(c?.request.execution.type).toBe('market');
    expect(c?.attached?.stopLoss?.triggerPrice).toBe('110000');
    expect(c?.attached?.takeProfit).toBeUndefined();
    expect(c?.createdTs).toBe(1755700000000);
    expect(c?.paused).toBeUndefined(); // live gets no pause flag
  });

  test('state=pause reported as paused (the panel warns on it; not a normal resting order)', () => {
    const row = {
      instType: 'SWAP',
      instId: 'BTC-USDT-SWAP',
      algoId: 'a3',
      side: 'sell' as const,
      sz: '1',
      triggerPx: '100000',
      state: 'pause',
      cTime: '1755700000000',
    };
    const c = mapOkxAlgoOrder(row, '0.01');
    // status is still active (it really is in the "pending" list), but
    // pause ≠ live; mixing it into normal rows tells the user "protection is
    // online"
    expect(c?.status).toBe('active');
    expect(c?.paused).toBe(true);
    expect(mapOkxAlgoOrder({ ...row, state: 'live' }, '0.01')?.paused).toBe(
      undefined,
    );
  });

  test('unsupported market types dropped', () => {
    expect(
      mapOkxAlgoOrder(
        {
          instType: 'MARGIN',
          instId: 'BTC-USDT',
          algoId: 'a2',
          side: 'buy',
          sz: '1',
          triggerPx: '1',
          state: 'live',
          cTime: '0',
        },
        '1',
      ),
    ).toBeNull();
  });
});
