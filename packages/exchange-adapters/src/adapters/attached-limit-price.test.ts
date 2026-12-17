/**
 * Attached legs with limit execution are **rejected when the order price is
 * missing**, no longer silently placed at the trigger price (Issue #390).
 *
 * All six builders across both exchanges used to read `price ??
 * triggerPrice`. Every upstream path supplies a price, so this fallback was
 * never a feature: it only made "the price got lost in some layer" and "the
 * user really wanted the trigger price" look identical on the exchange.
 * This pins each builder to "blow up before sending the request"; miss one
 * and it goes red here — that one is still silently falling back.
 */
import { describe, expect, test } from 'bun:test';
import { InvalidOrderError } from '../core/errors';
import { type AttachedTpSl, attachedLimitPrice } from '../core/requests';
import {
  buildBitgetModifyPresetTpsl,
  buildBitgetPresetTpsl,
} from './bitget/rest-private';
import {
  buildOkxAlgoOrderBody,
  buildOkxAmendAlgoAttachLeg,
  buildOkxAmendAttachBody,
  buildOkxPlaceOrderBody,
} from './okx/rest-private';

const OKX_REF = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: 'BTC-USDT-PERP',
};
const BITGET_REF = { ...OKX_REF, exchange: 'bitget' as const };
const META = { multiplier: '0.01', lotSz: '1', minSz: '1', tickSz: '0.1' };

/**
 * Limit execution but no order price — exactly the shape the fallback used
 * to swallow
 */
const NO_PRICE: AttachedTpSl = {
  triggerPrice: '90000',
  source: 'mark',
  execution: 'limit',
};
const WITH_PRICE: AttachedTpSl = { ...NO_PRICE, price: '89950.04' };

const expectReject = (fn: () => unknown) => {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(InvalidOrderError);
  expect((err as Error).message).toContain('limit execution requires');
};

describe('attachedLimitPrice', () => {
  test('returns a positive price unchanged', () => {
    expect(attachedLimitPrice('okx', 'sl', WITH_PRICE)).toBe('89950.04');
  });
  test('rejects missing, zero and negative prices; never falls back to the trigger price', () => {
    expectReject(() => attachedLimitPrice('okx', 'sl', NO_PRICE));
    expectReject(() =>
      attachedLimitPrice('bitget', 'tp', { ...NO_PRICE, price: '0' }),
    );
    expectReject(() =>
      attachedLimitPrice('bitget', 'tp', { ...NO_PRICE, price: '-1' }),
    );
  });
});

describe('OKX attached-leg building: a limit leg without a price is rejected', () => {
  test('attachAlgoOrds on place order (buildOkxPlaceOrderBody)', () => {
    expectReject(() =>
      buildOkxPlaceOrderBody(
        {
          ref: OKX_REF,
          side: 'buy',
          type: 'limit',
          quantity: '0.05',
          price: '95000',
          clientOrderId: 'hk1',
          attached: { stopLoss: NO_PRICE },
        },
        'BTC-USDT-SWAP',
        META,
      ),
    );
  });

  test('amending attached legs on a resting order (buildOkxAmendAttachBody)', () => {
    expectReject(() =>
      buildOkxAmendAttachBody(
        { ref: OKX_REF, orderId: '1', side: 'buy', takeProfit: NO_PRICE },
        META,
        { clOrdId: 'hk1' },
      ),
    );
  });

  test('amending attached legs on a plan order (buildOkxAmendAlgoAttachLeg)', () => {
    expectReject(() =>
      buildOkxAmendAlgoAttachLeg(
        {
          ref: OKX_REF,
          conditionalOrderId: 'a1',
          side: 'buy',
          stopLoss: NO_PRICE,
        },
        META,
      ),
    );
  });

  test('attached legs on plan order placement (buildOkxAlgoOrderBody)', () => {
    expectReject(() =>
      buildOkxAlgoOrderBody(
        {
          ref: OKX_REF,
          side: 'buy',
          quantity: '0.05',
          trigger: { source: 'mark', price: '95000', direction: 'risesTo' },
          execution: { type: 'market' },
          marginMode: 'cross',
          clientOrderId: 'hk1',
          attached: { takeProfit: NO_PRICE },
        },
        'BTC-USDT-SWAP',
        META,
      ),
    );
  });

  test('control: a priced limit leg still sends the grid-aligned order price', () => {
    const body = buildOkxAmendAttachBody(
      { ref: OKX_REF, orderId: '1', side: 'buy', stopLoss: WITH_PRICE },
      META,
      { clOrdId: 'hk1' },
    );
    expect(
      (body.attachAlgoOrds as Record<string, string>[])[0]?.newSlOrdPx,
    ).toBe('89950');
  });

  test('control: a market leg needs no price (-1)', () => {
    const body = buildOkxAmendAttachBody(
      {
        ref: OKX_REF,
        orderId: '1',
        side: 'buy',
        stopLoss: { ...NO_PRICE, execution: 'market' },
      },
      META,
      { clOrdId: 'hk1' },
    );
    expect(
      (body.attachAlgoOrds as Record<string, string>[])[0]?.newSlOrdPx,
    ).toBe('-1');
  });
});

describe('Bitget attached-leg building: a limit leg without a price is rejected', () => {
  test('preset on place order (buildBitgetPresetTpsl)', () => {
    expectReject(() =>
      buildBitgetPresetTpsl({ stopLoss: NO_PRICE }, '0.1', { side: 'buy' }),
    );
    expectReject(() =>
      buildBitgetPresetTpsl({ takeProfit: NO_PRICE }, '0.1', { side: 'buy' }),
    );
  });

  test('amending the preset on a resting order (buildBitgetModifyPresetTpsl)', () => {
    expectReject(() =>
      buildBitgetModifyPresetTpsl(
        { ref: BITGET_REF, orderId: '1', side: 'buy', stopLoss: NO_PRICE },
        '0.1',
      ),
    );
    expectReject(() =>
      buildBitgetModifyPresetTpsl(
        { ref: BITGET_REF, orderId: '1', side: 'buy', takeProfit: NO_PRICE },
        '0.1',
      ),
    );
  });

  test('control: priced legs pass as usual; market legs carry no LimitPrice', () => {
    expect(
      buildBitgetPresetTpsl({ stopLoss: WITH_PRICE }, '0.1', { side: 'buy' })
        .slLimitPrice,
    ).toBe('89950');
    expect(
      buildBitgetPresetTpsl(
        { stopLoss: { ...NO_PRICE, execution: 'market' } },
        '0.1',
        { side: 'buy' },
      ).slLimitPrice,
    ).toBeUndefined();
  });
});
