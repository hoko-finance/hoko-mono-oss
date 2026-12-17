import { describe, expect, test } from 'bun:test';
import {
  alpacaBars,
  alpacaQuotes,
  alpacaSymbols,
  looksLikeFund,
} from './alpaca';
import { MarketDataError } from './types';

const creds = { keyId: 'PKTESTKEYID0000', secretKey: 'test-secret-value' };

/** Records each URL and answers from `reply` */
function stub(reply: (url: string) => Response) {
  const urls: string[] = [];
  const fetchImpl = async (url: string) => {
    urls.push(url);
    return reply(url);
  };
  return { urls, fetchImpl };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe('looksLikeFund (#2283)', () => {
  // Names as Alpaca's asset list gives them (2026-12-15)
  test.each([
    ['State Street SPDR S&P 500 ETF Trust', true],
    ['Invesco QQQ Trust, Series 1', true],
    ['ProShares UltraPro QQQ', true],
    ['SPDR Gold Trust, SPDR Gold Shares', true],
    ['iShares Silver Trust', true],
    ['United States Oil Fund, LP', true],
    ['Apple Inc. Common Stock', false],
    ['BERKSHIRE HATHAWAY Class B', false],
    ['JPMorgan Chase & Co.', false],
    ['Invesco LTD', false],
    ['The Charles Schwab Corporation', false],
    // A REIT is a trust, not a fund
    ['Federal Realty Investment Trust', false],
  ])('%s → %p', (name, fund) => {
    expect(looksLikeFund(name)).toBe(fund);
  });
});

describe('alpacaSymbols', () => {
  test('maps exchanges to TradingView prefixes, drops OTC, splits funds', async () => {
    const { fetchImpl } = stub(() =>
      json([
        {
          symbol: 'AAPL',
          name: 'Apple Inc. Common Stock',
          exchange: 'NASDAQ',
          status: 'active',
          tradable: true,
        },
        {
          symbol: 'SPY',
          name: 'SPDR S&P 500 ETF Trust',
          exchange: 'ARCA',
          status: 'active',
          tradable: true,
        },
        {
          symbol: 'ARKK',
          name: 'ARK Innovation ETF',
          exchange: 'BATS',
          status: 'active',
          tradable: true,
        },
        {
          symbol: 'XYZOTC',
          name: 'Pink Co',
          exchange: 'OTC',
          status: 'active',
          tradable: true,
        },
      ]),
    );
    expect(await alpacaSymbols(creds, fetchImpl)).toEqual([
      {
        ticker: 'AAPL',
        description: 'Apple Inc. Common Stock',
        type: 'stock',
        prefix: 'NASDAQ',
      },
      {
        ticker: 'SPY',
        description: 'SPDR S&P 500 ETF Trust',
        type: 'etf',
        prefix: 'AMEX',
      },
      {
        ticker: 'ARKK',
        description: 'ARK Innovation ETF',
        type: 'etf',
        prefix: 'CBOE',
      },
    ]);
  });

  test('a paper-host 401 moves on to the live host; any other failure stops', async () => {
    const live = stub((url) =>
      url.includes('paper-api') ? json({}, 401) : json([]),
    );
    expect(await alpacaSymbols(creds, live.fetchImpl)).toEqual([]);
    expect(live.urls).toHaveLength(2);

    const down = stub(() => json({}, 503));
    await expect(alpacaSymbols(creds, down.fetchImpl)).rejects.toThrow(
      MarketDataError,
    );
    expect(down.urls).toHaveLength(1);
  });
});

describe('alpacaBars', () => {
  const bars = [
    { t: '2026-12-15T05:30:00Z', o: 2, h: 3, l: 1, c: 2.5, v: 10 },
    { t: '2026-12-15T05:25:00Z', o: 1, h: 2, l: 0.5, c: 1.5, v: 20 },
  ];

  test('newest page: no `end` (the free plan refuses one in the last 15 min), desc → ascending', async () => {
    const { urls, fetchImpl } = stub(() => json({ bars }));
    const out = await alpacaBars(
      creds,
      { ticker: 'AAPL', interval: '5m', limit: 300 },
      fetchImpl,
    );
    const q = new URL(urls[0] ?? '').searchParams;
    expect(q.get('end')).toBeNull();
    expect(q.get('timeframe')).toBe('5Min');
    expect(q.get('sort')).toBe('desc');
    expect(q.get('feed')).toBeNull();
    expect(out.map((b) => b.close)).toEqual(['1.5', '2.5']);
  });

  test('an old cursor sends end = before − 1ms; a recent one sends none and filters', async () => {
    const now = Date.parse('2026-12-15T06:00:00Z');
    const old = stub(() => json({ bars: [] }));
    await alpacaBars(
      creds,
      { ticker: 'AAPL', interval: '5m', limit: 300, before: now - 3_600_000 },
      old.fetchImpl,
      now,
    );
    expect(new URL(old.urls[0] ?? '').searchParams.get('end')).toBe(
      new Date(now - 3_600_000 - 1).toISOString(),
    );

    const recent = stub(() => json({ bars }));
    // Ten minutes before "now": inside the window the free plan refuses
    const before = Date.parse('2026-12-15T05:30:00Z');
    const out = await alpacaBars(
      creds,
      { ticker: 'AAPL', interval: '5m', limit: 300, before },
      recent.fetchImpl,
      before + 10 * 60_000,
    );
    expect(new URL(recent.urls[0] ?? '').searchParams.get('end')).toBeNull();
    expect(out.every((b) => b.ts < before)).toBe(true);
  });
});

describe('alpacaQuotes', () => {
  test('IEX last trade and the previous daily close; tickers without a trade are left out', async () => {
    const { urls, fetchImpl } = stub(() =>
      json({
        AAPL: {
          latestTrade: { p: 332.58, t: '2026-12-14T20:59:59Z' },
          prevDailyBar: { c: 338.5 },
        },
        NOPE: null,
      }),
    );
    expect(await alpacaQuotes(creds, ['AAPL', 'NOPE'], fetchImpl)).toEqual([
      {
        ticker: 'AAPL',
        price: '332.58',
        prevClose: '338.5',
        ts: Date.parse('2026-12-14T20:59:59Z'),
      },
    ]);
    expect(new URL(urls[0] ?? '').searchParams.get('feed')).toBe('iex');
  });
});
