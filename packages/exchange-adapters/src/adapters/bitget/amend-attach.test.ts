import { describe, expect, test } from 'bun:test';
import type { AmendAttachedTpslRequest } from '../../core/requests';
import { isRemovalOnlyAttachedTpsl } from '../../core/requests';
import { buildBitgetModifyPresetTpsl } from './rest-private';

const REF = {
  exchange: 'bitget' as const,
  marketType: 'perp' as const,
  symbol: 'BTC-USDT-PERP',
};

/**
 * `modify-order` preset-field amend body: same names as placement presets
 * (takeProfit / tpTriggerBy / tpOrderType / tpLimitPrice…), removal sends
 * "0" per the docs, and **price/qty are not echoed back** (echoing an
 * unchanged price and size hits 25571).
 */
describe('buildBitgetModifyPresetTpsl', () => {
  test('add/amend: each leg forms its own group; trigger price rounded in a per-leg direction', () => {
    const req: AmendAttachedTpslRequest = {
      ref: REF,
      orderId: '1',
      side: 'buy',
      takeProfit: {
        triggerPrice: '120000.04',
        source: 'mark',
        execution: 'limit',
        price: '119990.06',
      },
      stopLoss: {
        triggerPrice: '90000.06',
        source: 'last',
        execution: 'market',
      },
    };
    const body = buildBitgetModifyPresetTpsl(req, '0.1');
    expect(body).toEqual({
      takeProfit: '120000.1',
      tpTriggerBy: 'mark',
      tpOrderType: 'limit',
      tpLimitPrice: '119990.1',
      stopLoss: '90000',
      slTriggerBy: 'market',
      slOrderType: 'market',
    });
    expect('price' in body).toBe(false);
    expect('qty' in body).toBe(false);
  });

  test('deleting the TP sends only takeProfit=0 and no SL field at all', () => {
    const req: AmendAttachedTpslRequest = {
      ref: REF,
      orderId: '1',
      side: 'sell',
      takeProfit: 'remove',
    };
    expect(buildBitgetModifyPresetTpsl(req, '0.1')).toEqual({
      takeProfit: '0',
    });
  });

  test('short SL rounds up (further out on the loss side)', () => {
    const req: AmendAttachedTpslRequest = {
      ref: REF,
      orderId: '1',
      side: 'sell',
      stopLoss: {
        triggerPrice: '100000.04',
        source: 'mark',
        execution: 'market',
      },
    };
    expect(buildBitgetModifyPresetTpsl(req, '0.1').stopLoss).toBe('100000.1');
  });
});

/**
 * "Is this removal only?" — both exchanges' adapters use it to cover "what
 * is to be removed doesn't exist anyway": OKX returns the generic param error
 * 51000 without attachAlgoId, Bitget returns 25571 "no change" (tested on
 * both exchanges' demo trading 2026-09-12); different codes, same terminal
 * state, so removal-only is treated as success. Getting one case wrong costs
 * **reporting a setting that didn't take effect as success**, hence pinned
 * statically.
 */
describe('isRemovalOnlyAttachedTpsl', () => {
  const spec = {
    triggerPrice: '100',
    source: 'mark',
    execution: 'market',
  } as const;
  test('neither leg named / named for deletion → true', () => {
    expect(isRemovalOnlyAttachedTpsl({})).toBe(true);
    expect(isRemovalOnlyAttachedTpsl({ takeProfit: 'remove' })).toBe(true);
    expect(isRemovalOnlyAttachedTpsl({ stopLoss: 'remove' })).toBe(true);
    expect(
      isRemovalOnlyAttachedTpsl({ takeProfit: 'remove', stopLoss: 'remove' }),
    ).toBe(true);
  });
  test('any leg being a set → false (that leg did not take effect; cannot count as success)', () => {
    expect(isRemovalOnlyAttachedTpsl({ takeProfit: spec })).toBe(false);
    expect(
      isRemovalOnlyAttachedTpsl({ takeProfit: 'remove', stopLoss: spec }),
    ).toBe(false);
  });
});
