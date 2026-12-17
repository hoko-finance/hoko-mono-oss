import { describe, expect, test } from 'bun:test';
import { marketsTicker } from './ticker';

describe('marketsTicker (#2293)', () => {
  test('our perps: X-Q-PERP → XQ.P, stock perps included', () => {
    expect(marketsTicker('okx', 'BTC-USDT-PERP')).toBe('BTCUSDT.P');
    expect(marketsTicker('bitget', 'AAPL-USDT-PERP')).toBe('AAPLUSDT.P');
    expect(marketsTicker('okx', 'BTC-USDC-PERP')).toBe('BTCUSDC.P');
  });

  test('Binance: the perp already has .P, spot stays bare', () => {
    expect(marketsTicker('binance', 'BTCUSDT.P')).toBe('BTCUSDT.P');
    expect(marketsTicker('binance', 'BTCUSDT')).toBe('BTCUSDT');
  });

  test('Hyperliquid perps get their USDC quote; spot pairs stay', () => {
    expect(marketsTicker('hyperliquid', 'BTC')).toBe('BTCUSDC.P');
    expect(marketsTicker('hyperliquid', 'xyz:AAPL')).toBe('xyz:AAPLUSDC.P');
    expect(marketsTicker('hyperliquid', 'PURR/USDC')).toBe('PURR/USDC');
    expect(marketsTicker('hyperliquid', '@1')).toBe('@1');
  });

  test('settles: a shown ticker maps to itself', () => {
    for (const [v, s] of [
      ['okx', 'BTC-USDT-PERP'],
      ['binance', 'BTCUSDT.P'],
      ['hyperliquid', 'BTC'],
    ] as const) {
      const once = marketsTicker(v, s);
      expect(marketsTicker(v, once)).toBe(once);
    }
  });
});
