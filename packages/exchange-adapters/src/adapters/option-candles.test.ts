import { afterEach, describe, expect, test } from 'bun:test';
import {
  type InstrumentRef,
  OPTION_MARK_CANDLE_EXCHANGES,
  supportsOptionCandlePriceType,
} from '@hoko/schemas';
import { getAdapter } from '../core/registry';
import '../index';
import { deribitChartWindow, mapDeribitChartData } from './deribit/map';
import { DeribitPublicMarketClient } from './deribit/rest';
import { OkxPublicMarketClient } from './okx/rest';

/**
 * Option contracts' own candles (#1369, the pro options "K 线" tab). Upstream
 * shapes as measured 2026-11-04: Deribit `get_tradingview_chart_data` is
 * parallel arrays, inclusive at both ends, no 240 resolution, `no_data`
 * before listing; OKX option candles go through the same endpoints as perps
 * with the option instId.
 */

const H = 3_600_000;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Seen = { path: string; params: URLSearchParams }[];
function stubFetch(handler: (path: string, q: URLSearchParams) => unknown) {
  const seen: Seen = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    seen.push({ path: url.pathname, params: url.searchParams });
    return new Response(
      JSON.stringify(handler(url.pathname, url.searchParams)),
    );
  }) as typeof fetch;
  return seen;
}

describe('Deribit option candles', () => {
  const ref: InstrumentRef = {
    exchange: 'deribit',
    marketType: 'option',
    symbol: 'BTC-27NOV26-80000-C',
  };
  /** Listed at L; hourly bars from there on, flat where nothing traded */
  const L = 1_793_000_000_000 - (1_793_000_000_000 % (4 * H));
  const upstream = (_path: string, q: URLSearchParams) => {
    const start = Number(q.get('start_timestamp'));
    const end = Number(q.get('end_timestamp'));
    const step = q.get('resolution') === '1D' ? 24 * H : H;
    const ticks: number[] = [];
    for (let t = Math.max(start - (start % step), L); t <= end; t += step) {
      if (t >= start) ticks.push(t);
    }
    if (ticks.length === 0) return { result: { status: 'no_data' } };
    return {
      result: {
        status: 'ok',
        ticks,
        open: ticks.map((_, i) => 1 + i),
        high: ticks.map((_, i) => 2 + i),
        low: ticks.map((_, i) => 0.5 + i),
        close: ticks.map((_, i) => 1.5 + i),
        volume: ticks.map(() => 0.1),
      },
    };
  };

  test('hits get_tradingview_chart_data with the Deribit name and resolution', async () => {
    const seen = stubFetch(upstream);
    const before = L + 100 * H;
    const rows = await new DeribitPublicMarketClient().getCandles(
      { ...ref, symbol: 'BTC-05NOV26-80000-C' },
      '1H',
      10,
      { before },
    );
    const q = seen[0]?.params;
    expect(seen[0]?.path).toBe('/api/v2/public/get_tradingview_chart_data');
    // Leading zero of the day dropped, as in every other Deribit call
    expect(q?.get('instrument_name')).toBe('BTC-5NOV26-80000-C');
    expect(q?.get('resolution')).toBe('60');
    // Inclusive upstream end → before − 1 so `before` itself never comes back
    expect(q?.get('end_timestamp')).toBe(String(before - 1));
    expect(rows.map((r) => r.ts)).toEqual(
      Array.from({ length: 10 }, (_, i) => before - (10 - i) * H),
    );
    expect(rows.every((r) => r.ts < before)).toBe(true);
  });

  test('4H is fetched as 60 and merged into UTC-aligned buckets', async () => {
    const seen = stubFetch(upstream);
    const before = L + 40 * H;
    const rows = await new DeribitPublicMarketClient().getCandles(
      ref,
      '4H',
      3,
      { before },
    );
    expect(seen[0]?.params.get('resolution')).toBe('60');
    expect(rows.map((r) => r.ts)).toEqual([
      before - 12 * H,
      before - 8 * H,
      before - 4 * H,
    ]);
    // Bucket = first open, max high, min low, last close, summed volume;
    // the aligned window starts one bucket earlier (hourly bars 0–3, trimmed
    // away), so this bucket holds hourly bars 4–7
    expect(rows[0]).toEqual({
      ts: before - 12 * H,
      open: '5',
      high: '9',
      low: '4.5',
      close: '8.5',
      volume: '0.4',
    });
  });

  test('a window wholly before listing is an empty page (= reached the start)', async () => {
    stubFetch(upstream);
    const rows = await new DeribitPublicMarketClient().getCandles(
      ref,
      '1H',
      300,
      { before: L },
    );
    expect(rows).toEqual([]);
  });

  test('the window start of a grouped interval is bucket aligned', () => {
    const now = L + 4 * H + 37 * 60_000;
    const w = deribitChartWindow('4H', 5, undefined, now);
    expect(w.end).toBe(now);
    expect(w.start % (4 * H)).toBe(0);
    expect(w.start).toBeLessThanOrEqual(now - 5 * 4 * H);
  });

  test('mapping drops rows at or after before and short parallel arrays', () => {
    const rows = mapDeribitChartData(
      {
        status: 'ok',
        ticks: [L, L + H, L + 2 * H],
        open: [1, 1, 1],
        high: [1, 1, 1],
        low: [1, 1, 1],
        close: [1, 1],
        volume: [0, 0, 0],
      },
      '1H',
      L + 2 * H,
    );
    expect(rows.map((r) => r.ts)).toEqual([L, L + H]);
  });
});

describe('OKX option candles', () => {
  const ref: InstrumentRef = {
    exchange: 'okx',
    marketType: 'option',
    symbol: 'BTC-27NOV26-80000-C',
  };
  const T = 1_793_000_000_000;

  test('trade price: option instId, base volume from volCcy', async () => {
    const seen = stubFetch(() => ({
      code: '0',
      msg: '',
      // [ts, o, h, l, c, vol (contracts), volCcy (BTC), volCcyQuote, confirm]
      data: [
        [String(T), '0.01', '0.02', '0.005', '0.015', '100', '1', '0', '1'],
      ],
    }));
    const [row] = await new OkxPublicMarketClient().getCandles(ref, '1H', 300);
    expect(seen[0]?.path).toBe('/api/v5/market/candles');
    expect(seen[0]?.params.get('instId')).toBe('BTC-USD-261127-80000-C');
    expect(row?.volume).toBe('1');
  });

  test('mark price: mark-price-candles with the option instId (USD-margined family too)', async () => {
    const seen = stubFetch(() => ({
      code: '0',
      msg: '',
      data: [[String(T), '0.01', '0.02', '0.005', '0.015', '1']],
    }));
    const [row] = await new OkxPublicMarketClient().getReferenceCandles(
      'mark',
      { ...ref, symbol: 'BTC_USDC-27NOV26-80000-P' },
      '1H',
      100,
    );
    expect(seen[0]?.path).toBe('/api/v5/market/mark-price-candles');
    expect(seen[0]?.params.get('instId')).toBe('BTC-USD_UM-261127-80000-P');
    expect(row?.volume).toBe('0');
  });
});

describe('option mark-candle table matches the adapters', () => {
  test.each([...OPTION_MARK_CANDLE_EXCHANGES])(
    '%s implements getReferenceCandles',
    (ex) => {
      const client = getAdapter(ex).createPublicClient();
      expect(typeof client.getReferenceCandles).toBe('function');
    },
  );
  test('Deribit charts trade price only', () => {
    expect(supportsOptionCandlePriceType('deribit', 'mark')).toBe(false);
    expect(supportsOptionCandlePriceType('deribit', 'last')).toBe(true);
    expect(
      typeof getAdapter('deribit').createPublicClient().getReferenceCandles,
    ).toBe('undefined');
  });
});
