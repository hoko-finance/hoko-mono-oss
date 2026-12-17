/**
 * replayGenesisClosesOntoLots (#2167): moving a genesis's closes back onto
 * the real lots it stood in for, priced at the real entry.
 *
 * The real-DB half (relabel before reconcile, the repair's SQL) is in
 * tests/mislabeled-open-lots.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import {
  type GenesisCloseToReplay,
  type ProjectionLot,
  replayGenesisClosesOntoLots,
} from './position-lots';

function lot(id: string, qty: number, entry: number, fee = 0): ProjectionLot {
  return {
    id,
    side: 'short',
    marginMode: 'isolated',
    openedAt: 1_000,
    openQty: qty,
    remainingQty: qty,
    entryPrice: entry,
    entryFee: fee,
    feeCurrency: 'USDT',
    source: 'hoko',
    simulated: false,
  };
}

function close(
  id: string,
  qty: number,
  price: number,
  at: number,
  over: Partial<GenesisCloseToReplay['fill']> = {},
): GenesisCloseToReplay {
  return {
    fill: {
      id,
      ts: at,
      side: 'buy',
      qty,
      price,
      fee: qty * 0.01,
      feeCurrency: 'USDT',
      orderId: `order-${id}`,
      source: 'hoko',
      reduceOnly: true,
      marginMode: 'isolated',
      simulated: false,
      ...over,
    },
    qty,
    fee: qty * 0.01,
    feeCurrency: 'USDT',
    closedAt: at,
    closeOrderId: `order-${id}`,
  };
}

describe('replayGenesisClosesOntoLots', () => {
  test('SKHY 形状：三笔平仓按 FIFO 落回真实批次，按真实开仓价计盈亏', () => {
    // Two real lots stand in for the production 25 (same total 25.64)
    const r = replayGenesisClosesOntoLots({
      lots: [lot('a', 10, 132.47, 0.1), lot('b', 15.64, 132.45, 0.15)],
      closes: [
        close('c3', 6.41, 132.33, 3_000),
        close('c1', 4.8, 131.91, 1_000),
        close('c2', 14.43, 131.86, 2_000),
      ],
      usdQuoted: true,
      hedged: false,
    });
    expect(r.unplaced).toBe(0);
    expect(r.lots.map((l) => l.remainingQty)).toEqual([0, 0]);
    // Chronological, and c2 splits across the two lots
    expect(r.closes.map((c) => [c.closeFillId, c.lotId, c.qty])).toEqual([
      ['c1', 'a', 4.8],
      ['c2', 'a', 5.2],
      ['c2', 'b', 9.23],
      ['c3', 'b', 6.41],
    ]);
    expect(r.closes.every((c) => c.pnlBasis === 'attributed')).toBe(true);
    // Short: (entry − exit) × qty − entry fee share − close fee share
    const first = r.closes[0];
    expect(first?.realizedPnlUsd).toBeCloseTo(
      (132.47 - 131.91) * 4.8 - (0.1 * 4.8) / 10 - 0.048,
      9,
    );
    expect(first?.closeOrderId).toBe('order-c1');
    const total = r.closes.reduce((n, c) => n + (c.realizedPnlUsd ?? 0), 0);
    const gross =
      (132.47 - 131.91) * 4.8 +
      (132.47 - 131.86) * 5.2 +
      (132.45 - 131.86) * 9.23 +
      (132.45 - 132.33) * 6.41;
    expect(total).toBeCloseTo(gross - 0.25 - 25.64 * 0.01, 9);
  });

  test('genesis 还没平完：剩下的留在真实批次上', () => {
    const r = replayGenesisClosesOntoLots({
      lots: [lot('a', 10, 100)],
      closes: [close('c1', 4, 99, 1_000)],
      usdQuoted: true,
      hedged: false,
    });
    expect(r.unplaced).toBe(0);
    expect(r.lots[0]?.remainingQty).toBe(6);
  });

  test('平仓量超过真实批次：报 unplaced，调用方不落库', () => {
    const r = replayGenesisClosesOntoLots({
      lots: [lot('a', 5, 100)],
      closes: [close('c1', 6, 99, 1_000)],
      usdQuoted: true,
      hedged: false,
    });
    expect(r.unplaced).toBeCloseTo(1, 12);
  });

  test('平仓成交仍不知模式 / 对冲模式下不知方向：数量照挪，盈亏仍不计', () => {
    const r = replayGenesisClosesOntoLots({
      lots: [lot('a', 10, 100)],
      closes: [
        close('c1', 2, 99, 1_000, { marginMode: null, source: 'external' }),
        close('c2', 3, 99, 2_000, { reduceOnly: null }),
        close('c3', 1, 99, 3_000),
      ],
      usdQuoted: true,
      hedged: true,
    });
    expect(r.closes.map((c) => c.pnlBasis)).toEqual([
      'unknown',
      'unknown',
      'attributed',
    ]);
    expect(r.lots[0]?.remainingQty).toBe(4);
  });
});
