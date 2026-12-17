import { describe, expect, test } from 'bun:test';
import type { AmendAttachedTpslRequest } from '../../core/requests';
import { buildOkxAmendAttachBody } from './rest-private';

const REF = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: 'BTC-USDT-PERP',
};
const META = { multiplier: '0.01', lotSz: '1', minSz: '1', tickSz: '0.1' };

/**
 * `amend-order` attached-leg amend body: field names follow the OKX docs
 * (newTpTriggerPx / newTpOrdPx / newTpTriggerPxType…); delete sends 0,
 * amending an existing leg carries attachAlgoId, and a new leg uses the parent
 * order's clOrdId as the ownership key. Rounding direction is per leg: for a
 * long, TP rounds up and SL rounds down.
 */
describe('buildOkxAmendAttachBody', () => {
  test('adding two legs: carries attachAlgoClOrdId, market ordPx=-1, trigger price type always sent', () => {
    const req: AmendAttachedTpslRequest = {
      ref: REF,
      orderId: '1',
      side: 'buy',
      takeProfit: {
        triggerPrice: '120000.04',
        source: 'mark',
        execution: 'market',
      },
      stopLoss: {
        triggerPrice: '90000.06',
        source: 'last',
        execution: 'market',
      },
    };
    const body = buildOkxAmendAttachBody(req, META, { clOrdId: 'hokoabc' });
    expect(body.attachAlgoOrds).toEqual([
      {
        attachAlgoClOrdId: 'hokoabc',
        newTpTriggerPx: '120000.1',
        newTpTriggerPxType: 'mark',
        newTpOrdPx: '-1',
        newSlTriggerPx: '90000',
        newSlTriggerPxType: 'last',
        newSlOrdPx: '-1',
      },
    ]);
  });

  test('amending existing legs: attachAlgoId over clOrdId; limit sends the aligned order price', () => {
    const req: AmendAttachedTpslRequest = {
      ref: REF,
      orderId: '1',
      side: 'sell',
      takeProfit: {
        triggerPrice: '80000',
        source: 'mark',
        execution: 'limit',
        price: '80100.04',
      },
    };
    const body = buildOkxAmendAttachBody(req, META, {
      attachAlgoId: 'a1',
      clOrdId: 'hokoabc',
    });
    const leg = body.attachAlgoOrds[0] ?? {};
    expect(leg.attachAlgoId).toBe('a1');
    expect(leg.attachAlgoClOrdId).toBeUndefined();
    // Short TP rounds down
    expect(leg.newTpTriggerPx).toBe('80000');
    expect(leg.newTpOrdPx).toBe('80100');
    expect(leg.newSlTriggerPx).toBeUndefined();
  });

  test('deletion sends only 0: the other leg carries no field at all', () => {
    const req: AmendAttachedTpslRequest = {
      ref: REF,
      orderId: '1',
      side: 'buy',
      stopLoss: 'remove',
    };
    const body = buildOkxAmendAttachBody(req, META, { attachAlgoId: 'a1' });
    expect(body.attachAlgoOrds).toEqual([
      { attachAlgoId: 'a1', newSlTriggerPx: '0', newSlOrdPx: '0' },
    ]);
  });
});
