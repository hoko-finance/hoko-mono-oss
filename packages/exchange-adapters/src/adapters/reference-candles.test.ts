import { afterEach, describe, expect, test } from 'bun:test';
import {
  exchangeId,
  type InstrumentRef,
  supportsCandlePriceType,
} from '@hoko/schemas';
import { getAdapter } from '../core/registry';
import '../index';
import { BitgetPublicMarketClient } from './bitget/rest';
import { mapOkxReferenceCandle } from './okx/map';
import { OkxPublicMarketClient } from './okx/rest';

/**
 * Mark-price / index-price candles (#1054). Upstream row shapes and params
 * are simulated per testing on 2026-10-16 (conclusions in PR #1071 /
 * #1072); this locks in four easy-to-get-wrong things: the right endpoint,
 * OKX index price using the index instId, its confirm column not being read
 * as volume, and Bitget's last-price request not changing shape because type
 * was added.
 */

const M15 = 15 * 60_000;
const T0 = 1_780_000_000_000 - (1_780_000_000_000 % M15);
const SERIES = Array.from({ length: 400 }, (_, i) => T0 + i * M15);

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

describe('OKX getReferenceCandles', () => {
  const ref: InstrumentRef = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  };
  /** Tested: [ts, o, h, l, c, confirm], newest first, after excludes that ts */
  const upstream = (_path: string, q: URLSearchParams) => {
    const after = Number(q.get('after') ?? Number.POSITIVE_INFINITY);
    const limit = Number(q.get('limit'));
    const data = SERIES.filter((t) => t < after)
      .slice(-limit)
      .reverse()
      .map((t) => [String(t), '1', '2', '0.5', '1.5', '1']);
    return { code: '0', msg: '', data };
  };

  test('recent range uses mark-price-candles, history uses history-mark-price-candles with after=before', async () => {
    const seen = stubFetch(upstream);
    const c = new OkxPublicMarketClient();
    await c.getReferenceCandles('mark', ref, '15m', 5);
    const before = SERIES[200] as number;
    const page = await c.getReferenceCandles('mark', ref, '15m', 5, { before });
    expect(seen.map((s) => s.path)).toEqual([
      '/api/v5/market/mark-price-candles',
      '/api/v5/market/history-mark-price-candles',
    ]);
    expect(seen[0]?.params.has('after')).toBe(false);
    expect(seen[1]?.params.get('after')).toBe(String(before));
    expect(seen[1]?.params.get('instId')).toBe('BTC-USDT-SWAP');
    expect(page.map((k) => k.ts)).toEqual(SERIES.slice(195, 200));
  });

  test('index price uses the index instId of the instrument (BTC-USDT-PERP → BTC-USDT), two endpoints', async () => {
    const seen = stubFetch(upstream);
    const c = new OkxPublicMarketClient();
    await c.getReferenceCandles('index', ref, '15m', 5);
    await c.getReferenceCandles('index', ref, '15m', 5, {
      before: SERIES[200] as number,
    });
    expect(seen.map((s) => s.path)).toEqual([
      '/api/v5/market/index-candles',
      '/api/v5/market/history-index-candles',
    ]);
    for (const s of seen) expect(s.params.get('instId')).toBe('BTC-USDT');
  });

  test('single page capped at 100 per the docs: asking for 300 returns 100 (a short page is not the end)', async () => {
    const seen = stubFetch(upstream);
    const page = await new OkxPublicMarketClient().getReferenceCandles(
      'mark',
      ref,
      '15m',
      300,
    );
    expect(seen[0]?.params.get('limit')).toBe('100');
    expect(page.map((k) => k.ts)).toEqual(SERIES.slice(-100));
  });

  test('column 6 is confirm, not volume: volume is always 0', async () => {
    stubFetch(upstream);
    const page = await new OkxPublicMarketClient().getReferenceCandles(
      'mark',
      ref,
      '15m',
      3,
    );
    expect(page.map((k) => k.volume)).toEqual(['0', '0', '0']);
    expect(page[0]).toMatchObject({
      open: '1',
      high: '2',
      low: '0.5',
      close: '1.5',
    });
  });

  test('rows without a price are dropped', () => {
    expect(mapOkxReferenceCandle(['1', '1', '', '1', '1', '0'])).toBeNull();
  });
});

describe('Bitget getReferenceCandles', () => {
  const ref: InstrumentRef = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  };
  const upstream = () => ({
    code: '00000',
    msg: 'success',
    data: SERIES.slice(-3).map((t) => [
      String(t),
      '1',
      '2',
      '0.5',
      '1.5',
      '0',
      '0',
    ]),
  });

  test('both endpoints carry type=mark; other params same as the trade-price request', async () => {
    const seen = stubFetch(upstream);
    const c = new BitgetPublicMarketClient();
    await c.getReferenceCandles('mark', ref, '15m', 50);
    const before = SERIES[200] as number;
    await c.getReferenceCandles('mark', ref, '15m', 50, { before });
    expect(seen.map((s) => s.path)).toEqual([
      '/api/v3/market/candles',
      '/api/v3/market/history-candles',
    ]);
    for (const s of seen) expect(s.params.get('type')).toBe('mark');
    expect(seen[1]?.params.get('endTime')).toBe(String(before - 1 + M15));
  });

  test('both index-price endpoints carry type=index', async () => {
    const seen = stubFetch(upstream);
    const c = new BitgetPublicMarketClient();
    await c.getReferenceCandles('index', ref, '15m', 50);
    await c.getReferenceCandles('index', ref, '15m', 50, {
      before: SERIES[200] as number,
    });
    expect(seen.map((s) => s.params.get('type'))).toEqual(['index', 'index']);
  });

  test('trade-price requests carry no type (byte-for-byte as before #1054)', async () => {
    const seen = stubFetch(upstream);
    const c = new BitgetPublicMarketClient();
    await c.getCandles(ref, '15m', 50);
    await c.getCandles(ref, '15m', 50, { before: SERIES[200] as number });
    for (const s of seen) expect(s.params.has('type')).toBe(false);
  });
});

describe('the exchange list for mark/index price candles matches the adapter implementations', () => {
  test.each(exchangeId.options)('%s', (ex) => {
    let client: { getReferenceCandles?: unknown };
    try {
      client = getAdapter(ex).createPublicClient();
    } catch {
      // Exchanges without a registered adapter must not be on the list either
      expect(supportsCandlePriceType(ex, 'mark')).toBe(false);
      return;
    }
    const has = typeof client.getReferenceCandles === 'function';
    expect(has).toBe(supportsCandlePriceType(ex, 'mark'));
    expect(has).toBe(supportsCandlePriceType(ex, 'index'));
    expect(supportsCandlePriceType(ex, 'last')).toBe(true);
  });
});
