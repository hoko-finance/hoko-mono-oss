import { describe, expect, test } from 'bun:test';
import type { OrderBook } from '@hoko/schemas';
import {
  applyReduceOnly,
  bestPrices,
  type ConsumedLevel,
  effectiveLevels,
  fillRestingLimit,
  matchLimitOnPlace,
  matchMarketOrder,
  parseLevels,
  pruneConsumed,
  restingLimitCrossed,
} from './matching';
import { PAPER_LIQUIDITY_WINDOW_MS } from './rules';

const inst = { lotSize: '0.001', minTradeSize: '0.001' };
const NOW = 1_700_000_000_000;

function book(
  asks: [number, number][],
  bids: [number, number][] = [[99, 1]],
): OrderBook {
  return {
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    asks: asks.map(([p, s]) => [String(p), String(s)]),
    bids: bids.map(([p, s]) => [String(p), String(s)]),
    ts: NOW,
  };
}

const deep = book([
  [100, 1],
  [101, 2],
  [102, 5],
]);

describe('market orders walk the book', () => {
  test('within best level: single fill, taker fee', () => {
    const r = matchMarketOrder({
      side: 'buy',
      qty: 0.5,
      book: deep,
      instrument: inst,
      consumed: [],
      now: NOW,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fills).toEqual([{ price: 100, qty: 0.5 }]);
    expect(r.avgPrice).toBe(100);
    expect(r.notional).toBe(50);
    expect(r.fee).toBe(0.025);
    expect(r.liquidity).toBe('taker');
  });

  test('across levels: VWAP shows slippage', () => {
    const r = matchMarketOrder({
      side: 'buy',
      qty: 2,
      book: deep,
      instrument: inst,
      consumed: [],
      now: NOW,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fills).toEqual([
      { price: 100, qty: 1 },
      { price: 101, qty: 1 },
    ]);
    expect(r.avgPrice).toBeCloseTo(100.5, 10);
    expect(r.notional).toBe(201);
  });

  test('sell walks bids best (highest) first, regardless of input order', () => {
    const b = book(
      [[100, 1]],
      [
        [97, 5],
        [99, 1],
        [98, 1],
      ],
    );
    const r = matchMarketOrder({
      side: 'sell',
      qty: 1.5,
      book: b,
      instrument: inst,
      consumed: [],
      now: NOW,
    });
    expect(r.ok && r.fills).toEqual([
      { price: 99, qty: 1 },
      { price: 98, qty: 0.5 },
    ]);
  });

  test('beyond visible depth is rejected, not filled at the last level', () => {
    const r = matchMarketOrder({
      side: 'buy',
      qty: 8.001,
      book: deep,
      instrument: inst,
      consumed: [],
      now: NOW,
    });
    expect(r).toEqual({ ok: false, reason: 'insufficient_depth' });
  });

  test('empty side is rejected', () => {
    const r = matchMarketOrder({
      side: 'buy',
      qty: 1,
      book: book([]),
      instrument: inst,
      consumed: [],
      now: NOW,
    });
    expect(r).toEqual({ ok: false, reason: 'empty_book' });
  });

  test('per-order notional cap', () => {
    const r = matchMarketOrder({
      side: 'buy',
      qty: 2,
      book: deep,
      instrument: inst,
      consumed: [],
      now: NOW,
      maxNotional: 150,
    });
    expect(r).toEqual({ ok: false, reason: 'notional_cap' });
  });

  test('qty off the lot grid / below min size', () => {
    const base = { side: 'buy' as const, book: deep, consumed: [], now: NOW };
    expect(
      matchMarketOrder({ ...base, qty: 0.0005, instrument: inst }),
    ).toEqual({ ok: false, reason: 'invalid_qty' });
    expect(
      matchMarketOrder({
        ...base,
        qty: 0.001,
        instrument: { lotSize: '0.001', minTradeSize: '0.01' },
      }),
    ).toEqual({ ok: false, reason: 'below_min_size' });
    expect(matchMarketOrder({ ...base, qty: 0, instrument: inst })).toEqual({
      ok: false,
      reason: 'invalid_qty',
    });
  });
});

describe('cumulative consumption within the window', () => {
  test('a second sweep does not get the same best level again', () => {
    const first = matchMarketOrder({
      side: 'buy',
      qty: 1,
      book: deep,
      instrument: inst,
      consumed: [],
      now: NOW,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = matchMarketOrder({
      side: 'buy',
      qty: 1,
      book: deep,
      instrument: inst,
      consumed: first.consumed,
      now: NOW + 1_000,
    });
    expect(second.ok && second.fills).toEqual([{ price: 101, qty: 1 }]);
  });

  test('consumption expires after the window', () => {
    const consumed: ConsumedLevel[] = [
      { book: 'asks', price: 100, size: 1, ts: NOW },
    ];
    const r = matchMarketOrder({
      side: 'buy',
      qty: 1,
      book: deep,
      instrument: inst,
      consumed,
      now: NOW + PAPER_LIQUIDITY_WINDOW_MS,
    });
    expect(r.ok && r.fills).toEqual([{ price: 100, qty: 1 }]);
    expect(r.ok && r.consumed).toEqual([
      {
        book: 'asks',
        price: 100,
        size: 1,
        ts: NOW + PAPER_LIQUIDITY_WINDOW_MS,
      },
    ]);
  });

  test('consumption makes otherwise-sufficient depth insufficient', () => {
    const consumed: ConsumedLevel[] = [
      { book: 'asks', price: 102, size: 4, ts: NOW },
    ];
    const r = matchMarketOrder({
      side: 'buy',
      qty: 5,
      book: deep,
      instrument: inst,
      consumed,
      now: NOW + 10,
    });
    expect(r).toEqual({ ok: false, reason: 'insufficient_depth' });
  });

  test('consumption on the other book side does not interfere', () => {
    const levels = effectiveLevels(
      parseLevels(deep.asks, 'asks'),
      [{ book: 'bids', price: 100, size: 1, ts: NOW }],
      'asks',
    );
    expect(levels[0]).toEqual({ price: 100, size: 1 });
  });

  test('pruneConsumed drops stale and future entries', () => {
    const c: ConsumedLevel[] = [
      { book: 'asks', price: 1, size: 1, ts: NOW - PAPER_LIQUIDITY_WINDOW_MS },
      { book: 'asks', price: 2, size: 1, ts: NOW - 1 },
      { book: 'asks', price: 3, size: 1, ts: NOW + 1 },
    ];
    expect(pruneConsumed(c, NOW).map((x) => x.price)).toEqual([2]);
  });
});

describe('limit orders at placement', () => {
  const base = { book: deep, instrument: inst, consumed: [], now: NOW };

  test('not marketable: rests untouched', () => {
    const r = matchLimitOnPlace({ ...base, side: 'buy', qty: 1, price: 99.5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.filledQty).toBe(0);
    expect(r.remainingQty).toBe(1);
    expect(r.fills).toEqual([]);
  });

  test('marketable: takes as taker up to the limit, rests the rest (gtc)', () => {
    const r = matchLimitOnPlace({ ...base, side: 'buy', qty: 4, price: 101 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fills).toEqual([
      { price: 100, qty: 1 },
      { price: 101, qty: 2 },
    ]);
    expect(r.liquidity).toBe('taker');
    expect(r.remainingQty).toBe(1);
    expect(r.fee).toBe(0.151);
  });

  test('fok needs the whole quantity within the limit', () => {
    expect(
      matchLimitOnPlace({
        ...base,
        side: 'buy',
        qty: 4,
        price: 101,
        timeInForce: 'fok',
      }),
    ).toEqual({ ok: false, reason: 'fok_unfilled' });
    const ok = matchLimitOnPlace({
      ...base,
      side: 'buy',
      qty: 3,
      price: 101,
      timeInForce: 'fok',
    });
    expect(ok.ok && ok.filledQty).toBe(3);
    expect(
      matchLimitOnPlace({
        ...base,
        side: 'buy',
        qty: 1,
        price: 90,
        timeInForce: 'fok',
      }),
    ).toEqual({ ok: false, reason: 'fok_unfilled' });
  });

  test('post-only that would take is rejected', () => {
    expect(
      matchLimitOnPlace({
        ...base,
        side: 'buy',
        qty: 1,
        price: 100,
        timeInForce: 'postOnly',
      }),
    ).toEqual({ ok: false, reason: 'post_only_would_take' });
    const rests = matchLimitOnPlace({
      ...base,
      side: 'buy',
      qty: 1,
      price: 99.9,
      timeInForce: 'postOnly',
    });
    expect(rests.ok && rests.filledQty).toBe(0);
  });

  test('marketable taking part is bound by the notional cap', () => {
    expect(
      matchLimitOnPlace({
        ...base,
        side: 'buy',
        qty: 3,
        price: 101,
        maxNotional: 100,
      }),
    ).toEqual({ ok: false, reason: 'notional_cap' });
  });
});

describe('resting limits fill only when crossed', () => {
  test('touch is not enough, strictly through fills', () => {
    expect(
      restingLimitCrossed({
        side: 'buy',
        price: 100,
        bestBid: 99,
        bestAsk: 100,
      }),
    ).toBe(false);
    expect(
      restingLimitCrossed({
        side: 'buy',
        price: 100,
        bestBid: 99,
        bestAsk: 99.9,
      }),
    ).toBe(true);
    expect(
      restingLimitCrossed({
        side: 'sell',
        price: 100,
        bestBid: 100,
        bestAsk: 101,
      }),
    ).toBe(false);
    expect(
      restingLimitCrossed({
        side: 'sell',
        price: 100,
        bestBid: 100.1,
        bestAsk: 101,
      }),
    ).toBe(true);
  });
  test('missing opposite side never fills', () => {
    expect(
      restingLimitCrossed({
        side: 'buy',
        price: 100,
        bestBid: 99,
        bestAsk: undefined,
      }),
    ).toBe(false);
  });
  test('fills whole quantity at the limit price with maker fee', () => {
    const f = fillRestingLimit({ qty: 2, price: 100 });
    expect(f).toEqual({
      fills: [{ price: 100, qty: 2 }],
      filledQty: 2,
      avgPrice: 100,
      notional: 200,
      fee: 0.04,
      liquidity: 'maker',
    });
  });
  test('bestPrices', () => {
    expect(bestPrices(deep)).toEqual({ bestBid: 99, bestAsk: 100 });
    expect(bestPrices(book([], []))).toEqual({
      bestBid: undefined,
      bestAsk: undefined,
    });
  });
});

describe('reduceOnly', () => {
  test('clips to the position size', () => {
    expect(
      applyReduceOnly({
        side: 'sell',
        qty: 5,
        position: { side: 'long', qty: 1.5 },
        lotSize: '0.001',
      }),
    ).toEqual({ ok: true, qty: 1.5 });
    expect(
      applyReduceOnly({
        side: 'buy',
        qty: 0.5,
        position: { side: 'short', qty: 1.5 },
        lotSize: '0.001',
      }),
    ).toEqual({ ok: true, qty: 0.5 });
  });
  test('same side or no position is rejected', () => {
    expect(
      applyReduceOnly({
        side: 'buy',
        qty: 1,
        position: { side: 'long', qty: 1 },
        lotSize: '0.001',
      }),
    ).toEqual({ ok: false, reason: 'reduce_only_no_position' });
    expect(
      applyReduceOnly({
        side: 'sell',
        qty: 1,
        position: null,
        lotSize: '0.001',
      }),
    ).toEqual({ ok: false, reason: 'reduce_only_no_position' });
  });
});
