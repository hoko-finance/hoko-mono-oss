import { describe, expect, test } from 'bun:test';
import { rawSymbolOf } from './raw-symbol';

describe('rawSymbolOf', () => {
  test('maps through each adapter’s own converter', () => {
    expect(
      rawSymbolOf({
        exchange: 'okx',
        marketType: 'perp',
        symbol: 'BTC-USDT-PERP',
      }),
    ).toBe('BTC-USDT-SWAP');
    expect(
      rawSymbolOf({
        exchange: 'okx',
        marketType: 'option',
        symbol: 'BTC-27MAR26-70000-C',
      }),
    ).toBe('BTC-USD-260327-70000-C');
    expect(
      rawSymbolOf({
        exchange: 'bitget',
        marketType: 'perp',
        symbol: 'ETH-USDT-PERP',
      }),
    ).toBe('ETHUSDT');
    // #2194: Bitget names USDC perps BASEPERP
    expect(
      rawSymbolOf({
        exchange: 'bitget',
        marketType: 'perp',
        symbol: 'BTC-USDC-PERP',
      }),
    ).toBe('BTCPERP');
    expect(
      rawSymbolOf({
        exchange: 'deribit',
        marketType: 'option',
        symbol: 'BTC-27MAR26-70000-C',
      }),
    ).toBe('BTC-27MAR26-70000-C');
    expect(
      rawSymbolOf({
        exchange: 'deribit',
        marketType: 'perp',
        symbol: 'BTC-USD-PERP',
      }),
    ).toBe('BTC-PERPETUAL');
  });

  test('no rule → undefined, never a guess', () => {
    expect(
      rawSymbolOf({
        exchange: 'bitget',
        marketType: 'option',
        symbol: 'BTC-27MAR26-70000-C',
      }),
    ).toBeUndefined();
    expect(
      rawSymbolOf({
        exchange: 'binance',
        marketType: 'perp',
        symbol: 'BTC-USDT-PERP',
      }),
    ).toBeUndefined();
    expect(
      rawSymbolOf({ exchange: 'deribit', marketType: 'perp', symbol: 'junk' }),
    ).toBeUndefined();
  });
});
