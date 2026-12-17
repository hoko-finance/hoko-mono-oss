import { describe, expect, test } from 'bun:test';
import { TRADFI_BASES } from './coin-names';
import { coreFlag } from './symbol-glyphs/core-flags';
import { flagUrl } from './symbol-glyphs/flag-icons';
import { glyphUrl } from './symbol-glyphs/glyphs';
import { symbolLogos, TRADFI_LOGO } from './symbol-logo';

const ON = symbolLogos('cid123');
const OFF = symbolLogos('');

const bf = (route: string, id: string) =>
  `https://cdn.brandfetch.io/${route}/${id}/w/64/h/64/fallback/404/icon?c=cid123`;

describe('with a Brandfetch client ID', () => {
  test('coins go to the crypto route', () => {
    expect(ON.baseLogoUrl('btc')).toBe(bf('crypto', 'BTC'));
    // crypto/ETH is black on transparent; the project's domain is the
    // violet mark
    expect(ON.baseLogoUrl('ETH')).toBe(bf('domain', 'ethereum.org'));
    expect(ON.baseLogoUrl(' HYPE ')).toBe(bf('crypto', 'HYPE'));
  });

  test('a venue multiplier is dropped, a leading 1 in a name is not', () => {
    expect(ON.baseLogoUrl('1000PEPE')).toBe(bf('crypto', 'PEPE'));
    expect(ON.baseLogoUrl('1000000MOG')).toBe(bf('crypto', 'MOG'));
    expect(ON.baseLogoUrl('1MBABYDOGE')).toBe(bf('crypto', 'BABYDOGE'));
    expect(ON.baseLogoUrl('1INCH')).toBe(bf('crypto', '1INCH'));
  });

  test('a TradFi base never falls through to the crypto route', () => {
    // crypto/ANT is another project's mark; Bitget's ANT is Anthropic, which
    // has no listing — its domain has the mark
    expect(ON.baseLogoUrl('ANT')).toBe(bf('domain', 'anthropic.com'));
    expect(ON.baseLogoUrl('AAPL')).toBe(bf('ticker', 'AAPL'));
    expect(ON.baseLogoUrl('SKHYNIX')).toBe(bf('ticker', 'SKHY'));
    expect(ON.baseLogoUrl('XAU')).toBe(glyphUrl('gold'));
    expect(ON.baseLogoUrl('CL')).toBe(glyphUrl('wti'));
    expect(ON.baseLogoUrl('BZ')).toBe(glyphUrl('brent'));
    expect(ON.baseLogoUrl('JP225')).toBe(bf('domain', 'jpx.co.jp'));
  });

  test('every TradFi base has a decided logo', () => {
    expect(Object.keys(TRADFI_LOGO).sort()).toEqual([...TRADFI_BASES].sort());
  });

  test('a prefixed (sub-market) base gets a logo only as a known equity', () => {
    expect(ON.baseLogoUrl('AAPL', { prefixed: true })).toBe(
      bf('ticker', 'AAPL'),
    );
    expect(ON.baseLogoUrl('GOLD', { prefixed: true })).toBeUndefined();
    expect(ON.baseLogoUrl('XYZ100', { prefixed: true })).toBeUndefined();
  });

  test('stock and ETF tickers, class shares with a dash', () => {
    expect(ON.equityLogoUrl('spy')).toBe(bf('ticker', 'SPY'));
    expect(ON.equityLogoUrl('BRK.B')).toBe(bf('ticker', 'BRK-B'));
  });

  test('nothing outside letters and digits reaches the URL', () => {
    expect(ON.baseLogoUrl('../x')).toBeUndefined();
    expect(ON.baseLogoUrl('')).toBeUndefined();
    expect(ON.equityLogoUrl('A/B')).toBeUndefined();
    expect(ON.equityLogoUrl('A?c=x')).toBeUndefined();
  });

  test('the client ID is encoded into the query', () => {
    expect(symbolLogos('a&b').baseLogoUrl('BTC')).toEndWith('?c=a%26b');
  });
});

describe('without a client ID', () => {
  test('coins keep the pinned icon set, its allowlist included', () => {
    expect(OFF.baseLogoUrl('BTC')).toBe(
      'https://cdn.jsdelivr.net/npm/cryptocurrency-icons@0.18.1/svg/color/btc.svg',
    );
    expect(OFF.baseLogoUrl('HYPE')).toBeUndefined();
  });

  test('stocks and ETFs get none', () => {
    expect(OFF.baseLogoUrl('AAPL')).toBeUndefined();
    expect(OFF.equityLogoUrl('SPY')).toBeUndefined();
  });
});

describe('own icons on the trading charts (#2307)', () => {
  test("JP225 without a client ID: Japan's flag, the same icon the full set gives", () => {
    expect(OFF.baseLogoUrl('JP225')).toBe(flagUrl('JPY'));
    expect(OFF.baseLogoUrl('JP225')).toBeString();
  });

  test('every TradFi entry resolves, with and without a client ID', () => {
    // Without the full flag table (#2315 review): an `orFlag` this file's
    // core flags don't carry would silently lose its icon
    for (const [base, src] of Object.entries(TRADFI_LOGO)) {
      expect(src).not.toBeNull();
      expect(ON.baseLogoUrl(base)).toBeString();
      if (src && 'orFlag' in src && src.orFlag) {
        expect(coreFlag(src.orFlag)).toBeString();
        expect(OFF.baseLogoUrl(base)).toBeString();
      }
    }
  });
});
