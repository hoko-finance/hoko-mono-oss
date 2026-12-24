import { afterEach, describe, expect, test } from 'bun:test';
import {
  binanceTurnover,
  fetchVenueTurnover,
  hyperliquidDexes,
  hyperliquidTurnover,
} from './venue-turnover';

// Shapes cut from the venues' real answers, 2026-12-24
const PERPS = [
  { symbol: 'BTCUSDT', quoteVolume: '10135580366.36' },
  { symbol: 'BTCUSDC', quoteVolume: '2182939067.4' },
  { symbol: 'BTCU', quoteVolume: '15297476' },
  { symbol: 'ETHBTC', quoteVolume: '76.2' },
  { symbol: 'DEADUSDT', quoteVolume: '0' },
];
const SPOT = [{ symbol: 'BTCUSDT', quoteVolume: '998022344.77' }];
const HL = [
  { universe: [{ name: 'BTC' }, { name: 'OLD', isDelisted: true }] },
  [{ dayNtlVlm: '2023848766.4' }, { dayNtlVlm: '0.0' }],
];
const HL_XYZ = [
  { universe: [{ name: 'xyz:AAPL' }] },
  [{ dayNtlVlm: '287623360.7' }],
];

describe('parsers', () => {
  test('Binance: dollar quotes only, perps under Vela’s `.P`, nothing for a zero', () => {
    expect(binanceTurnover(PERPS, '.P')).toEqual({
      'BTCUSDT.P': 10135580366.36,
      'BTCUSDC.P': 2182939067.4,
      'BTCU.P': 15297476,
    });
    expect(binanceTurnover({ code: -1003 }, '')).toEqual({});
  });

  test('Hyperliquid: names and contexts pair by index', () => {
    expect(hyperliquidTurnover(HL)).toEqual({ BTC: 2023848766.4 });
    expect(hyperliquidTurnover([{ universe: [] }])).toEqual({});
    expect(hyperliquidTurnover(null)).toEqual({});
  });

  test('the dexes to ask come from the listed tickers', () => {
    expect(hyperliquidDexes(['BTC', 'ETH', 'xyz:AAPL', 'xyz:TSLA'])).toEqual([
      '',
      'xyz',
    ]);
  });
});

describe('fetchVenueTurnover', () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });
  const stub = (answer: (url: string, body: string) => unknown) => {
    globalThis.fetch = Object.assign(
      async (url: string, init?: RequestInit) => {
        const a = answer(url, String(init?.body ?? ''));
        return a === undefined
          ? new Response('no', { status: 451 })
          : Response.json(a);
      },
      { preconnect: real.preconnect },
    ) as unknown as typeof fetch;
  };
  const signal = new AbortController().signal;

  test('Binance: spot and perp of the same symbol stay apart', async () => {
    stub((url) => (url.includes('/fapi/') ? PERPS : SPOT));
    expect(await fetchVenueTurnover('binance', [], signal)).toMatchObject({
      'BTCUSDT.P': 10135580366.36,
      BTCUSDT: 998022344.77,
    });
  });

  test('one market failing keeps the other; all failing is an error', async () => {
    stub((url) => (url.includes('/fapi/') ? undefined : SPOT));
    expect(await fetchVenueTurnover('binance', [], signal)).toEqual({
      BTCUSDT: 998022344.77,
    });
    stub(() => undefined);
    await expect(fetchVenueTurnover('binance', [], signal)).rejects.toThrow(
      '451',
    );
  });

  test('Hyperliquid: one request per dex', async () => {
    const bodies: string[] = [];
    stub((_url, body) => {
      bodies.push(body);
      return JSON.parse(body).dex === 'xyz' ? HL_XYZ : HL;
    });
    expect(
      await fetchVenueTurnover('hyperliquid', ['BTC', 'xyz:AAPL'], signal),
    ).toEqual({ BTC: 2023848766.4, 'xyz:AAPL': 287623360.7 });
    expect(bodies).toHaveLength(2);
  });

  test('a venue without a source answers nothing', async () => {
    expect(await fetchVenueTurnover('okx', [], signal)).toEqual({});
  });
});
