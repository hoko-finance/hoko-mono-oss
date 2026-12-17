import { describe, expect, test } from 'bun:test';
import {
  InvalidOrderError,
  NetworkError,
  OrderGoneError,
} from '@hoko/exchange-adapters';
import type { Order } from '@hoko/schemas';
import { isDuplicateClientOrderId, lookupDuplicate } from './duplicate-clordid';

/**
 * Detection and read-back for "duplicate clientOrderId" (Issue #568).
 *
 * The three api order-placement paths used to treat it like any other
 * InvalidOrderError and record rejected; this pins two things: only the
 * DUPLICATE reason goes to reconciliation while other normalized reject
 * reasons stay rejections; and the three read-back outcomes stay distinct
 * (placed / gone / unknown), with unknown never folded into either side.
 */
describe('isDuplicateClientOrderId', () => {
  test('DUPLICATE_CLIENT_ORDER_ID → true (not a rejection; "this order already exists")', () => {
    expect(
      isDuplicateClientOrderId(
        new InvalidOrderError('okx', 'DUPLICATE_CLIENT_ORDER_ID', '51016'),
      ),
    ).toBe(true);
  });

  test('other normalized reject reasons / other error classes → false (still treated as a rejection)', () => {
    expect(
      isDuplicateClientOrderId(
        new InvalidOrderError('okx', 'INSUFFICIENT_BALANCE', '51008'),
      ),
    ).toBe(false);
    expect(isDuplicateClientOrderId(new NetworkError('okx', 'reset'))).toBe(
      false,
    );
    expect(
      isDuplicateClientOrderId(new Error('DUPLICATE_CLIENT_ORDER_ID')),
    ).toBe(false);
  });
});

const found: Order = {
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  orderId: 'ex-1',
  clientOrderId: 'hk1',
  side: 'buy',
  type: 'limit',
  price: '1',
  quantity: '1',
  filledQuantity: '0',
  reduceOnly: false,
  status: 'open',
  createdTs: 1,
  updatedTs: 1,
};

describe('lookupDuplicate', () => {
  test('found → placed, with the exchange order', async () => {
    const r = await lookupDuplicate(async () => found);
    expect(r).toEqual({ state: 'placed', found });
  });

  test('OrderGone → gone (same verdict as not_placed in the engine)', async () => {
    const r = await lookupDuplicate(async () => {
      throw new OrderGoneError('okx', 'not exist');
    });
    expect(r).toEqual({ state: 'gone' });
  });

  test('timeout / network → unknown, original error carried back (neither gone nor placed)', async () => {
    const error = new Error('timeout');
    const r = await lookupDuplicate(async () => {
      throw error;
    });
    expect(r).toEqual({ state: 'unknown', error });
  });
});
