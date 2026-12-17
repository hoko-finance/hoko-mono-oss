import { describe, expect, test } from 'bun:test';
import { optionSettlesOf, optionUnderlyingsOf } from '@hoko/schemas';
import { hostOptionSettles, hostOptionUnderlyings } from './host-options';

describe('option chains per host (epic #1997)', () => {
  test('live: every chain the exchange lists', () => {
    for (const ex of ['okx', 'deribit'] as const) {
      expect(hostOptionUnderlyings(ex, false)).toEqual(optionUnderlyingsOf(ex));
      for (const u of optionUnderlyingsOf(ex))
        expect(hostOptionSettles(ex, u, false)).toEqual(optionSettlesOf(ex, u));
    }
  });

  test('paper: coin-margined BTC / ETH only — the wallet holds no USDC', () => {
    for (const ex of ['okx', 'deribit'] as const) {
      expect(hostOptionUnderlyings(ex, true)).toEqual(['BTC', 'ETH']);
      expect(hostOptionSettles(ex, 'BTC', true)).toEqual(['coin']);
      expect(hostOptionSettles(ex, 'ETH', true)).toEqual(['coin']);
    }
    // Deribit's SOL is USDC-settled only: nothing to offer on paper
    expect(hostOptionSettles('deribit', 'SOL', true)).toEqual([]);
  });
});
