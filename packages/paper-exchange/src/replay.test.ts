import { describe, expect, test } from 'bun:test';
import type { Candle } from '@hoko/schemas';
import {
  adverseMoveFor,
  candlePath,
  type ReplayLevel,
  replayCandles,
} from './replay';

function candle(
  ts: number,
  o: number,
  h: number,
  l: number,
  c: number,
): Candle {
  return {
    ts,
    open: String(o),
    high: String(h),
    low: String(l),
    close: String(c),
    volume: '1',
  };
}

const longTp: ReplayLevel = {
  id: 'tp',
  price: 110,
  direction: 'rise',
  kind: 'trigger',
};
const longSl: ReplayLevel = {
  id: 'sl',
  price: 90,
  direction: 'fall',
  kind: 'trigger',
};

describe('adverse direction first', () => {
  test('long: a candle touching both SL and TP hits SL first', () => {
    const hits = replayCandles({
      candles: [candle(0, 100, 115, 85, 112)],
      levels: [longTp, longSl],
      adverse: adverseMoveFor('long'),
    });
    expect(hits.map((h) => h.id)).toEqual(['sl', 'tp']);
    expect(hits[0]).toEqual({ id: 'sl', ts: 0, price: 90, seq: 0 });
  });

  test('short: the mirror — the up move is adverse', () => {
    const shortSl: ReplayLevel = {
      id: 'sl',
      price: 110,
      direction: 'rise',
      kind: 'trigger',
    };
    const shortTp: ReplayLevel = {
      id: 'tp',
      price: 90,
      direction: 'fall',
      kind: 'trigger',
    };
    const hits = replayCandles({
      candles: [candle(0, 100, 115, 85, 88)],
      levels: [shortTp, shortSl],
      adverse: adverseMoveFor('short'),
    });
    expect(hits.map((h) => h.id)).toEqual(['sl', 'tp']);
  });

  test('candlePath shape', () => {
    const c = candle(0, 100, 110, 90, 105);
    expect(candlePath(c, 'down')).toEqual([100, 90, 110, 105]);
    expect(candlePath(c, 'up')).toEqual([100, 110, 90, 105]);
  });
});

describe('ordering and prices', () => {
  test('within a leg, nearer levels are crossed first', () => {
    const hits = replayCandles({
      candles: [candle(0, 100, 100, 80, 80)],
      levels: [
        { id: 'liq', price: 82, direction: 'fall', kind: 'trigger' },
        { id: 'sl', price: 95, direction: 'fall', kind: 'trigger' },
      ],
      adverse: 'down',
    });
    expect(hits.map((h) => h.id)).toEqual(['sl', 'liq']);
  });

  test('a gap at the open fills the trigger at the open, not the level', () => {
    const hits = replayCandles({
      candles: [candle(0, 100, 101, 99, 100), candle(60_000, 80, 85, 79, 84)],
      levels: [longSl],
      adverse: 'down',
    });
    expect(hits).toEqual([{ id: 'sl', ts: 60_000, price: 80, seq: 0 }]);
  });

  test('resting limits need a strict cross and fill at the limit', () => {
    const buyLimit: ReplayLevel = {
      id: 'bl',
      price: 95,
      direction: 'fall',
      kind: 'limit',
    };
    expect(
      replayCandles({
        candles: [candle(0, 100, 101, 95, 100)],
        levels: [buyLimit],
        adverse: 'down',
      }),
    ).toEqual([]);
    expect(
      replayCandles({
        candles: [candle(0, 100, 101, 94.9, 100)],
        levels: [buyLimit],
        adverse: 'down',
      }),
    ).toEqual([{ id: 'bl', ts: 0, price: 95, seq: 0 }]);
    // gap through the limit still fills at the limit price
    expect(
      replayCandles({
        candles: [candle(0, 90, 91, 89, 90)],
        levels: [buyLimit],
        adverse: 'down',
      }),
    ).toEqual([{ id: 'bl', ts: 0, price: 95, seq: 0 }]);
  });

  test('candles are sorted by time; each level hits once', () => {
    const hits = replayCandles({
      candles: [
        candle(120_000, 100, 120, 100, 100),
        candle(60_000, 100, 111, 99, 100),
      ],
      levels: [longTp],
      adverse: 'down',
    });
    expect(hits).toEqual([{ id: 'tp', ts: 60_000, price: 110, seq: 0 }]);
  });

  test('untouched levels produce no hit', () => {
    expect(
      replayCandles({
        candles: [candle(0, 100, 105, 95, 100)],
        levels: [longTp, longSl],
        adverse: 'down',
      }),
    ).toEqual([]);
  });
});
