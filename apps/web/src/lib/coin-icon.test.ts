import { describe, expect, test } from 'bun:test';
import { coinIconUrl } from './coin-icon';

describe('coinIconUrl', () => {
  test('verified majors get an icon', () => {
    expect(coinIconUrl('BTC')).toBe(
      'https://cdn.jsdelivr.net/npm/cryptocurrency-icons@0.18.1/svg/color/btc.svg',
    );
    expect(coinIconUrl(' eth ')).toMatch(/\/eth\.svg$/);
  });

  test('ticker collisions in the icon package get none', () => {
    // The package's `ant` is Aragon, not Bitget's ANT; its `ong` is
    // SoMee.Social, not Ontology Gas
    expect(coinIconUrl('ANT')).toBeUndefined();
    expect(coinIconUrl('ONG')).toBeUndefined();
  });

  test('unknown or malformed bases get none', () => {
    expect(coinIconUrl('HYPE')).toBeUndefined();
    expect(coinIconUrl('1000PEPE')).toBeUndefined();
    expect(coinIconUrl('../x')).toBeUndefined();
    expect(coinIconUrl('')).toBeUndefined();
  });
});
