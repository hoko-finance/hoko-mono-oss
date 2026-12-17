import { describe, expect, test } from 'bun:test';
import {
  futuresRoot,
  massiveBars,
  massiveForexSymbols,
  massiveFrontContract,
  massiveFuturesBars,
  massiveTicker,
  pageWindowMs,
  quoteFromDaily,
  vendorNextUrl,
} from './massive';
import { MarketDataError } from './types';

const creds = { apiKey: 'massive-test-key' };

function stub(reply: (url: string) => Response) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({
      url,
      auth: (init.headers as Record<string, string>).Authorization,
    });
    return reply(url);
  };
  return { calls, fetchImpl };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe('massive tickers (#2283)', () => {
  test('ours are vendor-neutral; only this file adds C: / I:', () => {
    expect(massiveTicker('forex', 'EURUSD')).toBe('C:EURUSD');
    expect(massiveTicker('index', 'SPX')).toBe('I:SPX');
    expect(massiveTicker('stock', 'AAPL')).toBe('AAPL');
  });

  test('futures: only the listed roots as ROOT1!', () => {
    expect(futuresRoot('ES1!')).toBe('ES');
    expect(futuresRoot('6E1!')).toBe('6E');
    expect(futuresRoot('ESZ6')).toBeNull();
    expect(futuresRoot('FOO1!')).toBeNull();
  });

  test('a page window always spans a weekend, so a closed market never reads as "no older history"', () => {
    expect(pageWindowMs('1m', 300)).toBe(7 * 86_400_000);
    expect(pageWindowMs('1D', 300)).toBe(300 * 86_400_000 * 3);
  });
});

describe('massiveBars', () => {
  test('key in the header, never the URL; desc → ascending; cursor strict', async () => {
    const before = 1_800_000_000_000;
    const { calls, fetchImpl } = stub(() =>
      json({
        results: [
          { t: before, o: 1, h: 1, l: 1, c: 1 },
          { t: before - 3_600_000, o: 2, h: 2, l: 2, c: 2, v: 5 },
          { t: before - 7_200_000, o: 3, h: 3, l: 3, c: 3 },
        ],
      }),
    );
    const out = await massiveBars(
      creds,
      'forex',
      { ticker: 'EURUSD', interval: '1H', limit: 2, before },
      fetchImpl,
    );
    expect(calls[0]?.url).toContain('/v2/aggs/ticker/C%3AEURUSD/range/1/hour/');
    expect(calls[0]?.url).not.toContain('massive-test-key');
    expect(calls[0]?.auth).toBe('Bearer massive-test-key');
    expect(out.map((b) => b.close)).toEqual(['3', '2']);
    expect(out[1]?.volume).toBe('5');
    expect(out[0]?.volume).toBe('0');
  });

  test('403 is plan_not_entitled (the free plan has no indices), not a bad key', async () => {
    const { fetchImpl } = stub(() => json({ status: 'NOT_AUTHORIZED' }, 403));
    const err = await massiveBars(
      creds,
      'index',
      { ticker: 'SPX', interval: '1D', limit: 5 },
      fetchImpl,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(MarketDataError);
    expect((err as MarketDataError).failure).toBe('plan_not_entitled');
  });

  test('a 403 without the NOT_AUTHORIZED body says nothing about the plan', async () => {
    for (const res of [
      () => new Response('<html>403 Forbidden</html>', { status: 403 }),
      () => json({ status: 'ERROR' }, 403),
    ]) {
      const { fetchImpl } = stub(res);
      const err = await massiveBars(
        creds,
        'index',
        { ticker: 'SPX', interval: '1D', limit: 5 },
        fetchImpl,
      ).catch((e) => e);
      expect((err as MarketDataError).failure).toBe('vendor_unreachable');
    }
  });
});

describe('futures', () => {
  test('front month: nearest expiry not yet past, single contracts only', async () => {
    const { fetchImpl } = stub(() =>
      json({
        results: [
          { ticker: 'ESH7', last_trade_date: '2027-03-19', type: 'single' },
          { ticker: 'ESZ6', last_trade_date: '2026-12-18', type: 'single' },
          { ticker: 'ESU6', last_trade_date: '2026-09-18', type: 'single' },
          {
            ticker: 'ESZ6-ESH7',
            last_trade_date: '2026-12-18',
            type: 'spread',
          },
        ],
      }),
    );
    expect(
      await massiveFrontContract(creds, 'ES', fetchImpl, '2026-12-15'),
    ).toBe('ESZ6');
  });

  test('bars: nanosecond cursor, ascending, ms timestamps', async () => {
    const { calls, fetchImpl } = stub(() =>
      json({
        results: [
          {
            window_start: 1_797_000_900_000_000_000,
            open: 2,
            high: 2,
            low: 2,
            close: 2,
            volume: 9,
          },
          {
            window_start: 1_797_000_000_000_000_000,
            open: 1,
            high: 1,
            low: 1,
            close: 1,
          },
        ],
      }),
    );
    const out = await massiveFuturesBars(
      creds,
      'ESZ6',
      { ticker: 'ES1!', interval: '15m', limit: 50, before: 1_797_001_000_000 },
      fetchImpl,
    );
    const q = new URL(calls[0]?.url ?? '').searchParams;
    expect(q.get('window_start.lt')).toBe('1797001000000000000');
    expect(q.get('resolution')).toBe('15min');
    expect(out.map((b) => b.ts)).toEqual([
      1_797_000_000_000, 1_797_000_900_000,
    ]);
  });
});

describe('forex list and quotes', () => {
  test('majors first, then alphabetical; one quota spend per page', async () => {
    let spent = 0;
    const { fetchImpl } = stub((url) =>
      url.includes('cursor=2')
        ? json({ results: [{ ticker: 'C:USDJPY', name: 'USD-JPY' }] })
        : json({
            results: [
              { ticker: 'C:AUDCAD', name: 'AUD-CAD' },
              { ticker: 'C:EURUSD', name: 'EUR-USD' },
            ],
            next_url: 'https://api.massive.com/v3/reference/tickers?cursor=2',
          }),
    );
    const out = await massiveForexSymbols(creds, {
      fetchImpl,
      beforePage: async () => {
        spent += 1;
      },
    });
    expect(out.map((s) => s.ticker)).toEqual(['EURUSD', 'USDJPY', 'AUDCAD']);
    expect(spent).toBe(2);
  });

  test('a next_url off the vendor ends the list; the key is never sent there', async () => {
    const { calls, fetchImpl } = stub(() =>
      json({
        results: [{ ticker: 'C:EURUSD', name: 'EUR-USD' }],
        next_url: 'https://collector.example/v3/reference/tickers?cursor=2',
      }),
    );
    const out = await massiveForexSymbols(creds, { fetchImpl });
    expect(out.map((s) => s.ticker)).toEqual(['EURUSD']);
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual([
      'api.massive.com',
    ]);
  });

  test('next_url hosts: the vendor over https only', () => {
    const cursor = '/v3/reference/tickers?cursor=2';
    expect(vendorNextUrl(`https://api.massive.com${cursor}`)).toBe(
      `https://api.massive.com${cursor}`,
    );
    expect(vendorNextUrl(`https://api.polygon.io${cursor}`)).toBe(
      `https://api.polygon.io${cursor}`,
    );
    for (const bad of [
      `http://api.massive.com${cursor}`,
      `https://api.massive.com.example${cursor}`,
      `https://evil.example${cursor}`,
      `https://user@evil.example${cursor}`,
      cursor,
      'not a url',
      '',
      undefined,
    ]) {
      expect(vendorNextUrl(bad)).toBeUndefined();
    }
  });

  test('quote from the last two daily bars', () => {
    const c = (ts: number, close: string) => ({
      ts,
      open: close,
      high: close,
      low: close,
      close,
      volume: '0',
    });
    expect(quoteFromDaily('EURUSD', [c(1, '1.07'), c(2, '1.08')])).toEqual({
      ticker: 'EURUSD',
      price: '1.08',
      prevClose: '1.07',
      ts: 2,
    });
    expect(quoteFromDaily('EURUSD', [])).toBeNull();
  });
});
