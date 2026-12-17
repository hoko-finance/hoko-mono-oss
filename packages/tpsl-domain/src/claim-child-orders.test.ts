import { describe, expect, test } from 'bun:test';
import type { Order } from '@hoko/schemas';
import { claimedChildOrderRow } from './claim-child-orders';

const account = {
  id: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
  exchange: 'bitget' as const,
  simulated: false,
};

function childOrder(marginMode?: 'cross' | 'isolated'): Order {
  return {
    ref: {
      exchange: 'bitget',
      marketType: 'perp',
      symbol: 'MUBARAK-USDT-PERP',
    },
    orderId: '1494431248575909890',
    clientOrderId: '',
    side: 'buy',
    type: 'market',
    quantity: '14341',
    filledQuantity: '14341',
    status: 'filled',
    reduceOnly: true,
    createdTs: 1_792_031_296_000,
    updatedTs: 1_792_031_304_000,
    ...(marginMode ? { marginMode } : {}),
  };
}

const parent = {
  id: '00000000-0000-4000-8000-000000000003',
  simulated: false,
  templateId: null,
  templateVersion: null,
  marginMode: 'cross' as const,
};

/**
 * Margin mode of a claimed child row: the lot ledger's fourth key, and the
 * #768 recompute skips fills whose mode is unknown — a null here leaves the
 * closes of a position TP/SL "无法归因" for good (production 2026-10-15,
 * Bitget MUBARAK).
 */
describe('claimedChildOrderRow margin mode', () => {
  test('no parent (position TP/SL): the child order’s own mode', () => {
    expect(
      claimedChildOrderRow(account, { order: childOrder('isolated') })
        .marginMode,
    ).toBe('isolated');
  });

  test('parent wins over the read-back', () => {
    expect(
      claimedChildOrderRow(account, { order: childOrder('isolated'), parent })
        .marginMode,
    ).toBe('cross');
  });

  test('neither known → null, not a guess', () => {
    expect(
      claimedChildOrderRow(account, { order: childOrder() }).marginMode,
    ).toBeNull();
  });
});
