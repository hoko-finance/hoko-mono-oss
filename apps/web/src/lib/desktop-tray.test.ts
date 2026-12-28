import { describe, expect, test } from 'bun:test';
import type { PerpContract } from '@hoko/schemas';
import { pickTrayRow, trayTickOf } from './desktop-tray';

const row = (symbol: string, last: string, tickSize = '0.1'): PerpContract => ({
  symbol,
  base: symbol.split('-')[0] ?? symbol,
  quote: 'USDT',
  tickSize,
  last,
  change24hPct: '0',
  turnover24h: '0',
});

const ROWS = [row('BTC-USDT-PERP', '98123.45'), row('ETH-USDT-PERP', '3456.7')];

describe('the tray price (#2338)', () => {
  test('auto is the first watchlist contract listed here', () => {
    expect(pickTrayRow(ROWS, 'auto')?.symbol).toBe('BTC-USDT-PERP');
    expect(pickTrayRow([], 'auto')).toBeNull();
  });

  test('a picked contract, or nothing when it is not listed here', () => {
    expect(pickTrayRow(ROWS, 'ETH-USDT-PERP')?.symbol).toBe('ETH-USDT-PERP');
    expect(pickTrayRow(ROWS, 'SOL-USDT-PERP')).toBeNull();
    expect(pickTrayRow(ROWS, 'off')).toBeNull();
  });

  test('the text is the base coin and the last price truncated to the tick', () => {
    expect(trayTickOf(ROWS[0] ?? null)).toEqual({
      symbol: 'BTC',
      price: '98,123.4',
      change: '+0.00%',
    });
    const down = { ...row('BTC-USDT-PERP', '1'), change24hPct: '-0.7' };
    expect(trayTickOf(down)?.change).toBe('-0.70%');
    // Unknown: the price alone, not a dash the shell would refuse
    expect(trayTickOf({ ...down, change24hPct: 'x' })).toEqual({
      symbol: 'BTC',
      price: '1.0',
    });
    expect(trayTickOf(row('BTC-USDT-PERP', 'x'))).toBeNull();
    expect(trayTickOf(null)).toBeNull();
  });
});
