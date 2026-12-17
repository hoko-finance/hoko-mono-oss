import { describe, expect, test } from 'bun:test';
import type { InstrumentMeta, Ticker } from '@hoko/schemas';
import {
  pickPerpContracts,
  rankPerpContracts,
  searchPerpContracts,
} from './perp-contracts';

const tick = (symbol: string, last: string, volume24h: string): Ticker => ({
  ref: { exchange: 'okx', marketType: 'perp', symbol },
  last,
  bid: last,
  ask: last,
  volume24h,
  change24hPct: '1.00',
  ts: 1,
});

const meta = (
  symbol: string,
  over: Partial<InstrumentMeta> = {},
): InstrumentMeta => {
  const [base = '', quote = ''] = symbol.split('-');
  return {
    ref: { exchange: 'okx', marketType: 'perp', symbol },
    rawSymbol: symbol.replace('-PERP', '-SWAP'),
    base,
    quote,
    settle: quote,
    status: 'live',
    tickSize: '0.1',
    lotSize: '0.01',
    minTradeSize: '0.01',
    contractMultiplier: '1',
    perp: { inverse: false, maxLeverage: 100 },
    ...over,
  };
};

describe('rankPerpContracts ordering', () => {
  test('sorted by turnover (volume × last price) descending, not by volume', () => {
    // DOGE's base volume is four orders of magnitude larger than BTC's, yet
    // its turnover is half — sorting by volume24h directly would push BTC
    // out of the top
    const list = rankPerpContracts(
      [
        tick('DOGE-USDT-PERP', '0.2', '5000000'),
        tick('BTC-USDT-PERP', '100000', '20'),
      ],
      [meta('DOGE-USDT-PERP'), meta('BTC-USDT-PERP')],
    );
    expect(list.map((c) => c.symbol)).toEqual([
      'BTC-USDT-PERP',
      'DOGE-USDT-PERP',
    ]);
    expect(list[0]?.turnover24h).toBe('2000000');
  });

  test('ties in turnover are ordered by symbol (two requests over the same data give the same order)', () => {
    const rows = [
      tick('ETH-USDT-PERP', '10', '1'),
      tick('AAA-USDT-PERP', '10', '1'),
    ];
    const metas = [meta('ETH-USDT-PERP'), meta('AAA-USDT-PERP')];
    expect(rankPerpContracts(rows, metas).map((c) => c.symbol)).toEqual(
      rankPerpContracts([...rows].reverse(), metas).map((c) => c.symbol),
    );
  });
});

describe('rankPerpContracts filtering (unselectable = contracts that cannot be traded)', () => {
  const only = (t: Ticker, m?: InstrumentMeta) =>
    rankPerpContracts([t], m ? [m] : []);

  test('contracts missing from the contract table (futures / delisted) are excluded', () => {
    expect(only(tick('BTC-USDT-PERP', '100', '1'))).toEqual([]);
  });

  test('non-live (suspended / delisted) contracts are excluded', () => {
    const t = tick('BTC-USDT-PERP', '100', '1');
    expect(only(t, meta('BTC-USDT-PERP', { status: 'suspended' }))).toEqual([]);
    expect(only(t, meta('BTC-USDT-PERP', { status: 'delisted' }))).toEqual([]);
  });

  test('coin-margined (inverse) perps are excluded: the whole trading chain explicitly rejects them', () => {
    const m = meta('BTC-USD-PERP', {
      perp: { inverse: true, maxLeverage: 100 },
    });
    expect(only(tick('BTC-USD-PERP', '100', '1'), m)).toEqual([]);
  });

  test('contract metadata missing perp fields fails closed (undeterminable margin currency is not allowed)', () => {
    const m = meta('BTC-USDT-PERP', { perp: undefined });
    expect(only(tick('BTC-USDT-PERP', '100', '1'), m)).toEqual([]);
  });

  test('non-positive last price (newly listed, not yet open) is excluded', () => {
    const m = meta('NEW-USDT-PERP');
    expect(only(tick('NEW-USDT-PERP', '0', '0'), m)).toEqual([]);
    expect(only(tick('NEW-USDT-PERP', '', '0'), m)).toEqual([]);
  });

  test('symbols not in the unified format are excluded (downstream always validates with perpSymbol)', () => {
    const symbol = 'btc-usdt-PERP';
    expect(only(tick(symbol, '100', '1'), meta(symbol))).toEqual([]);
  });
});

describe('rankPerpContracts field sources', () => {
  test('base/quote/tickSize come from contract rules; price and change come from the ticker', () => {
    const [row] = rankPerpContracts(
      [tick('SOL-USDC-PERP', '200', '3')],
      [meta('SOL-USDC-PERP', { tickSize: '0.001' })],
    );
    expect(row).toEqual({
      symbol: 'SOL-USDC-PERP',
      base: 'SOL',
      quote: 'USDC',
      tickSize: '0.001',
      last: '200',
      change24hPct: '1.00',
      turnover24h: '600',
    });
  });
});

describe('searchPerpContracts', () => {
  const list = (...symbols: string[]) =>
    rankPerpContracts(
      // Turnover decreases in the given order; used to check "keeps turnover
      // order within a tier"
      symbols.map((sym, i) => tick(sym, '1', String(symbols.length - i))),
      symbols.map((sym) => meta(sym)),
    );

  test('empty query = top N by turnover (the dropdown default view and search share one endpoint)', () => {
    const rows = searchPerpContracts(
      list('BTC-USDT-PERP', 'ETH-USDT-PERP', 'SOL-USDT-PERP'),
      '  ',
      2,
    );
    expect(rows.map((c) => c.symbol)).toEqual([
      'BTC-USDT-PERP',
      'ETH-USDT-PERP',
    ]);
  });

  test('exact coin name > coin name prefix > contract name prefix > contains, regardless of turnover order', () => {
    // Turnover order is OPUL > DOGE > OP, but searching "OP" must give OP first
    const rows = searchPerpContracts(
      list('OPUL-USDT-PERP', 'DOGE-USDT-PERP', 'OP-USDT-PERP'),
      'op',
      10,
    );
    expect(rows.map((c) => c.base)).toEqual(['OP', 'OPUL']);
  });

  test('obscure coins are searchable: matches are not limited to the "top N" (the long tail is the whole point of search)', () => {
    const all = list(
      ...Array.from({ length: 50 }, (_, i) => `C${i}-USDT-PERP`),
      'PEPE-USDT-PERP',
    );
    expect(searchPerpContracts(all, 'pepe', 30).map((c) => c.symbol)).toEqual([
      'PEPE-USDT-PERP',
    ]);
  });

  test('searching with the contract name form (BTCUSDT) also matches', () => {
    const rows = searchPerpContracts(list('BTC-USDT-PERP'), 'btcusdt', 10);
    expect(rows.map((c) => c.symbol)).toEqual(['BTC-USDT-PERP']);
  });

  test('no match means empty (the frontend shows "no matching contracts" from this)', () => {
    expect(searchPerpContracts(list('BTC-USDT-PERP'), 'zzz', 10)).toEqual([]);
  });

  test('matches beyond the limit are truncated: by match tier first, then by turnover within a tier', () => {
    const rows = searchPerpContracts(
      list('OP-USDT-PERP', 'OPUL-USDT-PERP', 'OPEN-USDT-PERP'),
      'op',
      2,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.base).toBe('OP');
    expect(rows[1]?.base).toBe('OPUL');
  });
});

describe('pickPerpContracts (watchlist tab)', () => {
  const list = (...symbols: string[]) =>
    rankPerpContracts(
      symbols.map((sym, i) => tick(sym, '1', String(symbols.length - i))),
      symbols.map((sym) => meta(sym)),
    );

  test('returned in request order, not re-sorted by turnover (the watchlist order belongs to the user)', () => {
    const all = list('BTC-USDT-PERP', 'ETH-USDT-PERP', 'SOL-USDT-PERP');
    const rows = pickPerpContracts(all, ['SOL-USDT-PERP', 'BTC-USDT-PERP']);
    expect(rows.map((c) => c.symbol)).toEqual([
      'SOL-USDT-PERP',
      'BTC-USDT-PERP',
    ]);
  });

  test('contracts not listed on this exchange are simply absent (the frontend derives the "not listed here" section by difference)', () => {
    const rows = pickPerpContracts(list('BTC-USDT-PERP'), [
      'BTC-USDT-PERP',
      'PEPE-USDT-PERP',
    ]);
    expect(rows.map((c) => c.symbol)).toEqual(['BTC-USDT-PERP']);
  });

  test('empty list means empty (an empty watchlist must not return the whole top N)', () => {
    expect(pickPerpContracts(list('BTC-USDT-PERP'), [])).toEqual([]);
  });
});
