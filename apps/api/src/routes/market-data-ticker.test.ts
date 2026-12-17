import { describe, expect, test } from 'bun:test';
import { tickerParam } from './market-data';

/**
 * The ticker is a path segment of the vendor URL, so it must never be or
 * hold a dot segment (PR #2301 review): `..` collapsed
 * `/v2/stocks/../bars` to `/v2/bars` under URL parsing
 */
describe('market-data ticker parameter', () => {
  test.each([
    'AAPL',
    'BRK.B',
    'BRK-B',
    'ES1!',
    '6E1!',
    'EURUSD',
    'SPX',
    'brk.b',
  ])('%s passes', (tk) => {
    expect(tickerParam.safeParse(tk).success).toBe(true);
  });

  test.each(['.', '..', '.A', 'A.', 'A..B', 'A.!', '-A', '!', 'A/B', ''])(
    '%s is refused',
    (tk) => {
      expect(tickerParam.safeParse(tk).success).toBe(false);
    },
  );

  test('what passes never resolves out of its path segment', () => {
    for (const tk of ['AAPL', 'BRK.B', 'ES1!', '6E1!']) {
      const url = new URL(
        `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(tk)}/bars`,
      );
      expect(url.pathname).toBe(`/v2/stocks/${tk}/bars`);
    }
  });
});
