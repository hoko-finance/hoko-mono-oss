import { describe, expect, test } from 'bun:test';
import {
  baseOfMarket,
  isOwnVenue,
  MARKETS_EXCHANGES,
  parseMarketsSymbol,
  venueSymbolFor,
} from '@/components/markets/markets-chart';
import { EXTRA_VENUES } from './venues';

describe('「行情」: Binance / Hyperliquid through Vela’s sources', () => {
  test('listed after our venues, before the market-data classes (#2285)', () => {
    expect(MARKETS_EXCHANGES).toEqual([
      'okx',
      'bitget',
      'binance',
      'hyperliquid',
      'md_stock',
      'md_etf',
      'md_forex',
      'md_futures',
      'md_index',
    ]);
  });

  test('their windows parse, Hyperliquid’s builder dexes included', () => {
    expect(parseMarketsSymbol('binance:BTCUSDT.P')).toEqual({
      exchange: 'binance',
      symbol: 'BTCUSDT.P',
    });
    expect(parseMarketsSymbol('hyperliquid:xyz:TSLA')).toEqual({
      exchange: 'hyperliquid',
      symbol: 'xyz:TSLA',
    });
  });

  test('switching a window between venues keeps its coin', () => {
    for (const from of [
      { exchange: 'okx', symbol: 'ETH-USDT-PERP' },
      { exchange: 'binance', symbol: 'ETHUSDT.P' },
      { exchange: 'hyperliquid', symbol: 'ETH' },
    ]) {
      const base = baseOfMarket(from);
      expect(base).toBe('ETH');
      expect(venueSymbolFor('bitget', base)).toBe('ETH-USDT-PERP');
      expect(venueSymbolFor('binance', base)).toBe('ETHUSDT.P');
      expect(venueSymbolFor('hyperliquid', base)).toBe('ETH');
    }
  });

  // No trade jump, no price alerts: the perps page can't trade them and the
  // engine has no market data for them
  test('not our venues', () => {
    for (const v of EXTRA_VENUES) expect(isOwnVenue(v.id)).toBe(false);
  });
});
