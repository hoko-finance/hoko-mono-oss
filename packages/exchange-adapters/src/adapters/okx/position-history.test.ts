import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ExchangeUnavailableError } from '../../core/errors';
import {
  mapOkxPositionHistory,
  type OkxPositionHistoryRaw,
  OkxPrivateTradingClient,
  resetOkxModuleCachesForTest,
} from './rest-private';

// The SWAP table below holds only ETH-USDT-SWAP and lands in a module-level
// cache shared with every later test file; clear it on the way out so it
// can't stand in for another file's table (CI on PR #1410)
beforeAll(resetOkxModuleCachesForTest);
afterAll(resetOkxModuleCachesForTest);

/**
 * Rows verbatim from `GET /api/v5/account/positions-history` on demo
 * account 028abcd5 (2026-10-28, net mode).
 *
 * REVERSAL_*: one sell flipped a 0.02-contract long into a 0.02-contract
 * short — two records, same posId, the long's uTime == the short's cTime.
 */
const REVERSAL_LONG: OkxPositionHistoryRaw = {
  cTime: '1793159911493',
  ccy: 'USDT',
  closeAvgPx: '2359.21',
  closeTotalPos: '0.02',
  direction: 'long',
  fee: '-0.00471894',
  fundingFee: '0',
  instId: 'ETH-USDT-SWAP',
  instType: 'SWAP',
  liqPenalty: '0',
  mgnMode: 'cross',
  openAvgPx: '2359.73',
  openMaxPos: '0.02',
  pnl: '-0.00104',
  posId: '4048594264708730881',
  posSide: 'net',
  realizedPnl: '-0.00575894',
  type: '2',
  uTime: '1793159926545',
};
const REVERSAL_SHORT: OkxPositionHistoryRaw = {
  cTime: '1793159926545',
  ccy: 'USDT',
  closeAvgPx: '2359.05',
  closeTotalPos: '0.02',
  direction: 'short',
  fee: '-0.00471827',
  fundingFee: '0',
  instId: 'ETH-USDT-SWAP',
  instType: 'SWAP',
  liqPenalty: '0',
  mgnMode: 'cross',
  openAvgPx: '2359.22',
  openMaxPos: '0.02',
  pnl: '0.00034',
  posId: '4048594264708730881',
  posSide: 'net',
  realizedPnl: '-0.00437827',
  type: '2',
  uTime: '1793159929073',
};
/** Two of the lifecycles under one reused BTC posId (same day, 10-16) */
const REUSED_A: OkxPositionHistoryRaw = {
  cTime: '1792152692838',
  ccy: 'USDT',
  closeAvgPx: '82304.4',
  closeTotalPos: '1',
  direction: 'long',
  fee: '-0.822959',
  fundingFee: '0',
  instId: 'BTC-USDT-SWAP',
  instType: 'SWAP',
  liqPenalty: '0',
  mgnMode: 'cross',
  openAvgPx: '82287.4',
  openMaxPos: '1',
  pnl: '0.17',
  posId: '4013109327687962625',
  posSide: 'net',
  realizedPnl: '-0.652959',
  type: '2',
  uTime: '1792152801026',
};
const REUSED_B: OkxPositionHistoryRaw = {
  ...REUSED_A,
  cTime: '1792151077353',
  closeAvgPx: '82601.70875',
  closeTotalPos: '1.2',
  fee: '-0.991628394',
  openAvgPx: '82669.6902500000000002',
  openMaxPos: '1.2',
  pnl: '-0.815778',
  realizedPnl: '-1.807406394',
  uTime: '1792151660439',
};
/**
 * Still-open position after a partial close. The 10-28 probe saw OKX emit
 * this shape (type=1, closeTotalPos < openMaxPos) and later rewrite the same
 * posId+cTime to type=2; built from REVERSAL_LONG with only those fields
 * changed, since no type=1 row was live when the fixtures were captured.
 */
const PARTIAL: OkxPositionHistoryRaw = {
  ...REVERSAL_LONG,
  type: '1',
  closeTotalPos: '0.01',
};

describe('mapOkxPositionHistory', () => {
  test('net-mode reversal: two lifecycles, side from direction, cut at the flip', () => {
    const long = mapOkxPositionHistory(REVERSAL_LONG, '0.1');
    const short = mapOkxPositionHistory(REVERSAL_SHORT, '0.1');
    expect(long).toEqual({
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
      recordKey: '4048594264708730881:1793159911493',
      side: 'long',
      marginMode: 'cross',
      closed: true,
      openedAt: 1793159911493,
      updatedAt: 1793159926545,
      // contracts × ctVal: 0.02 × 0.1 ETH
      openQuantity: '0.002',
      closedQuantity: '0.002',
      openAvgPrice: '2359.73',
      closeAvgPrice: '2359.21',
      pnl: '-0.00104',
      fee: '-0.00471894',
      funding: '0',
      liquidationPenalty: '0',
      netPnl: '-0.00575894',
      currency: 'USDT',
    });
    expect(short?.side).toBe('short');
    expect(short?.openedAt).toBe(long?.updatedAt as number);
    expect(short?.recordKey).not.toBe(long?.recordKey as string);
  });

  test('reused posId: each lifecycle keeps its own key', () => {
    const a = mapOkxPositionHistory(REUSED_A, '0.01');
    const b = mapOkxPositionHistory(REUSED_B, '0.01');
    expect(a?.recordKey).toBe('4013109327687962625:1792152692838');
    expect(b?.recordKey).toBe('4013109327687962625:1792151077353');
    expect(b?.openQuantity).toBe('0.012');
  });

  test('type=1 partial close is kept but marked open', () => {
    const rec = mapOkxPositionHistory(PARTIAL, '0.1');
    expect(rec?.closed).toBe(false);
    expect(rec?.closedQuantity).toBe('0.001');
    // same key as the record it later becomes
    expect(rec?.recordKey).toBe(
      mapOkxPositionHistory(REVERSAL_LONG, '0.1')?.recordKey as string,
    );
  });

  // 4 is 强减, a forced reduction — not a close (okx-api skill,
  // trading-account-balance-positions.md, positions-history `type`)
  test.each([
    ['3', true],
    ['4', false],
    ['5', false],
    ['6', true],
  ])('type=%s → closed=%s', (type, closed) => {
    expect(mapOkxPositionHistory({ ...REUSED_A, type }, '0.01')?.closed).toBe(
      closed,
    );
  });

  test('unknown multiplier omits quantities, keeps the money', () => {
    const rec = mapOkxPositionHistory(REUSED_A, undefined);
    expect(rec?.openQuantity).toBeUndefined();
    expect(rec?.closedQuantity).toBeUndefined();
    expect(rec?.funding).toBe('0');
    expect(rec?.fee).toBe('-0.822959');
  });

  test('hedge mode takes the side from posSide', () => {
    const rec = mapOkxPositionHistory(
      { ...REUSED_A, posSide: 'short', direction: 'short' },
      '0.01',
    );
    expect(rec?.side).toBe('short');
  });

  test('empty fundingFee is 0, not unknown', () => {
    expect(
      mapOkxPositionHistory({ ...REUSED_A, fundingFee: '' }, '0.01')?.funding,
    ).toBe('0');
  });

  test.each<[string, Partial<OkxPositionHistoryRaw>]>([
    ['empty cTime', { cTime: '' }],
    ['empty uTime', { uTime: '' }],
    ['empty posId', { posId: '' }],
    ['no side', { direction: '' }],
    ['unknown margin mode', { mgnMode: 'cash' }],
    ['not a perp', { instType: 'FUTURES' }],
  ])('%s → null', (_, patch) => {
    expect(mapOkxPositionHistory({ ...REUSED_A, ...patch }, '0.01')).toBeNull();
  });
});

describe('getPositionHistory paging', () => {
  const DAY = 86_400_000;
  const now = Date.now();
  const INSTRUMENTS = {
    code: '0',
    msg: '',
    data: [
      {
        instId: 'ETH-USDT-SWAP',
        ctVal: '0.1',
        ctMult: '1',
        lotSz: '0.01',
        minSz: '0.01',
        tickSz: '0.01',
      },
    ],
  };
  /** One page of 100 rows, newest first, starting `fromAgo` ago */
  const page = (fromAgo: number, step: number) => ({
    code: '0',
    msg: '',
    data: Array.from({ length: 100 }, (_, i) => {
      const u = now - fromAgo - i * step;
      return { ...REVERSAL_LONG, cTime: String(u - 1000), uTime: String(u) };
    }),
  });

  function mockFetch(handler: (url: URL) => unknown) {
    const calls: URL[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
      const u = new URL(String(url));
      calls.push(u);
      if (u.pathname === '/api/v5/public/instruments') {
        return new Response(JSON.stringify(INSTRUMENTS));
      }
      return new Response(JSON.stringify(handler(u)));
    }) as typeof fetch;
    return {
      history: () =>
        calls.filter((c) => c.pathname.endsWith('/positions-history')),
      restore: () => {
        globalThis.fetch = orig;
      },
    };
  }
  const client = () =>
    new OkxPrivateTradingClient({
      exchange: 'okx',
      apiKey: 'k-poshist',
      apiSecret: 's',
      passphrase: 'p',
    });

  test('pages by after=uTime and stops on the first page older than since', async () => {
    const m = mockFetch((u) => {
      const after = u.searchParams.get('after');
      // page 1: now-1h .. ; page 2: older than since (5 days)
      return after ? page(6 * DAY, 60_000) : page(3_600_000, 3_600_000);
    });
    try {
      const out = await client().getPositionHistory({ since: now - 5 * DAY });
      const calls = m.history();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.searchParams.get('after')).toBe(
        String(now - 3_600_000 - 99 * 3_600_000),
      );
      // Rows older than since are dropped; the rest are mapped
      expect(out.every((r) => r.updatedAt >= now - 5 * DAY)).toBe(true);
      expect(out).toHaveLength(100);
    } finally {
      m.restore();
    }
  });

  test('a page cap hit throws instead of returning the newest rows only', async () => {
    let n = 0;
    const m = mockFetch(() => {
      n += 1;
      return page(n * 60_000, 1);
    });
    try {
      const err = await client()
        .getPositionHistory({ since: now - 80 * DAY })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(m.history()).toHaveLength(100);
    } finally {
      m.restore();
    }
  });
});

describe('getPositionHistory abort', () => {
  const now = Date.now();
  const page = () => ({
    code: '0',
    msg: '',
    data: Array.from({ length: 100 }, (_, i) => {
      const u = now - i * 1000;
      return { ...REVERSAL_LONG, cTime: String(u - 1000), uTime: String(u) };
    }),
  });

  test('an abort between pages stops the walk: the caller timed out, the rest would only spend rate limit', async () => {
    const ctl = new AbortController();
    const calls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
      calls.push(new URL(String(url)).pathname);
      // Give up right after the first page comes back
      ctl.abort();
      return new Response(JSON.stringify(page()));
    }) as typeof fetch;
    try {
      const err = await new OkxPrivateTradingClient({
        exchange: 'okx',
        apiKey: 'k-abort',
        apiSecret: 's',
        passphrase: 'p',
      })
        .getPositionHistory({
          since: now - 80 * 86_400_000,
          signal: ctl.signal,
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe('AbortError');
      expect(calls).toEqual(['/api/v5/account/positions-history']);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe('getFundingHistory strict: an unmappable funding bill is not skipped silently', () => {
  // A funding bill (subType 173) with no instId: the mapper refuses it
  const bad = {
    instType: 'SWAP',
    instId: '',
    billId: 'b-bad',
    type: '8',
    subType: '173',
    sz: '1',
    px: '',
    pnl: '-0.42',
    ccy: 'USDT',
    ts: '1730000000000',
  };
  function withBills() {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ code: '0', msg: '', data: [bad] }),
      )) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = orig;
    };
  }
  const client = () =>
    new OkxPrivateTradingClient({
      exchange: 'okx',
      apiKey: 'k-funding-strict',
      apiSecret: 's',
      passphrase: 'p',
    });

  test('strict → throws funding_unmappable (the caller must not claim coverage)', async () => {
    const restore = withBills();
    try {
      const err = await client()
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
    const restore = withBills();
    try {
      await expect(
        client().getFundingHistory({ since: 1, type: 'perp' }),
      ).resolves.toEqual([]);
    } finally {
      restore();
    }
  });
});
