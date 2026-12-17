import { describe, expect, test } from 'bun:test';
import type { Order } from '@hoko/schemas';
import { ConditionalExecutor } from './executor';

/**
 * #430: close orders recovered by reconciliation must also pass the IOC
 * fully-filled check.
 *
 * A market SL fills only partly and happens to hit an ack timeout — when the
 * next round recovered it by clientOrderId, it used to close out directly as
 * placed, the leg went done with it, and the rest of the position was left
 * unprotected.
 *
 * Tests only the close-out criterion itself (closeFromReconciled), without the
 * exchange: the order reconcile found is passed in directly. The branch with
 * `found` absent looks the order up, so a throwing stub is provided here.
 */

type Before = Parameters<ConditionalExecutor['cancelLocalOrder']>[1];

function beforeRow(over: Partial<Before> = {}): Before {
  return {
    id: 'local-1',
    quantity: '1',
    filledQuantity: '0',
    timeInForce: 'ioc',
    exchangeOrderId: null,
    ...over,
  } as Before;
}

function found(over: Partial<Order> = {}): Order {
  return {
    orderId: 'ex-1',
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    clientOrderId: 'c',
    side: 'sell',
    type: 'market',
    quantity: '1',
    filledQuantity: '1',
    avgFillPrice: '60000',
    status: 'filled',
    reduceOnly: true,
    createdTs: 0,
    updatedTs: 0,
    ...over,
  } as Order;
}

const ref = { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' };
const throwingClient = {
  getOrder: () => Promise.reject(new Error('should not be called')),
} as never;

function settle(b: Before, reconciled: unknown, client = throwingClient): any {
  const ex = new ConditionalExecutor();
  return (ex as any).closeFromReconciled(client, ref, b, reconciled);
}

describe('close order recovered by reconciliation: IOC fully-filled check (#430)', () => {
  test('fully filled → placed, with closeComplete (OCO reaping only accepts true)', async () => {
    const r = await settle(beforeRow(), { state: 'placed', found: found() });
    expect(r).toMatchObject({
      ok: true,
      placed: true,
      localOrderId: 'local-1',
      filledBase: '1',
      closeComplete: true,
    });
  });

  test('only partially filled → retryable ioc_partial, not placed (before the fix it was closed out as done)', async () => {
    const r = await settle(beforeRow(), {
      state: 'placed',
      found: found({ filledQuantity: '0.4', status: 'canceled' }),
    });
    expect(r).toEqual({
      ok: false,
      retriable: true,
      error: 'ioc_partial:0.4/1',
    });
  });

  test('nothing filled → also retried', async () => {
    const r = await settle(beforeRow(), {
      state: 'placed',
      found: found({ filledQuantity: '0', status: 'canceled' }),
    });
    expect(r.ok).toBe(false);
    expect(r.error).toStartWith('ioc_partial:0/');
  });

  test('target qty is the qty persisted for that attempt, not the recomputation of this round: persisted 1, filled 0.6 is still not fully filled', async () => {
    const r = await settle(beforeRow({ quantity: '1' }), {
      state: 'placed',
      found: found({ filledQuantity: '0.6', status: 'canceled' }),
    });
    expect(r.ok).toBe(false);
  });

  test('DUPLICATE branch order query fails (unknown) → retry in the same generation, no longer closed out as accepted', async () => {
    const r = await settle(beforeRow(), { state: 'unknown' });
    expect(r).toMatchObject({
      ok: false,
      retriable: true,
      keepGeneration: true,
    });
  });

  test('order id known but reconcile did not query: query by order id; query fails → retry in the same generation', async () => {
    const r = await settle(beforeRow({ exchangeOrderId: 'ex-1' }), {
      state: 'placed',
    });
    expect(r).toMatchObject({ ok: false, keepGeneration: true });
  });

  test('read-back still in flight → no verdict, retry in the same generation', async () => {
    const r = await settle(beforeRow(), {
      state: 'placed',
      found: found({ filledQuantity: '0.4', status: 'partiallyFilled' }),
    });
    expect(r).toMatchObject({ ok: false, keepGeneration: true });
  });

  test('GTC limit leg keeps the original basis: recovered means placed (resting on the book is the goal)', async () => {
    const gtc = beforeRow({ timeInForce: 'gtc' });
    expect(
      await settle(gtc, {
        state: 'placed',
        found: found({ filledQuantity: '0', status: 'open' }),
      }),
    ).toMatchObject({ ok: true, placed: true });
    // DUPLICATE + unknown still counts as accepted for GTC too (a duplicate
    // clOrdId confirms existence)
    expect(await settle(gtc, { state: 'unknown' })).toMatchObject({
      ok: true,
      placed: true,
    });
  });
});
