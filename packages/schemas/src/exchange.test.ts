import { describe, expect, test } from 'bun:test';
import {
  entryOrderSnapshot,
  isOptionListed,
  optionPerpRefSymbol,
  optionSettlesOf,
  optionUnderlyingsOf,
} from './index';

describe('option underlying lists declared per exchange (#753)', () => {
  test('Deribit opens SOL/XRP/HYPE, USD-margined only; OKX still has only BTC/ETH', () => {
    expect(optionUnderlyingsOf('deribit')).toEqual([
      'BTC',
      'ETH',
      'SOL',
      'XRP',
      'HYPE',
    ]);
    expect(optionUnderlyingsOf('okx')).toEqual(['BTC', 'ETH']);
    expect(optionSettlesOf('deribit', 'SOL')).toEqual(['usd']);
    expect(optionSettlesOf('deribit', 'BTC')).toEqual(['coin', 'usd']);
  });

  test('isOptionListed: exchange × underlying × settlement', () => {
    expect(isOptionListed('deribit', 'XRP', 'usd')).toBe(true);
    expect(isOptionListed('deribit', 'XRP', 'coin')).toBe(false);
    expect(isOptionListed('okx', 'SOL')).toBe(false);
    expect(isOptionListed('deribit', 'AVAX')).toBe(false);
    // Exchanges without options are always false
    expect(isOptionListed('bitget', 'BTC')).toBe(false);
  });

  test('perp reference price: Deribit underlyings without a coin-margined listing use the USDC linear perp', () => {
    expect(optionPerpRefSymbol('okx', 'BTC')).toBe('BTC-USDT-PERP');
    expect(optionPerpRefSymbol('deribit', 'BTC')).toBe('BTC-USD-PERP');
    expect(optionPerpRefSymbol('deribit', 'SOL')).toBe('SOL-USDC-PERP');
    expect(optionPerpRefSymbol('deribit', 'HYPE')).toBe('HYPE-USDC-PERP');
  });

  test('entry trigger order snapshot accepts new underlyings (previously pinned to BTC/ETH, failing to parse only at trigger time)', () => {
    const snap = entryOrderSnapshot.safeParse({
      underlying: 'SOL',
      settle: 'usd',
      expiryTs: 1_790_755_200_000,
      symbol: 'SOL_USDC-30SEP26-102-C',
      side: 'buy',
      quantity: '10',
    });
    const issues = snap.success
      ? []
      : snap.error.issues.map((i) => i.path.join('.'));
    expect(issues).not.toContain('underlying');
  });
});
