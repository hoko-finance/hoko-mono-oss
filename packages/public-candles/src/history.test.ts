import { describe, expect, test } from 'bun:test';
import { type DirectHistoryArgs, directHistoryRequest } from './history';

const base: DirectHistoryArgs = {
  exchange: 'okx',
  simulated: false,
  symbol: 'BTC-USDT-PERP',
  interval: '1H',
  priceType: 'last',
  before: 1_780_000_000_000,
  limit: 300,
};

describe('directHistoryRequest: who can be fetched from the browser', () => {
  test('OKX live: no headers', () => {
    const r = directHistoryRequest(base);
    expect(
      r?.url.startsWith('https://www.okx.com/api/v5/market/history-candles?'),
    ).toBe(true);
    expect(r?.headers).toEqual({});
  });

  test('OKX demo: the same URL plus x-simulated-trading', () => {
    const live = directHistoryRequest(base);
    const demo = directHistoryRequest({ ...base, simulated: true });
    expect(demo?.url).toBe(live?.url as string);
    expect(demo?.headers).toEqual({ 'x-simulated-trading': '1' });
  });

  test('OKX index price asks by the index pair, mark by the contract', () => {
    const idx = new URL(
      directHistoryRequest({ ...base, priceType: 'index' })?.url ?? '',
    );
    const mark = new URL(
      directHistoryRequest({ ...base, priceType: 'mark' })?.url ?? '',
    );
    expect(idx.pathname).toBe('/api/v5/market/history-index-candles');
    expect(idx.searchParams.get('instId')).toBe('BTC-USDT');
    expect(idx.searchParams.get('limit')).toBe('100');
    expect(mark.pathname).toBe('/api/v5/market/history-mark-price-candles');
    expect(mark.searchParams.get('instId')).toBe('BTC-USDT-SWAP');
  });

  test('Bitget live: history-candles, USDC perps as BASE+PERP', () => {
    const r = directHistoryRequest({
      ...base,
      exchange: 'bitget',
      symbol: 'BTC-USDC-PERP',
    });
    const u = new URL(r?.url ?? '');
    expect(u.origin + u.pathname).toBe(
      'https://api.bitget.com/api/v3/market/history-candles',
    );
    expect(u.searchParams.get('symbol')).toBe('BTCPERP');
    expect(u.searchParams.get('category')).toBe('USDC-FUTURES');
    expect(u.searchParams.get('limit')).toBe('100');
    expect(r?.headers).toEqual({});
  });

  test('Bitget demo: none (its paptrading preflight is refused)', () => {
    expect(
      directHistoryRequest({ ...base, exchange: 'bitget', simulated: true }),
    ).toBeNull();
  });

  test('other exchanges: none', () => {
    for (const exchange of ['deribit', 'hyperliquid', 'binance'])
      expect(directHistoryRequest({ ...base, exchange })).toBeNull();
  });
});

describe('parse', () => {
  test('an error envelope throws (the caller falls back to the api)', () => {
    const okx = directHistoryRequest(base);
    expect(() =>
      okx?.parse({ code: '50011', msg: 'Too Many Requests' }),
    ).toThrow();
    expect(() => okx?.parse(null)).toThrow();
    const bg = directHistoryRequest({ ...base, exchange: 'bitget' });
    expect(() => bg?.parse({ code: '429', msg: 'too many' })).toThrow();
  });

  test('OKX rows come back ascending', () => {
    const r = directHistoryRequest(base);
    const out = r?.parse({
      code: '0',
      data: [
        ['3', '1', '1', '1', '1', '9', '0.09', '1', '1'],
        ['2', '1', '1', '1', '1', '9', '0.09', '1', '1'],
      ],
    });
    expect(out?.map((k) => k.ts)).toEqual([2, 3]);
  });
});
