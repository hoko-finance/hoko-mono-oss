import { describe, expect, test } from 'bun:test';
import { FUTURES, INDICES } from './massive';
import { MarketDataError } from './types';
import {
  barPrice,
  localMidnight,
  toCandles,
  type YahooChartRow,
  type YahooClient,
  yahooBars,
  yahooFailure,
  yahooPlan,
  yahooSearch,
  yahooSymbol,
} from './yahoo';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const row = (iso: string, o: number, c = o, v = 1): YahooChartRow => ({
  date: new Date(iso),
  open: o,
  high: Math.max(o, c),
  low: Math.min(o, c),
  close: c,
  volume: v,
});

/** A client answering one chart, recording what it was asked */
function fakeChart(rows: YahooChartRow[], zone = 'America/New_York') {
  const asked: Parameters<YahooClient['chart']>[] = [];
  const client: YahooClient = {
    chart: async (...args) => {
      asked.push(args);
      return { meta: { exchangeTimezoneName: zone }, quotes: rows };
    },
    quote: async () => [],
    search: async () => [],
  };
  return { client, asked };
}

describe('yahooSymbol: our tickers → Yahoo (measured 2026-12-15)', () => {
  test('every offered index and future has a Yahoo symbol', () => {
    for (const i of INDICES) {
      expect(yahooSymbol('index', i.ticker)).not.toBeNull();
    }
    for (const f of FUTURES) {
      expect(yahooSymbol('futures', `${f.root}1!`)).toBe(`${f.root}=F`);
    }
  });

  test('indices, forex, share classes', () => {
    expect(yahooSymbol('index', 'SPX')).toBe('^GSPC');
    expect(yahooSymbol('index', 'COMP')).toBe('^IXIC');
    expect(yahooSymbol('forex', 'EURUSD')).toBe('EURUSD=X');
    // Off the list but a pair: Massive-era windows keep working
    expect(yahooSymbol('forex', 'EURSEK')).toBe('EURSEK=X');
    expect(yahooSymbol('stock', 'BRK.B')).toBe('BRK-B');
    // Not offered: metals are futures there, unknown roots aren't ours
    expect(yahooSymbol('forex', 'XAUUSD')).toBeNull();
    expect(yahooSymbol('futures', 'ZZ1!')).toBeNull();
    expect(yahooSymbol('index', 'NOPE')).toBeNull();
  });
});

describe('toCandles', () => {
  test('nulls dropped, the newest row (stamped "now") joins its minute', () => {
    const out = toCandles(
      [
        row('2026-12-15T13:37:00Z', 10, 11),
        { ...row('2026-12-15T13:38:00Z', 0), open: null, close: null },
        row('2026-12-15T13:39:00Z', 12, 13),
        row('2026-12-15T13:39:45Z', 13, 14),
      ],
      { ms: MIN },
    );
    expect(out.map((c) => [c.ts, c.open, c.close, c.volume])).toEqual([
      [Date.parse('2026-12-15T13:37:00Z'), '10', '11', '1'],
      [Date.parse('2026-12-15T13:39:00Z'), '12', '14', '2'],
    ]);
  });

  test('half-hour rows of a US stock become hours on the hour', () => {
    const out = toCandles(
      [
        row('2026-12-14T14:30:00Z', 100, 101),
        row('2026-12-14T15:00:00Z', 101, 99),
        row('2026-12-14T15:30:00Z', 99, 102),
      ],
      { ms: HOUR },
    );
    expect(
      out.map((c) => [
        new Date(c.ts).toISOString(),
        c.open,
        c.high,
        c.low,
        c.close,
      ]),
    ).toEqual([
      ['2026-12-14T14:00:00.000Z', '100', '101', '100', '101'],
      ['2026-12-14T15:00:00.000Z', '101', '102', '99', '102'],
    ]);
  });

  test("daily rows land on the exchange's local midnight", () => {
    // A US stock's day is stamped at the open: midnight New York, like Alpaca
    const ny = toCandles([row('2026-12-14T14:30:00Z', 1)], {
      zone: 'America/New_York',
    });
    expect(new Date(ny[0]?.ts ?? 0).toISOString()).toBe(
      '2026-12-14T05:00:00.000Z',
    );
    // Summer time: four hours behind
    expect(
      new Date(
        localMidnight('America/New_York', Date.parse('2026-07-14T13:30:00Z')),
      ).toISOString(),
    ).toBe('2026-07-14T04:00:00.000Z');
    // Forex: London midnight in winter is UTC midnight
    const fx = toCandles([row('2026-12-15T00:00:00Z', 1)], {
      zone: 'Europe/London',
    });
    expect(new Date(fx[0]?.ts ?? 0).toISOString()).toBe(
      '2026-12-15T00:00:00.000Z',
    );
  });
});

describe('barPrice', () => {
  test('float32 rows back to the quoted price', () => {
    expect(barPrice(354.04998779296875)).toBe('354.05');
    expect(barPrice(1.0738831758499146)).toBe('1.073883');
    expect(barPrice(7089.5)).toBe('7089.5');
    expect(barPrice(123456.5)).toBe('123456.5');
  });
});

describe('yahooPlan', () => {
  test("hours: futures / forex from Yahoo's hours, stocks from half hours", () => {
    expect(yahooPlan('futures', '1H').yahoo).toBe('60m');
    expect(yahooPlan('forex', '4H').yahoo).toBe('60m');
    expect(yahooPlan('stock', '1H').yahoo).toBe('30m');
    expect(yahooPlan('index', '4H').yahoo).toBe('30m');
    expect(yahooPlan('stock', '1m').reachMs).toBeLessThan(30 * DAY);
  });
});

describe('yahooBars', () => {
  const now = Date.parse('2026-12-15T14:00:00Z');

  test('a page older than Yahoo keeps is the start of history, asked of no one', async () => {
    const { client, asked } = fakeChart([]);
    const out = await yahooBars(
      'stock',
      { ticker: 'AAPL', interval: '1m', limit: 300, before: now - 40 * DAY },
      client,
      now,
    );
    expect(out).toEqual([]);
    expect(asked).toHaveLength(0);
  });

  test('the window never starts before what Yahoo serves', async () => {
    const { client, asked } = fakeChart([]);
    await yahooBars(
      'stock',
      { ticker: 'AAPL', interval: '1m', limit: 300, before: now - 25 * DAY },
      client,
      now,
    );
    const q = asked[0]?.[1];
    expect(q?.period1.getTime()).toBeGreaterThanOrEqual(now - 29 * DAY);
    expect(q?.interval).toBe('1m');
    expect(q?.includePrePost).toBe(true);
  });

  test('a bucket the window cut into is dropped; the next page asks for it whole', async () => {
    // 1H of a future from 60m rows; the window starts mid-bucket for 4H
    const { client } = fakeChart(
      [
        row('2026-12-15T09:00:00Z', 1),
        row('2026-12-15T10:00:00Z', 2),
        row('2026-12-15T11:00:00Z', 3),
        row('2026-12-15T12:00:00Z', 4),
        row('2026-12-15T13:00:00Z', 5),
      ],
      'America/New_York',
    );
    const out = await yahooBars(
      'futures',
      { ticker: 'ES1!', interval: '4H', limit: 1 },
      client,
      now,
    );
    // Asked one bar: the newest 4H bucket (12:00), the rows of 08:00 cut off
    expect(out.map((c) => new Date(c.ts).toISOString())).toEqual([
      '2026-12-15T12:00:00.000Z',
    ]);
    expect(out[0]?.close).toBe('5');
  });

  test('a ticker we do not offer is not_found without a call', async () => {
    const { client, asked } = fakeChart([]);
    await expect(
      yahooBars(
        'index',
        { ticker: 'NOPE', interval: '1D', limit: 10 },
        client,
        now,
      ),
    ).rejects.toMatchObject({ failure: 'not_found' });
    expect(asked).toHaveLength(0);
  });
});

describe('yahooFailure', () => {
  test("the library's errors, as ours — never the plan's answer", () => {
    expect(yahooFailure(new Error('Too Many Requests')).failure).toBe(
      'rate_limited',
    );
    expect(yahooFailure(new Error('Edge: Too Many Requests')).failure).toBe(
      'rate_limited',
    );
    expect(
      yahooFailure(new Error('No data found, symbol may be delisted')).failure,
    ).toBe('not_found');
    expect(yahooFailure(new TypeError('fetch failed')).failure).toBe(
      'vendor_unreachable',
    );
    const ours = new MarketDataError('not_found', 'x');
    expect(yahooFailure(ours)).toBe(ours);
  });
});

describe('yahooSearch', () => {
  test('US listings of the class only, tickers back in our spelling', async () => {
    const client: YahooClient = {
      chart: async () => ({ meta: {}, quotes: [] }),
      quote: async () => [],
      search: async () => [
        {
          symbol: 'AAPL',
          quoteType: 'EQUITY',
          exchange: 'NMS',
          longname: 'Apple Inc.',
        },
        { symbol: 'SAAPL=F', quoteType: 'FUTURE', exchange: 'CME' },
        { symbol: 'APC.F', quoteType: 'EQUITY', exchange: 'FRA' },
        {
          symbol: 'BRK-B',
          quoteType: 'EQUITY',
          exchange: 'NYQ',
          shortname: 'Berkshire',
        },
        { symbol: 'QQQ', quoteType: 'ETF', exchange: 'NGM' },
      ],
    };
    expect(await yahooSearch('stock', 'a', client)).toEqual([
      {
        ticker: 'AAPL',
        description: 'Apple Inc.',
        type: 'stock',
        prefix: 'NASDAQ',
      },
      {
        ticker: 'BRK.B',
        description: 'Berkshire',
        type: 'stock',
        prefix: 'NYSE',
      },
    ]);
    expect(
      (await yahooSearch('etf', 'q', client)).map((r) => r.ticker),
    ).toEqual(['QQQ']);
  });
});
