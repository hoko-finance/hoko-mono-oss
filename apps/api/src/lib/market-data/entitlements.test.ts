import { describe, expect, test } from 'bun:test';
import { putMarketDataCredentials } from '@hoko/schemas';
import { indexClassFlag, probeEntitlements } from './entitlements';

const massive = putMarketDataCredentials.parse({
  provider: 'massive',
  credentials: { apiKey: 'mAsSiVe2311KeyWXYZ' },
});
const alpaca = putMarketDataCredentials.parse({
  provider: 'alpaca',
  credentials: { keyId: 'PKTEST2311ABCD', secretKey: 'sEcReT2311sEcReT' },
});

/**
 * A fake vendor answering by ticker, recording what was asked. A 403 carries
 * Massive's plan refusal; `'blocked'` is a 403 that isn't one
 */
function vendor(statusOf: Record<string, number | 'throw' | 'blocked'>) {
  const asked: string[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const ticker = decodeURIComponent(
      /\/ticker\/([^/]+)\/prev$/.exec(url)?.[1] ?? '',
    );
    asked.push(ticker);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer mAsSiVe2311KeyWXYZ',
    );
    const s = statusOf[ticker] ?? 500;
    if (s === 'throw') throw new Error('network');
    if (s === 'blocked')
      return new Response('<html>403</html>', { status: 403 });
    return new Response(s === 403 ? '{"status":"NOT_AUTHORIZED"}' : '{}', {
      status: s,
    });
  };
  return { asked, fetchImpl };
}

const spendFree = async () => {};

describe('probeEntitlements (#2311)', () => {
  test("Massive's free plan: indices by ticker (NDX yes, SPX / DJI no), forex yes", async () => {
    // As measured with a free key, 2026-12-15
    const v = vendor({
      'I:SPX': 403,
      'I:NDX': 200,
      'I:DJI': 403,
      'C:EURUSD': 200,
    });
    const spent: number[] = [];
    const out = await probeEntitlements(massive, {
      spend: async () => {
        spent.push(1);
      },
      fetchImpl: v.fetchImpl,
    });
    expect(out).toEqual({
      forex: true,
      // One index included is enough for the class
      index: true,
      tickers: { 'index:SPX': false, 'index:NDX': true, 'index:DJI': false },
    });
    // Indices first; four asks, each one of the key's calls (the key check
    // that answered stocks is the fifth)
    expect(v.asked).toEqual(['I:SPX', 'I:NDX', 'I:DJI', 'C:EURUSD']);
    expect(spent).toHaveLength(4);
  });

  test('a rate limit, a 5xx or a timeout stays unknown — never "not included"', async () => {
    const v = vendor({
      'I:SPX': 429,
      'I:NDX': 'throw',
      'I:DJI': 502,
      'C:EURUSD': 429,
    });
    expect(
      await probeEntitlements(massive, {
        spend: spendFree,
        fetchImpl: v.fetchImpl,
      }),
    ).toEqual({});
  });

  test('a 403 that is not the plan refusal (an edge block) stays unknown too', async () => {
    const v = vendor({
      'I:SPX': 'blocked',
      'I:NDX': 200,
      'I:DJI': 'blocked',
      'C:EURUSD': 'blocked',
    });
    expect(
      await probeEntitlements(massive, {
        spend: spendFree,
        fetchImpl: v.fetchImpl,
      }),
    ).toEqual({ index: true, tickers: { 'index:NDX': true } });
  });

  test('every probed index refused is not the whole class (RUT / VIX / COMP unknown)', async () => {
    const v = vendor({
      'I:SPX': 403,
      'I:NDX': 403,
      'I:DJI': 403,
      'C:EURUSD': 200,
    });
    const out = await probeEntitlements(massive, {
      spend: spendFree,
      fetchImpl: v.fetchImpl,
    });
    expect(out.index).toBeUndefined();
    expect(out.tickers).toEqual({
      'index:SPX': false,
      'index:NDX': false,
      'index:DJI': false,
    });
  });

  test('out of calls: stops, the rest unknown', async () => {
    const v = vendor({ 'I:SPX': 403, 'I:NDX': 200 });
    let left = 1;
    const out = await probeEntitlements(massive, {
      spend: async () => {
        if (left-- <= 0) throw new Error('rate_limited');
      },
      fetchImpl: v.fetchImpl,
    });
    expect(out).toEqual({ tickers: { 'index:SPX': false } });
    expect(v.asked).toEqual(['I:SPX']);
  });

  test('Alpaca: nothing more to ask (its key check answered stocks / ETFs)', async () => {
    const out = await probeEntitlements(alpaca, {
      spend: async () => {
        throw new Error('should not spend');
      },
      fetchImpl: async () => {
        throw new Error('should not call');
      },
    });
    expect(out).toEqual({});
  });
});

describe('indexClassFlag', () => {
  const all = (v: boolean) =>
    Object.fromEntries(
      ['SPX', 'NDX', 'COMP', 'DJI', 'RUT', 'VIX'].map((t) => [`index:${t}`, v]),
    );
  test('any included → included; every offered index refused → not; else unknown', () => {
    expect(indexClassFlag({ 'index:NDX': true })).toBe(true);
    expect(indexClassFlag(all(false))).toBe(false);
    expect(indexClassFlag({ 'index:SPX': false })).toBeUndefined();
    expect(indexClassFlag({})).toBeUndefined();
  });
});
