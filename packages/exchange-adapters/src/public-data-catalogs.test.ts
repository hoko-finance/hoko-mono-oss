import { describe, expect, test } from 'bun:test';
import {
  type ExchangeId,
  exchangePublicDataCatalog,
  PUBLIC_DATA_CATEGORIES,
} from '@hoko/schemas';
import {
  bitgetSymbolToPerp,
  perpSymbolToBitgetCategory,
} from './adapters/bitget/map';
import {
  deribitOptionNameToSymbol,
  deribitPerpNameToSymbol,
} from './adapters/deribit/map';
import { okxInstIdToRef } from './adapters/okx/map';
import {
  catalogEndpoints,
  PublicInstrumentError,
  probeResponsePath,
  unifiedSymbolMarketType,
} from './core/public-data';
import {
  publicDataCatalogs,
  publicDataExchanges,
  publicDataProvider,
} from './public-data-catalogs';

/**
 * Offline guards of the public-data catalogs (#2188). Whether the endpoints
 * really answer is the live smoke's job
 * (conformance/public-data-smoke.ts); these pin shape and internal
 * consistency, and that resolve goes through the adapters' own mapping.
 */

const NOW = Date.UTC(2026, 11, 10, 12, 34, 56);

describe('catalog shape', () => {
  test('OKX, Bitget and Deribit are catalogued', () => {
    expect(publicDataExchanges()).toEqual(['okx', 'bitget', 'deribit']);
  });

  for (const catalog of publicDataCatalogs()) {
    describe(catalog.exchange, () => {
      test('validates against the schema', () => {
        expect(() => exchangePublicDataCatalog.parse(catalog)).not.toThrow();
      });

      test('every category is present, provided or explicitly not', () => {
        expect(Object.keys(catalog.categories).sort()).toEqual(
          [...PUBLIC_DATA_CATEGORIES].sort(),
        );
      });

      test('endpoint ids are unique', () => {
        const ids = catalogEndpoints(catalog).map((e) => e.endpoint.id);
        expect(new Set(ids).size).toBe(ids.length);
      });

      test('examples use documented params and carry every required one', () => {
        for (const { endpoint } of catalogEndpoints(catalog)) {
          const names = endpoint.params.map((p) => p.name);
          for (const key of Object.keys(endpoint.example)) {
            expect({ id: endpoint.id, key, ok: names.includes(key) }).toEqual({
              id: endpoint.id,
              key,
              ok: true,
            });
          }
          for (const p of endpoint.params.filter((p) => p.required)) {
            expect({
              id: endpoint.id,
              p: p.name,
              has: p.name in endpoint.example,
            }).toEqual({
              id: endpoint.id,
              p: p.name,
              has: true,
            });
          }
        }
      });

      test('endpoint market types stay within what the exchange maps', () => {
        for (const { endpoint } of catalogEndpoints(catalog)) {
          for (const mt of endpoint.marketTypes) {
            expect(catalog.marketTypes).toContain(mt);
          }
        }
      });

      test('ws channels name a declared connection', () => {
        for (const entry of Object.values(catalog.categories)) {
          if (!entry.provided) continue;
          for (const ch of entry.ws) {
            expect(Object.keys(catalog.ws.production)).toContain(ch.connection);
            expect(() => JSON.parse(ch.subscribe)).not.toThrow();
          }
        }
      });

      test('every symbol rule market type is resolvable', () => {
        for (const rule of catalog.symbolRules) {
          expect(catalog.marketTypes).toContain(rule.marketType);
        }
      });
    });
  }

  test('Bitget marks the option categories as not provided, with a reason', () => {
    const c = publicDataProvider('bitget')?.catalog;
    for (const k of [
      'optionChain',
      'ivGreeks',
      'deliveryExerciseHistory',
    ] as const) {
      const entry = c?.categories[k];
      expect(entry?.provided).toBe(false);
      if (entry && !entry.provided)
        expect(entry.reason.length).toBeGreaterThan(10);
    }
  });
});

/** native → unified, through each adapter's own inverse mapping */
const toUnified: Record<
  string,
  (native: string, marketType: string, params: Record<string, string>) => string
> = {
  okx: (native, marketType) =>
    okxInstIdToRef(native, marketType as 'spot' | 'perp' | 'option').symbol,
  bitget: (native, _mt, params) =>
    bitgetSymbolToPerp(native, params.category ?? ''),
  deribit: (native, marketType) =>
    marketType === 'perp'
      ? deribitPerpNameToSymbol(native)
      : deribitOptionNameToSymbol(native),
};

describe('symbol rules round-trip through the adapter mapping', () => {
  for (const catalog of publicDataCatalogs()) {
    const provider = publicDataProvider(catalog.exchange);
    for (const rule of catalog.symbolRules) {
      for (const ex of rule.examples) {
        test(`${catalog.exchange} ${rule.marketType} ${ex.hoko} ↔ ${ex.native}`, () => {
          const resolved = provider?.resolve(ex.hoko, NOW);
          expect(resolved?.marketType).toBe(rule.marketType);
          expect(resolved?.nativeId).toBe(ex.native);
          expect(resolved?.nativeParams).toEqual(ex.nativeParams);
          expect(
            toUnified[catalog.exchange]?.(
              ex.native,
              rule.marketType,
              ex.nativeParams,
            ),
          ).toBe(ex.hoko);
        });
      }
    }
  }

  test('Bitget category is what the adapter derives from the quote', () => {
    expect(perpSymbolToBitgetCategory('BTC-USDT-PERP')).toBe('USDT-FUTURES');
  });
});

describe('resolve', () => {
  const resolve = (exchange: ExchangeId, symbol: string) => {
    const p = publicDataProvider(exchange);
    if (!p) throw new Error(`no provider ${exchange}`);
    return p.resolve(symbol, NOW);
  };
  const urlOf = (r: ReturnType<typeof resolve>, endpointId: string) =>
    r.links.find((l) => l.endpointId === endpointId)?.url;

  test('OKX perp → instId and ready URLs', () => {
    const r = resolve('okx', 'BTC-USDT-PERP');
    expect(r).toMatchObject({
      exchange: 'okx',
      marketType: 'perp',
      nativeId: 'BTC-USDT-SWAP',
      nativeParams: { instId: 'BTC-USDT-SWAP' },
    });
    expect(urlOf(r, 'ticker')).toBe(
      'https://openapi.okx.com/api/v5/market/ticker?instId=BTC-USDT-SWAP',
    );
    expect(urlOf(r, 'fundingRate')).toBe(
      'https://openapi.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP',
    );
    expect(urlOf(r, 'candles')).toBe(
      'https://openapi.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&bar=1H&limit=100',
    );
    // The perp's index is the spot pair, not the option-side BTC-USD
    expect(urlOf(r, 'indexTickers')).toBe(
      'https://openapi.okx.com/api/v5/market/index-tickers?instId=BTC-USDT',
    );
  });

  test('OKX USD-margined option → _UM family for opt-summary', () => {
    const r = resolve('okx', 'BTC_USD-27MAR26-70000-P');
    expect(r.nativeId).toBe('BTC-USD_UM-260327-70000-P');
    expect(urlOf(r, 'optSummary')).toBe(
      'https://openapi.okx.com/api/v5/public/opt-summary?instFamily=BTC-USD_UM&expTime=260327',
    );
    expect(urlOf(r, 'indexTickers')).toBe(
      'https://openapi.okx.com/api/v5/market/index-tickers?instId=BTC-USD',
    );
  });

  test('Bitget perp → symbol + category', () => {
    const r = resolve('bitget', 'ETH-USDT-PERP');
    expect(r.nativeId).toBe('ETHUSDT');
    expect(r.nativeParams).toEqual({
      category: 'USDT-FUTURES',
      symbol: 'ETHUSDT',
    });
    expect(urlOf(r, 'currentFundRate')).toBe(
      'https://api.bitget.com/api/v3/market/current-fund-rate?category=USDT-FUTURES&symbol=ETHUSDT',
    );
  });

  test('Bitget USDC perps resolve to BASEPERP (#2194)', () => {
    const r = resolve('bitget', 'BTC-USDC-PERP');
    expect(r.nativeId).toBe('BTCPERP');
    expect(r.nativeParams).toEqual({
      category: 'USDC-FUTURES',
      symbol: 'BTCPERP',
    });
    expect(urlOf(r, 'currentFundRate')).toBe(
      'https://api.bitget.com/api/v3/market/current-fund-rate?category=USDC-FUTURES&symbol=BTCPERP',
    );
  });

  test('Deribit option → instrument_name, windowed links anchored on now', () => {
    const r = resolve('deribit', 'BTC-08AUG26-100000-C');
    expect(r.nativeId).toBe('BTC-8AUG26-100000-C');
    expect(urlOf(r, 'ticker')).toBe(
      'https://www.deribit.com/api/v2/public/ticker?instrument_name=BTC-8AUG26-100000-C',
    );
    const end = Date.UTC(2026, 11, 10, 12);
    expect(urlOf(r, 'chartData')).toBe(
      `https://www.deribit.com/api/v2/public/get_tradingview_chart_data?instrument_name=BTC-8AUG26-100000-C&start_timestamp=${end - 86_400_000}&end_timestamp=${end}&resolution=60`,
    );
    expect(urlOf(r, 'bookSummaryByCurrency')).toContain(
      'currency=BTC&kind=option',
    );
    expect(urlOf(r, 'indexPrice')).toContain('index_name=btc_usd');
  });

  test('Deribit USDC-margined products sit on the _usdc index', () => {
    const opt = resolve('deribit', 'BTC_USDC-08AUG26-100000-C');
    expect(opt.nativeId).toBe('BTC_USDC-8AUG26-100000-C');
    expect(urlOf(opt, 'indexPrice')).toContain('index_name=btc_usdc');
    expect(urlOf(opt, 'bookSummaryByCurrency')).toContain('currency=USDC');
    const perp = resolve('deribit', 'ETH-USDC-PERP');
    expect(perp.nativeId).toBe('ETH_USDC-PERPETUAL');
    expect(urlOf(perp, 'indexPrice')).toContain('index_name=eth_usdc');
    expect(urlOf(perp, 'fundingRateHistory')).toBeDefined();
  });

  test('every link instantiates a catalog endpoint on the production host', () => {
    const cases: [ExchangeId, string][] = [
      ['okx', 'BTC-USDT'],
      ['okx', 'BTC-USD-PERP'],
      ['okx', 'ETH-27MAR26-3000-C'],
      ['bitget', 'SOL-USDT-PERP'],
      ['bitget', 'BTC-USDC-PERP'],
      ['deribit', 'BTC-USD-PERP'],
      ['deribit', 'XRP_USDC-30SEP26-1.3-C'],
    ];
    for (const [exchange, symbol] of cases) {
      const r = resolve(exchange, symbol);
      const catalog = publicDataProvider(exchange)?.catalog;
      if (!catalog) throw new Error('no catalog');
      const byId = new Map(
        catalogEndpoints(catalog).map((e) => [e.endpoint.id, e]),
      );
      for (const link of r.links) {
        const hit = byId.get(link.endpointId);
        expect(hit?.category).toBe(link.category);
        expect(hit?.endpoint.marketTypes).toContain(r.marketType);
        expect(
          link.url.startsWith(
            `${catalog.rest.production}${hit?.endpoint.path}`,
          ),
        ).toBe(true);
      }
    }
  });

  test('rejections are typed', () => {
    const codeOf = (exchange: ExchangeId, symbol: string) => {
      try {
        resolve(exchange, symbol);
        return 'resolved';
      } catch (e) {
        return e instanceof PublicInstrumentError ? e.code : 'other';
      }
    };
    expect(codeOf('okx', 'btc-usdt')).toBe('invalid_symbol');
    expect(codeOf('okx', 'BTC/USDT')).toBe('invalid_symbol');
    expect(codeOf('okx', `${'A'.repeat(41)}-USDT`)).toBe('invalid_symbol');
    // Deribit's spelling is not an OKX family, and vice versa
    expect(codeOf('okx', 'BTC_USDC-27MAR26-70000-C')).toBe('invalid_symbol');
    expect(codeOf('deribit', 'BTC_USD-27MAR26-70000-C')).toBe('invalid_symbol');
    expect(codeOf('deribit', 'BTC-USDT-PERP')).toBe('invalid_symbol');
    expect(codeOf('bitget', 'BTC-USD-PERP')).toBe('invalid_symbol');
    expect(codeOf('bitget', 'BTC-27MAR26-70000-C')).toBe(
      'unsupported_market_type',
    );
    expect(codeOf('bitget', 'BTC-USDT')).toBe('unsupported_market_type');
    expect(codeOf('deribit', 'BTC-USDT')).toBe('unsupported_market_type');
  });

  test('unknown exchanges have no provider', () => {
    expect(publicDataProvider('binance')).toBeUndefined();
    expect(publicDataProvider('toString')).toBeUndefined();
  });
});

describe('unifiedSymbolMarketType', () => {
  test.each([
    ['BTC-USDT', 'spot'],
    ['1000PEPE-USDT-PERP', 'perp'],
    ['BTC-27MAR26-70000-C', 'option'],
    ['XRP_USDC-30SEP26-1.3-P', 'option'],
  ])('%s → %s', (symbol, mt) => {
    expect(unifiedSymbolMarketType(symbol)).toBe(mt as 'spot');
  });
});

describe('probeResponsePath', () => {
  const body = {
    data: [
      { instId: 'A', details: [{ insId: 'x' }], px: null },
      { instId: 'B', details: [] },
    ],
    rows: [
      ['1', '2'],
      ['3', '4'],
    ],
    result: { trades: [] },
  };

  test('present on every row, null included', () => {
    expect(probeResponsePath(body, 'data[].instId')).toBe('present');
    expect(probeResponsePath(body, 'rows[][1]')).toBe('present');
    expect(probeResponsePath({ data: [{ px: null }] }, 'data[].px')).toBe(
      'present',
    );
  });

  test('missing on any row fails', () => {
    expect(probeResponsePath(body, 'data[].px')).toBe('missing');
    expect(probeResponsePath(body, 'rows[][2]')).toBe('missing');
    expect(probeResponsePath(body, 'nope')).toBe('missing');
  });

  test('empty arrays are reported, not passed', () => {
    expect(probeResponsePath(body, 'result.trades[].price')).toBe('empty');
    expect(
      probeResponsePath({ data: [{ details: [] }] }, 'data[].details[].insId'),
    ).toBe('empty');
  });
});
