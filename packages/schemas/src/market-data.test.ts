import { describe, expect, test } from 'bun:test';
import {
  configuredSources,
  MARKET_DATA_ASSET_CLASSES,
  MARKET_DATA_COVERAGE,
  type MarketDataProvider,
  marketDataClassBlock,
  marketDataRouting,
  putMarketDataCredentials,
  resolveMarketDataSource,
} from './market-data';

const both = new Set<MarketDataProvider>(['alpaca', 'massive']);
const onlyMassive = new Set<MarketDataProvider>(['massive']);
const none = new Set<MarketDataProvider>();

describe('market-data coverage and routing (#2282)', () => {
  test('every class has at least one source; Alpaca first where it covers', () => {
    for (const cls of MARKET_DATA_ASSET_CLASSES) {
      expect(MARKET_DATA_COVERAGE[cls].length).toBeGreaterThan(0);
    }
    expect(MARKET_DATA_COVERAGE.stock[0]).toBe('alpaca');
    expect(MARKET_DATA_COVERAGE.forex).toEqual(['massive', 'yahoo']);
  });

  test('Yahoo (#2318) covers every class, always last: a key comes first', () => {
    for (const cls of MARKET_DATA_ASSET_CLASSES) {
      expect(MARKET_DATA_COVERAGE[cls].at(-1)).toBe('yahoo');
    }
  });

  test('Yahoo switched on: serves what no key does, and the routed classes', () => {
    const on = configuredSources({
      providers: [
        {
          provider: 'massive',
          configured: true,
          keyHint: 'MMMM',
          verifiedAt: '2026-12-15T00:00:00.000Z',
          entitlements: { index: false },
        },
      ],
      yahoo: { enabled: true },
    });
    const ent = { massive: { index: false } };
    // Massive's plan lacks indices: Yahoo, not "no source"
    expect(resolveMarketDataSource('index', {}, on, ent)).toBe('yahoo');
    // Massive has forex: it stays ahead of Yahoo unless Yahoo is picked
    expect(resolveMarketDataSource('forex', {}, on, ent)).toBe('massive');
    expect(resolveMarketDataSource('forex', { forex: 'yahoo' }, on, ent)).toBe(
      'yahoo',
    );
    // Picked but off: back to the key
    const off = configuredSources({
      providers: [
        {
          provider: 'massive',
          configured: true,
          keyHint: 'MMMM',
          verifiedAt: '2026-12-15T00:00:00.000Z',
          entitlements: {},
        },
      ],
      yahoo: { enabled: false },
    });
    expect(resolveMarketDataSource('forex', { forex: 'yahoo' }, off)).toBe(
      'massive',
    );
    expect(marketDataRouting.safeParse({ index: 'yahoo' }).success).toBe(true);
  });

  test('routing refuses a source that cannot serve the class', () => {
    expect(marketDataRouting.safeParse({ stock: 'massive' }).success).toBe(
      true,
    );
    expect(marketDataRouting.safeParse({ forex: 'alpaca' }).success).toBe(
      false,
    );
    expect(marketDataRouting.safeParse({ crypto: 'alpaca' }).success).toBe(
      false,
    );
  });

  test('resolve: the choice when it has a key, else the coverage order', () => {
    expect(resolveMarketDataSource('stock', {}, both)).toBe('alpaca');
    expect(resolveMarketDataSource('stock', { stock: 'massive' }, both)).toBe(
      'massive',
    );
    // Chosen Alpaca but only a Massive key: falls back rather than going dark
    expect(
      resolveMarketDataSource('stock', { stock: 'alpaca' }, onlyMassive),
    ).toBe('massive');
    expect(resolveMarketDataSource('futures', {}, onlyMassive)).toBe('massive');
    expect(resolveMarketDataSource('forex', {}, none)).toBeNull();
  });

  test('resolve (#2311): a key whose plan lacks the class is passed over', () => {
    const noIndex = { massive: { index: false, forex: true } };
    expect(resolveMarketDataSource('index', {}, onlyMassive, noIndex)).toBe(
      null,
    );
    // Unknown counts as included
    expect(resolveMarketDataSource('futures', {}, onlyMassive, noIndex)).toBe(
      'massive',
    );
    // Chosen Massive for stocks but its plan lacks them: Alpaca serves
    expect(
      resolveMarketDataSource('stock', { stock: 'massive' }, both, {
        massive: { stock: false },
      }),
    ).toBe('alpaca');
  });

  test('class block: no key vs a plan without the class', () => {
    const status = (
      provider: MarketDataProvider,
      configured: boolean,
      entitlements = {},
    ) => ({
      provider,
      configured,
      keyHint: null,
      verifiedAt: null,
      entitlements,
    });
    const settings = {
      routing: {},
      yahoo: { enabled: false },
      providers: [
        status('alpaca', false),
        status('massive', true, { index: false }),
      ],
    };
    expect(marketDataClassBlock('index', settings)).toBe('plan');
    expect(marketDataClassBlock('forex', settings)).toBeNull();
    expect(
      marketDataClassBlock('index', {
        routing: {},
        yahoo: { enabled: false },
        providers: [status('alpaca', false), status('massive', false)],
      }),
    ).toBe('no_key');
    // Yahoo switched on (#2318): a plan that lacks indices no longer blocks
    expect(
      marketDataClassBlock('index', { ...settings, yahoo: { enabled: true } }),
    ).toBeNull();
  });

  test('credentials: trimmed, pasted whitespace and quotes refused, no extra fields', () => {
    const ok = putMarketDataCredentials.parse({
      provider: 'massive',
      credentials: { apiKey: '  abcd1234EFGH  ' },
    });
    expect(ok.credentials).toEqual({ apiKey: 'abcd1234EFGH' });
    for (const apiKey of ['abc"1234567', 'abcd 1234567', 'short']) {
      expect(
        putMarketDataCredentials.safeParse({
          provider: 'massive',
          credentials: { apiKey },
        }).success,
      ).toBe(false);
    }
    expect(
      putMarketDataCredentials.safeParse({
        provider: 'massive',
        credentials: { keyId: 'abcd12345678', secretKey: 'abcd12345678' },
      }).success,
    ).toBe(false);
  });
});

describe('finest interval per source (#2283)', () => {
  test('every covered class has a finest bar; finer intervals are not served', async () => {
    const { MARKET_DATA_FINEST, finestIntervalOf, servesInterval } =
      await import('./market-data');
    for (const cls of MARKET_DATA_ASSET_CLASSES) {
      for (const p of MARKET_DATA_COVERAGE[cls]) {
        expect(finestIntervalOf(p, cls)).not.toBeNull();
      }
    }
    expect(finestIntervalOf('alpaca', 'forex')).toBeNull();
    expect(servesInterval('alpaca', 'stock', '1m')).toBe(true);
    expect(servesInterval('alpaca', 'forex', '1D')).toBe(false);
    // A coarser source: a 1D finest refuses 4H, serves 1D
    const saved = MARKET_DATA_FINEST.massive.futures;
    (MARKET_DATA_FINEST.massive as Record<string, string>).futures = '1D';
    try {
      expect(servesInterval('massive', 'futures', '4H')).toBe(false);
      expect(servesInterval('massive', 'futures', '1D')).toBe(true);
    } finally {
      (
        MARKET_DATA_FINEST.massive as Record<string, string | undefined>
      ).futures = saved;
    }
  });
});
