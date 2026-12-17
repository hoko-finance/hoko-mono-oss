import { describe, expect, test } from 'bun:test';
import { readPerpUrlTarget } from '@/lib/perp-url-target';
import {
  baseOfMarket,
  isOwnVenue,
  marketsPopoutSearch,
  parseMarketsPopout,
  parseMarketsSymbol,
  perpsTradeUrl,
  venueSymbolFor,
} from './markets-chart';
import { venueBase, venuePerps } from './venue-picker';

/*
 * Our venues. What the extra venues (Binance / Hyperliquid) add is checked
 * beside them, in lib/markets/venues.test.ts
 */

describe('markets windows ⇄ the perps page', () => {
  test('a window symbol splits into exchange and contract; unknown venues and demo providers are not ours', () => {
    expect(parseMarketsSymbol('okx:BTC-USDT-PERP')).toEqual({
      exchange: 'okx',
      symbol: 'BTC-USDT-PERP',
    });
    expect(parseMarketsSymbol('bitget:ETH-USDT-PERP')).toEqual({
      exchange: 'bitget',
      symbol: 'ETH-USDT-PERP',
    });
    // Live prices only: a demo provider name isn't a window of this page
    // A window in ETH / RTH sits on the venue's session twin (#1950):
    // same exchange, same contract
    expect(parseMarketsSymbol('okx_sess:AAPL-USDT-PERP')).toEqual({
      exchange: 'okx',
      symbol: 'AAPL-USDT-PERP',
    });
    expect(parseMarketsSymbol('okx_demo_sess:BTC-USDT-PERP')).toBeNull();
    expect(parseMarketsSymbol('okx_demo:BTC-USDT-PERP')).toBeNull();
    expect(parseMarketsSymbol('deribit:BTC-PERPETUAL')).toBeNull();
    expect(parseMarketsSymbol('BTC-USDT-PERP')).toBeNull();
    expect(parseMarketsSymbol(undefined)).toBeNull();
    // Market-data classes (#2285): the venue is the class, never ours
    expect(parseMarketsSymbol('md_stock:AAPL')).toEqual({
      exchange: 'md_stock',
      symbol: 'AAPL',
    });
    expect(parseMarketsSymbol('md_futures:ES1!')).toEqual({
      exchange: 'md_futures',
      symbol: 'ES1!',
    });
    expect(isOwnVenue('md_stock')).toBe(false);
    // A stock / ETF window in ETH / RTH sits on the class's twin (#2298)
    expect(parseMarketsSymbol('md_etf_sess:SPY')).toEqual({
      exchange: 'md_etf',
      symbol: 'SPY',
    });
  });

  // The jump is only as good as the perps page's reading of it: a param it
  // ignores would land on the default contract without a word
  test('the trade URL is exactly what the perps page reads back', () => {
    for (const m of [
      { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      { exchange: 'bitget', symbol: 'SKHY-USDT-PERP' },
    ] as const) {
      const url = perpsTradeUrl(m);
      expect(url.startsWith('/perps?')).toBe(true);
      expect(readPerpUrlTarget(url.slice('/perps'.length))).toEqual(m);
    }
  });

  // Trade jump and price alerts need our api's market for the window
  test('our venues are the perps page’s', () => {
    expect(isOwnVenue('okx')).toBe(true);
    expect(isOwnVenue('bitget')).toBe(true);
    expect(isOwnVenue('deribit')).toBe(false);
  });

  test('switching between our venues keeps the coin', () => {
    const base = baseOfMarket({ exchange: 'okx', symbol: 'ETH-USDT-PERP' });
    expect(base).toBe('ETH');
    expect(venueSymbolFor('bitget', base)).toBe('ETH-USDT-PERP');
  });
});

describe('the venue picker', () => {
  test('a venue ticker’s base coin, whatever the spelling', () => {
    expect(venueBase('BTCUSDT.P')).toBe('BTC');
    expect(venueBase('ETH')).toBe('ETH');
    expect(venueBase('xyz:TSLA')).toBe('TSLA');
  });

  test('lists perpetuals only, the majors first', () => {
    const rows = venuePerps([
      { ticker: 'AAVEUSDT.P', type: 'futures' },
      { ticker: 'BTCUSDT', type: 'crypto' },
      { ticker: 'ETHUSDT.P', type: 'futures' },
      { ticker: 'BTCUSDT.P', type: 'futures' },
    ]);
    expect(rows.map((r) => r.ticker)).toEqual([
      'BTCUSDT.P',
      'ETHUSDT.P',
      'AAVEUSDT.P',
    ]);
  });
});

describe('a popped-out window (#2338)', () => {
  test('round-trips through its query', () => {
    const p = {
      symbol: 'okx_sess:AAPL-USDT-PERP',
      timeframe: '60',
      session: 'regular',
    };
    expect(
      parseMarketsPopout(new URLSearchParams(marketsPopoutSearch(p).slice(1))),
    ).toEqual(p);
    expect(
      parseMarketsPopout(new URLSearchParams('popout=okx:BTC-USDT-PERP&tf=5')),
    ).toEqual({ symbol: 'okx:BTC-USDT-PERP', timeframe: '5' });
  });

  test('anything this page cannot show is no popout', () => {
    for (const q of [
      '',
      'popout=okx:BTC-USDT-PERP',
      'popout=nowhere:BTC&tf=5',
      'popout=okx:BTC-USDT-PERP&tf=1S',
    ]) {
      expect(parseMarketsPopout(new URLSearchParams(q))).toBeNull();
    }
  });
});
