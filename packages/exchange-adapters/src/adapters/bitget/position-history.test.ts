import { describe, expect, test } from 'bun:test';
import { ExchangeUnavailableError } from '../../core/errors';
import {
  type BitgetPositionHistoryRaw,
  BitgetPrivateTradingClient,
  mapBitgetPositionHistory,
} from './rest-private';

/**
 * Rows verbatim from `GET /api/v3/position/history-position` on demo
 * account c69e80be (2026-10-28, hedge mode).
 */
const CROSS_ETH: BitgetPositionHistoryRaw = {
  positionId: '1499187054405599234',
  symbol: 'ETHUSDT',
  marginCoin: 'USDT',
  posSide: 'long',
  marginMode: 'crossed',
  openPriceAvg: '2362.72',
  closePriceAvg: '2361.57',
  openTotalPos: '0.02',
  closeTotalPos: '0.02',
  cumRealisedPnl: '-0.0229',
  netProfit: '-0.07959154',
  totalFunding: '0',
  openFeeTotal: '-0.02835264',
  closeFeeTotal: '-0.0283389',
  createdTime: '1793159967995',
  updatedTime: '1793159991902',
};
/** Held across settlements 10-17 → 10-20: funding is non-zero */
const ISOLATED_BTC: BitgetPositionHistoryRaw = {
  positionId: '1495195409066643457',
  symbol: 'BTCUSDT',
  marginCoin: 'USDT',
  posSide: 'long',
  marginMode: 'isolated',
  openPriceAvg: '81554.3',
  closePriceAvg: '82844.8',
  openTotalPos: '0.0001',
  closeTotalPos: '0.0001',
  cumRealisedPnl: '0.12905',
  netProfit: '0.11505788',
  totalFunding: '-0.00739033',
  openFeeTotal: '-0.00163108',
  closeFeeTotal: '-0.00497068',
  createdTime: '1792208285585',
  updatedTime: '1792505286204',
};

describe('mapBitgetPositionHistory', () => {
  test('cross row maps to the unified record', () => {
    expect(mapBitgetPositionHistory(CROSS_ETH)).toEqual({
      ref: { exchange: 'bitget', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
      recordKey: '1499187054405599234',
      side: 'long',
      marginMode: 'cross',
      closed: true,
      openedAt: 1793159967995,
      updatedAt: 1793159991902,
      openQuantity: '0.02',
      closedQuantity: '0.02',
      openAvgPrice: '2362.72',
      closeAvgPrice: '2361.57',
      pnl: '-0.0229',
      // open + close fee, added exactly
      fee: '-0.05669154',
      funding: '0',
      netPnl: '-0.07959154',
      currency: 'USDT',
    });
  });

  test('isolated row keeps signed funding; parts add up to netProfit', () => {
    const rec = mapBitgetPositionHistory(ISOLATED_BTC);
    expect(rec?.marginMode).toBe('isolated');
    expect(rec?.funding).toBe('-0.00739033');
    expect(rec?.fee).toBe('-0.00660176');
    const sum = Number(rec?.pnl) + Number(rec?.fee) + Number(rec?.funding);
    // Bitget rounds netProfit itself; agree to 1e-7
    expect(Math.abs(sum - Number(rec?.netPnl))).toBeLessThan(1e-7);
  });

  test('empty totalFunding (never settled) is 0', () => {
    expect(
      mapBitgetPositionHistory({ ...CROSS_ETH, totalFunding: '' })?.funding,
    ).toBe('0');
    expect(
      mapBitgetPositionHistory({ ...CROSS_ETH, totalFunding: undefined })
        ?.funding,
    ).toBe('0');
  });

  test.each<[string, Partial<BitgetPositionHistoryRaw>]>([
    ['empty positionId', { positionId: '' }],
    ['empty createdTime', { createdTime: '' }],
    ['empty updatedTime', { updatedTime: '' }],
    ['unknown side', { posSide: 'net' }],
    ['unknown margin mode', { marginMode: 'cash' }],
  ])('%s → null', (_, patch) => {
    expect(mapBitgetPositionHistory({ ...CROSS_ETH, ...patch })).toBeNull();
  });
});

describe('mapBitgetPositionHistory fee precision', () => {
  test('fees are added as decimals, keeping every digit', () => {
    const rec = mapBitgetPositionHistory({
      ...CROSS_ETH,
      openFeeTotal: '-0.123456789012',
      closeFeeTotal: '-0.000000000001',
    });
    expect(rec?.fee).toBe('-0.123456789013');
  });
});

describe('getPositionHistory slice walk', () => {
  const DAY = 86_400_000;
  type Call = { start: number; end: number; cursor: string | null };

  function mockFetch(
    handler: (c: Call) => { list: BitgetPositionHistoryRaw[]; cursor?: string },
  ) {
    const calls: Call[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      const body = u.pathname.endsWith('/account/settings')
        ? { code: '00000', msg: 'success', data: { accountMode: 'unified' } }
        : (() => {
            const c = {
              start: Number(u.searchParams.get('startTime')),
              end: Number(u.searchParams.get('endTime')),
              cursor: u.searchParams.get('cursor'),
            };
            calls.push(c);
            return { code: '00000', msg: 'success', data: handler(c) };
          })();
      return new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return {
      calls,
      restore: () => {
        globalThis.fetch = orig;
      },
    };
  }
  const client = (k: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey: k,
      apiSecret: 'cw==',
      passphrase: 'p',
    });
  const row = (id: string, t: number): BitgetPositionHistoryRaw => ({
    ...CROSS_ETH,
    positionId: id,
    createdTime: String(t - 1000),
    updatedTime: String(t),
  });

  test('≤30-day slices with paired bounds, cursor paging inside a slice, boundary duplicates collapse', async () => {
    const m = mockFetch((c) => {
      // Every slice: one full page then a short one; the record stamped at
      // the slice's end also comes back in the next slice
      if (!c.cursor) {
        return {
          list: Array.from({ length: 100 }, (_, i) =>
            row(`${c.start}-${i}`, c.start + i + 1),
          ),
          cursor: 'next',
        };
      }
      return { list: [row('edge', c.end)] };
    });
    try {
      const since = Date.now() - 65 * DAY;
      const out = await client('k-slices').getPositionHistory({ since });
      const starts = [...new Set(m.calls.map((c) => c.start))];
      expect(starts).toHaveLength(3);
      for (const c of m.calls) {
        expect(c.end - c.start).toBeLessThanOrEqual(30 * DAY);
        expect(c.end).toBeGreaterThan(c.start);
      }
      // Slices are contiguous
      const ends = [...new Set(m.calls.map((c) => c.end))];
      expect(starts.slice(1)).toEqual(ends.slice(0, -1));
      // 2 pages per slice
      expect(m.calls).toHaveLength(6);
      expect(m.calls.filter((c) => c.cursor === 'next')).toHaveLength(3);
      // 3 × 100 distinct + one 'edge' (returned by all three slices)
      expect(out).toHaveLength(301);
    } finally {
      m.restore();
    }
  });

  test('since older than retention is clamped to 90 days', async () => {
    const m = mockFetch(() => ({ list: [] }));
    try {
      await client('k-clamp').getPositionHistory({ since: 0 });
      const first = Math.min(...m.calls.map((c) => c.start));
      expect(Date.now() - first).toBeLessThan(90 * DAY);
      expect(m.calls).toHaveLength(3);
    } finally {
      m.restore();
    }
  });

  test('a page cap hit inside a slice throws instead of returning a short read', async () => {
    let n = 0;
    const m = mockFetch((c) => {
      n += 1;
      return {
        list: Array.from({ length: 100 }, (_, i) =>
          row(`${n}-${i}`, c.start + 1),
        ),
        cursor: `c${n}`,
      };
    });
    try {
      const err = await client('k-cap')
        .getPositionHistory({ since: Date.now() - DAY })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(m.calls).toHaveLength(100);
    } finally {
      m.restore();
    }
  });
});

describe('getPositionHistory abort', () => {
  test('an abort between pages stops the walk: the caller timed out, the rest would only spend rate limit', async () => {
    const ctl = new AbortController();
    const calls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      const body = u.pathname.endsWith('/account/settings')
        ? { code: '00000', msg: 'success', data: { accountMode: 'unified' } }
        : (() => {
            calls.push(u.pathname);
            // Give up right after the first page comes back
            ctl.abort();
            return {
              code: '00000',
              msg: 'success',
              data: {
                list: Array.from({ length: 100 }, (_, i) => ({
                  ...CROSS_ETH,
                  positionId: `p${i}`,
                })),
                cursor: 'next',
              },
            };
          })();
      return new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    try {
      const err = await new BitgetPrivateTradingClient({
        exchange: 'bitget',
        apiKey: 'k-abort',
        apiSecret: 'cw==',
        passphrase: 'p',
      })
        .getPositionHistory({
          since: Date.now() - 86_400_000,
          signal: ctl.signal,
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe('AbortError');
      expect(calls).toEqual(['/api/v3/position/history-position']);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe('getFundingHistory strict: an unmappable funding row is not skipped silently', () => {
  // An isolated funding row whose positionAmount is 0 (the pre-#1281 shape
  // the mapper refuses rather than storing a 0)
  const bad = {
    category: 'USDT-FUTURES',
    id: '1495986099077926917',
    symbol: 'BTCUSDT',
    coin: 'USDT',
    type: 'MARGIN_SETTLE_FEE_USER_IN',
    positionType: 'isolated',
    amount: '0',
    positionAmount: '0',
    ts: '1792396800774',
  };
  function withRows() {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      const body = u.pathname.endsWith('/account/settings')
        ? { code: '00000', msg: 'success', data: { accountMode: 'unified' } }
        : { code: '00000', msg: 'success', data: { list: [bad] } };
      return new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = orig;
    };
  }
  const client = (k: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey: k,
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  test('strict → throws funding_unmappable (the caller must not claim coverage)', async () => {
    const restore = withRows();
    try {
      const err = await client('k-funding-strict')
        .getFundingHistory({ since: 1, type: 'perp', strict: true })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as ExchangeUnavailableError).raw?.code).toBe(
        'funding_unmappable',
      );
    } finally {
      restore();
    }
  });

  test('lenient → the row is skipped and the rest returned (the old behaviour)', async () => {
    const restore = withRows();
    try {
      await expect(
        client('k-funding-lenient').getFundingHistory({
          since: 1,
          type: 'perp',
        }),
      ).resolves.toEqual([]);
    } finally {
      restore();
    }
  });
});
