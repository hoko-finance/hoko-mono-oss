import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { flagUrl, pairUrl } from '../symbol-glyphs/flag-icons';
import { glyphUrl } from '../symbol-glyphs/glyphs';
import { dataLogos, FUTURES_LOGO, INDEX_LOGO } from './data-logos';

const ON = dataLogos('cid123');
const OFF = dataLogos('');

const bf = (route: string, id: string) =>
  `https://cdn.brandfetch.io/${route}/${id}/w/64/h/64/fallback/404/icon?c=cid123`;

describe('market-data windows (#2307)', () => {
  test('stocks and ETFs by ticker', () => {
    expect(ON.dataLogoUrl('stock', 'aapl')).toBe(bf('ticker', 'AAPL'));
    expect(ON.dataLogoUrl('etf', 'SPY')).toBe(bf('ticker', 'SPY'));
    expect(OFF.dataLogoUrl('stock', 'AAPL')).toBeUndefined();
  });

  test('forex: the two flags, a metal its disc, an unknown currency none', () => {
    expect(ON.dataLogoUrl('forex', 'EURUSD')).toBe(pairUrl('EUR', 'USD'));
    expect(OFF.dataLogoUrl('forex', 'EURUSD')).toBe(pairUrl('EUR', 'USD'));
    expect(ON.dataLogoUrl('forex', 'XAUUSD')).toBe(glyphUrl('gold'));
    expect(ON.dataLogoUrl('forex', 'USDXYZ')).toBeUndefined();
    expect(ON.dataLogoUrl('forex', 'EURUS')).toBeUndefined();
  });

  test('futures by root', () => {
    expect(ON.dataLogoUrl('futures', 'ES1!')).toBe(
      bf('domain', 'spglobal.com'),
    );
    expect(ON.dataLogoUrl('futures', 'RTY1!')).toBe(
      bf('domain', 'ftserussell.com'),
    );
    expect(ON.dataLogoUrl('futures', 'GC1!')).toBe(glyphUrl('gold'));
    expect(ON.dataLogoUrl('futures', '6J1!')).toBe(flagUrl('JPY'));
    expect(ON.dataLogoUrl('futures', 'ZN1!')).toBe(flagUrl('USD'));
    expect(ON.dataLogoUrl('futures', 'BTC1!')).toBe(bf('crypto', 'BTC'));
    expect(ON.dataLogoUrl('futures', 'XX1!')).toBeUndefined();
    expect(ON.dataLogoUrl('futures', 'ES')).toBeUndefined();
  });

  test("indices by provider, the country's flag without a client ID", () => {
    expect(ON.dataLogoUrl('index', 'SPX')).toBe(bf('domain', 'spglobal.com'));
    expect(ON.dataLogoUrl('index', 'NDX')).toBe(bf('domain', 'nasdaq.com'));
    expect(ON.dataLogoUrl('index', 'VIX')).toBe(bf('domain', 'cboe.com'));
    expect(OFF.dataLogoUrl('index', 'SPX')).toBe(flagUrl('USD'));
  });

  test('every table entry resolves to an icon', () => {
    for (const root of Object.keys(FUTURES_LOGO)) {
      expect(ON.dataLogoUrl('futures', `${root}1!`)).toBeString();
    }
    for (const t of Object.keys(INDEX_LOGO)) {
      expect(OFF.dataLogoUrl('index', t)).toBeString();
    }
  });
});

describe('the flag table stays off the trading charts (#2315 review)', () => {
  // flags.ts is 81 KB (19 KB gzipped). Imported from lib/symbol-logo.ts it
  // shipped with every perp and option chart, which never draw a currency
  // pair. Static imports only reach it through the two files below
  const SRC = join(import.meta.dir, '../..');
  const HEAVY =
    /from '[^']*(?:symbol-glyphs\/(?:flags|flag-icons)|markets\/data-logos|\.\/(?:flags|flag-icons|data-logos))'/;
  const ALLOWED = [
    'lib/symbol-glyphs/flags.ts',
    'lib/symbol-glyphs/flag-icons.ts',
    'lib/markets/data-logos.ts',
  ];

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return sources(path);
      return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)
        ? [path]
        : [];
    });
  }

  test('only the Markets page imports the flag table, the pairs or these logos', () => {
    const importers = sources(SRC)
      .filter((f) => HEAVY.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f))
      .filter((f) => !ALLOWED.includes(f));
    expect(importers.length).toBeGreaterThan(0);
    expect(
      importers.filter((f) => !f.startsWith('components/markets/')),
    ).toEqual([]);
  });

  test("the trading charts' logo modules import neither", () => {
    for (const f of [
      'lib/symbol-logo.ts',
      'lib/symbol-glyphs/glyphs.ts',
      'lib/symbol-glyphs/core-flags.ts',
    ]) {
      expect(HEAVY.test(readFileSync(join(SRC, f), 'utf8'))).toBe(false);
    }
  });
});
