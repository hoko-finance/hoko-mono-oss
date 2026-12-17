import { describe, expect, test } from 'bun:test';
import {
  applyBitgetBookFrame,
  bitgetBookTop,
  bitgetPriceLimitOf,
  bitgetSymbolToPerp,
  candleIntervalToBitget,
  createBitgetBookState,
  mapBitgetCandle,
  mapBitgetFundingRate,
  mapBitgetInstrument,
  mapBitgetOrderBook,
  mapBitgetTicker,
  perpSymbolToBitget,
  perpSymbolToBitgetCategory,
  perpSymbolToBitgetInstType,
} from './map';

const REF = {
  exchange: 'bitget' as const,
  marketType: 'perp' as const,
  symbol: 'BTC-USDT-PERP',
};

describe('bitget symbol mapping', () => {
  test('unified → native: BTC-USDT-PERP → BTCUSDT / USDT-FUTURES', () => {
    expect(perpSymbolToBitget('BTC-USDT-PERP')).toBe('BTCUSDT');
    expect(perpSymbolToBitgetCategory('BTC-USDT-PERP')).toBe('USDT-FUTURES');
  });

  test('USDC perps are BASE+PERP on Bitget, not BASE+USDC (#2194)', () => {
    expect(perpSymbolToBitget('BTC-USDC-PERP')).toBe('BTCPERP');
    expect(perpSymbolToBitgetCategory('BTC-USDC-PERP')).toBe('USDC-FUTURES');
    expect(perpSymbolToBitget('1000PEPE-USDC-PERP')).toBe('1000PEPEPERP');
  });

  test('round trip for both linear families', () => {
    for (const s of [
      'BTC-USDT-PERP',
      '1000SATS-USDT-PERP',
      'BTC-USDC-PERP',
      'ETH-USDC-PERP',
      '1000PEPE-USDC-PERP',
    ]) {
      expect(
        bitgetSymbolToPerp(
          perpSymbolToBitget(s),
          perpSymbolToBitgetCategory(s),
        ),
      ).toBe(s);
    }
  });

  test('WS instType is lowercase; not the same literal set as the uppercase REST category', () => {
    expect(perpSymbolToBitgetInstType('BTC-USDT-PERP')).toBe('usdt-futures');
    expect(perpSymbolToBitgetInstType('ETH-USDC-PERP')).toBe('usdc-futures');
  });

  test('native → unified: strips the quote suffix by category (a base containing digits is not split wrongly)', () => {
    expect(bitgetSymbolToPerp('BTCUSDT', 'USDT-FUTURES')).toBe('BTC-USDT-PERP');
    expect(bitgetSymbolToPerp('1000SATSUSDT', 'USDT-FUTURES')).toBe(
      '1000SATS-USDT-PERP',
    );
    // Bitget's real USDC names end in PERP (#2194); before the fix BTCPERP
    // came out as BTCPERP-USDC-PERP
    expect(bitgetSymbolToPerp('BTCPERP', 'USDC-FUTURES')).toBe('BTC-USDC-PERP');
    // Strategy-order endpoints write the category in lowercase
    expect(bitgetSymbolToPerp('ETHPERP', 'usdc-futures')).toBe('ETH-USDC-PERP');
    // A …USDC name, should one appear, is still stripped as before
    expect(bitgetSymbolToPerp('ETHUSDC', 'USDC-FUTURES')).toBe('ETH-USDC-PERP');
  });
});

describe('mapBitgetInstrument', () => {
  const raw = {
    symbol: 'BTCUSDT',
    pricePrecision: '1',
    priceMultiplier: '0.1',
    quantityPrecision: '4',
    quantityMultiplier: '0.0001',
    minOrderQty: '0.0001',
    maxLeverage: '125',
    buyLimitPriceRatio: '0.05',
    sellLimitPriceRatio: '0.05',
    type: 'perpetual',
    status: 'online',
  };

  test('step/min size/leverage mapped field by field; quantity in base (multiplier always 1)', () => {
    const meta = mapBitgetInstrument(raw, 'USDT-FUTURES');
    expect(meta?.ref.symbol).toBe('BTC-USDT-PERP');
    expect(meta?.tickSize).toBe('0.1');
    expect(meta?.lotSize).toBe('0.0001');
    expect(meta?.minTradeSize).toBe('0.0001');
    expect(meta?.contractMultiplier).toBe('1');
    expect(meta?.perp?.maxLeverage).toBe(125);
    expect(meta?.perp?.priceBand).toEqual({ buy: 0.05, sell: 0.05 });
    expect(meta?.status).toBe('live');
  });

  test('price band only when both ratios are usable (half a band would look checked)', () => {
    for (const bad of [
      { buyLimitPriceRatio: null },
      { sellLimitPriceRatio: '' },
      { buyLimitPriceRatio: '0' },
      { sellLimitPriceRatio: '1' },
      { buyLimitPriceRatio: 'x' },
    ]) {
      const meta = mapBitgetInstrument({ ...raw, ...bad }, 'USDT-FUTURES');
      expect(meta?.perp && 'priceBand' in meta.perp).toBe(false);
    }
  });

  test('falls back to precision-derived step when multiplier is missing', () => {
    const meta = mapBitgetInstrument(
      { ...raw, priceMultiplier: null, quantityMultiplier: '' },
      'USDT-FUTURES',
    );
    expect(meta?.tickSize).toBe('0.1'); // pricePrecision=1
    expect(meta?.lotSize).toBe('0.0001'); // quantityPrecision=4
  });

  test('delivery contracts dropped; unknown status treated as suspended (fail-closed)', () => {
    expect(
      mapBitgetInstrument({ ...raw, type: 'delivery' }, 'USDT-FUTURES'),
    ).toBeNull();
    expect(
      mapBitgetInstrument({ ...raw, status: 'limit_open' }, 'USDT-FUTURES')
        ?.status,
    ).toBe('suspended');
  });
});

describe('mapBitgetTicker / OrderBook / FundingRate', () => {
  test('change % computed from open24h; mark/index fields omitted when missing', () => {
    const t = mapBitgetTicker(
      {
        symbol: 'BTCUSDT',
        lastPrice: '110',
        bid1Price: '109.9',
        ask1Price: '110.1',
        openPrice24h: '100',
        volume24h: '1234',
        markPrice: '110.05',
        ts: '1755700000000',
      },
      REF,
    );
    expect(t.change24hPct).toBe('10.00');
    expect(t.markPrice).toBe('110.05');
    expect(t.indexPrice).toBeUndefined();
    expect(t.volume24h).toBe('1234');
    expect(t.turnover24h).toBeUndefined();
    expect(t.openInterest).toBeUndefined();
  });

  test('high/low/open, turnover and open interest stored as raw upstream values', () => {
    const t = mapBitgetTicker(
      {
        symbol: 'BTCUSDT',
        lastPrice: '110',
        bid1Price: '109.9',
        ask1Price: '110.1',
        openPrice24h: '100',
        highPrice24h: '112',
        lowPrice24h: '98',
        volume24h: '1234',
        turnover24h: '135740',
        openInterest: '33715.07',
        indexPrice: '110.02',
        ts: '1755700000000',
      },
      REF,
    );
    expect(t.open24h).toBe('100');
    expect(t.high24h).toBe('112');
    expect(t.low24h).toBe('98');
    // Bitget gives turnover directly (sum of per-trade notionals), not
    // "volume × last price"
    expect(t.turnover24h).toBe('135740');
    expect(t.openInterest).toBe('33715.07');
    expect(t.indexPrice).toBe('110.02');
  });

  test('order book a=asks b=bids; numeric elements normalized to strings', () => {
    const book = mapBitgetOrderBook(
      { a: [[110.1, 2]], b: [['109.9', '3']], ts: '1755700000000' },
      REF,
    );
    expect(book.asks).toEqual([['110.1', '2']]);
    expect(book.bids).toEqual([['109.9', '3']]);
  });

  test('funding rate still usable when current-fund-rate is unavailable (nextFundingTs=0, interval falls back to 8h)', () => {
    const fr = mapBitgetFundingRate('0.0001', undefined, REF);
    expect(fr.rate).toBe('0.0001');
    expect(fr.nextFundingTs).toBe(0);
    expect(fr.intervalHours).toBe(8);
    // Real field names: nextUpdate (ms) / fundingRateInterval (hours)
    const fr2 = mapBitgetFundingRate(
      '0.0001',
      { nextUpdate: '1755720000000', fundingRateInterval: '4' },
      REF,
    );
    expect(fr2.nextFundingTs).toBe(1755720000000);
    expect(fr2.intervalHours).toBe(4);
  });
});

describe('bitget map: candles', () => {
  test('seven-column row → Candle (volume already in base, no conversion)', () => {
    expect(
      mapBitgetCandle([
        '1756180800000',
        '110000',
        '110500',
        '109800',
        '110200',
        '12.34',
        '1360000',
      ]),
    ).toEqual({
      ts: 1756180800000,
      open: '110000',
      high: '110500',
      low: '109800',
      close: '110200',
      volume: '12.34',
    });
  });

  test('rows with missing columns are dropped', () => {
    expect(mapBitgetCandle(['1756180800000', '110000'])).toBeNull();
  });

  test('interval mapping', () => {
    expect(candleIntervalToBitget('4H')).toBe('4H');
    expect(candleIntervalToBitget('1m')).toBe('1m');
  });
});

describe('books incremental local book', () => {
  const snapshot = {
    b: [
      ['100', '1'],
      ['99', '2'],
      ['98', '3'],
    ] as [string, string][],
    a: [
      ['101', '1'],
      ['102', '2'],
    ] as [string, string][],
    seq: 10,
    pseq: 0,
    ts: '1700000000000',
  };

  test('snapshot builds the book → deltas change size / delete level / add level', () => {
    const state = createBitgetBookState();
    expect(applyBitgetBookFrame(state, 'snapshot', snapshot)).toBe('applied');
    expect(bitgetBookTop(state, REF, 3).bids).toEqual([
      ['100', '1'],
      ['99', '2'],
      ['98', '3'],
    ]);

    // Size 0 = delete that level (not "0 resting"); size changes and new
    // levels coexist in the same frame
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [
          ['100', '0'],
          ['99', '5'],
          ['99.5', '7'],
        ],
        a: [['101', '0']],
        seq: 11,
        pseq: 10,
        ts: '1700000000100',
      }),
    ).toBe('applied');
    const book = bitgetBookTop(state, REF, 3);
    expect(book.bids).toEqual([
      ['99.5', '7'],
      ['99', '5'],
      ['98', '3'],
    ]);
    expect(book.asks).toEqual([['102', '2']]);
    expect(book.ts).toBe(1700000000100);
  });

  test('sorts numerically, not lexically ("9" must not sort before "10")', () => {
    const state = createBitgetBookState();
    applyBitgetBookFrame(state, 'snapshot', {
      b: [
        ['9', '1'],
        ['10', '1'],
      ],
      a: [
        ['100', '1'],
        ['9.5', '1'],
      ],
      seq: 1,
      pseq: 0,
      ts: '1',
    });
    const book = bitgetBookTop(state, REF, 2);
    expect(book.bids.map((l) => l[0])).toEqual(['10', '9']);
    expect(book.asks.map((l) => l[0])).toEqual(['9.5', '100']);
  });

  test('a broken sequence reports gap: the caller must resubscribe for a new snapshot, not drop the frame and continue', () => {
    const state = createBitgetBookState();
    applyBitgetBookFrame(state, 'snapshot', snapshot);
    // pseq(99) ≠ local seq(10): frames were missed in between, and the missed
    // one may be exactly a level's delete
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [],
        a: [],
        seq: 100,
        pseq: 99,
        ts: '1',
      }),
    ).toBe('gap');
  });

  test('a delta arriving before the snapshot is also a gap (an empty book must not be read as "the book is empty")', () => {
    const state = createBitgetBookState();
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [['100', '1']],
        a: [],
        seq: 2,
        pseq: 1,
        ts: '1',
      }),
    ).toBe('gap');
  });

  test('snapshot ignores pseq and rebuilds the whole book (no stale levels left)', () => {
    const state = createBitgetBookState();
    applyBitgetBookFrame(state, 'snapshot', snapshot);
    applyBitgetBookFrame(state, 'snapshot', {
      b: [['50', '1']],
      a: [['51', '1']],
      seq: 999,
      pseq: 0,
      ts: '2',
    });
    expect(bitgetBookTop(state, REF, 10).bids).toEqual([['50', '1']]);
  });
});

describe('local book: the first delta after a snapshot is checked by range (audit 2026-09-09 M-B5 / L-B5)', () => {
  const snapshot = {
    b: [['100', '1']] as [string, string][],
    a: [['101', '1']] as [string, string][],
    seq: 10,
    pseq: 0,
    ts: '1700000000000',
  };

  test('first delta with pseq < snapshot seq <= seq: explicitly allowed by the docs, not a gap', () => {
    const state = createBitgetBookState();
    applyBitgetBookFrame(state, 'snapshot', snapshot);
    // "for the first update after receiving the snapshot, the snapshot's seq
    // falls within the update's [pseq, seq] range" — 8 <= 10 <= 12
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [['99', '2']],
        a: [],
        seq: 12,
        pseq: 8,
        ts: '1700000000100',
      }),
    ).toBe('applied');
  });

  test('snapshot seq outside the range is still a gap', () => {
    const state = createBitgetBookState();
    applyBitgetBookFrame(state, 'snapshot', snapshot);
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [],
        a: [],
        seq: 30,
        pseq: 20,
        ts: '1',
      }),
    ).toBe('gap');
  });

  test('from the second delta on, strict equality is restored (the range applies only to the first delta after a snapshot)', () => {
    const state = createBitgetBookState();
    applyBitgetBookFrame(state, 'snapshot', snapshot);
    applyBitgetBookFrame(state, 'update', {
      b: [],
      a: [],
      seq: 12,
      pseq: 8,
      ts: '1',
    });
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [],
        a: [],
        seq: 20,
        pseq: 11, // Local seq is 12; off by one is still a break
        ts: '1',
      }),
    ).toBe('gap');
  });

  test('19-digit sequence numbers compared as bigint: adjacent values round to the same double', () => {
    const state = createBitgetBookState();
    applyBitgetBookFrame(state, 'snapshot', {
      b: [['100', '1']],
      a: [],
      seq: '1304314508780744705',
      pseq: '0',
      ts: '1',
    });
    // First after the snapshot: the range holds
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [],
        a: [],
        seq: '1304314508780744706',
        pseq: '1304314508780744705',
        ts: '1',
      }),
    ).toBe('applied');
    // Strict equality after that: pseq is 1 off from the local seq, and
    // Number() would round both to the same value and miss it
    expect(
      applyBitgetBookFrame(state, 'update', {
        b: [],
        a: [],
        seq: '1304314508780744709',
        pseq: '1304314508780744707',
        ts: '1',
      }),
    ).toBe('gap');
  });
});

/**
 * #1497: instrument ratios → absolute band for plain limit orders. Which
 * "market price" Bitget measures against is not documented precisely, so
 * the tighter of last / mark is taken.
 */
describe('bitgetPriceLimitOf', () => {
  const band = { buy: 0.05, sell: 0.05 };

  test('one reference price: ref × (1 ± ratio), no float noise', () => {
    expect(bitgetPriceLimitOf(band, ['100000', undefined])).toEqual({
      maxBuy: '105000',
      minSell: '95000',
    });
  });

  test('last and mark disagree: the tighter edge on each side', () => {
    // maxBuy from the lower ref, minSell from the higher one
    expect(bitgetPriceLimitOf(band, ['100000', '101000'])).toEqual({
      maxBuy: '105000',
      minSell: '95950',
    });
  });

  test('low-priced perp: plain decimal, never scientific notation', () => {
    const out = bitgetPriceLimitOf({ buy: 0.1, sell: 0.1 }, ['0.00001234']);
    expect(out).toEqual({ maxBuy: '0.000013574', minSell: '0.000011106' });
  });

  test('no usable reference price → no band', () => {
    expect(bitgetPriceLimitOf(band, [undefined, '0', 'abc'])).toEqual({});
  });
});
