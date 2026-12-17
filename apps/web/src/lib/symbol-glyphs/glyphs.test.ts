import { describe, expect, test } from 'bun:test';
import { CORE_FLAGS, coreFlag } from './core-flags';
import { flagUrl, pairUrl } from './flag-icons';
import { COUNTRY_FLAGS, currencyFlag } from './flags';
import { coreFlagUrl, glyphUrl } from './glyphs';

const svgOf = (url: string) =>
  decodeURIComponent(url.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''));

describe('symbol glyphs', () => {
  test('glyphs and flags are SVG data URLs, built once', () => {
    const gold = glyphUrl('gold');
    expect(gold).toStartWith('data:image/svg+xml;charset=utf-8,');
    expect(svgOf(gold)).toContain('>Au</text>');
    expect(glyphUrl('gold')).toBe(gold);
    expect(svgOf(flagUrl('USD') ?? '')).toStartWith('<svg');
    expect(flagUrl('XYZ')).toBeUndefined();
  });

  test("a pair's two flags don't share ids", () => {
    // circle-flags gives every flag `<mask id="a">`: nested unprefixed, the
    // quote flag would draw through the base flag's mask
    const svg = svgOf(pairUrl('EUR', 'USD') ?? '');
    const ids = [...svg.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const ref of svg.matchAll(/url\(#([\w-]+)\)/g)) {
      expect(ids).toContain(ref[1]);
    }
  });

  test('a pair needs both flags', () => {
    expect(pairUrl('EUR', 'XYZ')).toBeUndefined();
  });

  test("every currency Massive's forex lists has a flag", () => {
    // Its fx reference tickers, 2026-12-15 (metals excluded: they get discs)
    const listed: readonly string[] = [
      'AED',
      'AFN',
      'ALL',
      'AMD',
      'ARS',
      'AUD',
      'AWG',
      'BAM',
      'BBD',
      'BDT',
      'BHD',
      'BIF',
      'BMD',
      'BND',
      'BOB',
      'BRL',
      'BSD',
      'BTN',
      'BWP',
      'BZD',
      'CAD',
      'CDF',
      'CHF',
      'CLP',
      'CNH',
      'CNY',
      'COP',
      'CRC',
      'CUP',
      'CVE',
      'CZK',
      'DJF',
      'DKK',
      'DOP',
      'DZD',
      'EGP',
      'ETB',
      'EUR',
      'FJD',
      'GBP',
      'GHS',
      'GMD',
      'GNF',
      'GTQ',
      'GYD',
      'HKD',
      'HNL',
      'HTG',
      'HUF',
      'IDR',
      'ILS',
      'INR',
      'IQD',
      'ISK',
      'JMD',
      'JOD',
      'JPY',
      'KES',
      'KHR',
      'KMF',
      'KRW',
      'KWD',
      'KYD',
      'KZT',
      'LAK',
      'LBP',
      'LKR',
      'LRD',
      'LSL',
      'LYD',
      'MAD',
      'MDL',
      'MGA',
      'MKD',
      'MOP',
      'MUR',
      'MVR',
      'MWK',
      'MXN',
      'MYR',
      'MZN',
      'NAD',
      'NGN',
      'NIO',
      'NOK',
      'NPR',
      'NZD',
      'OMR',
      'PAB',
      'PEN',
      'PGK',
      'PHP',
      'PKR',
      'PLN',
      'PYG',
      'QAR',
      'RON',
      'RSD',
      'RUB',
      'RWF',
      'SAR',
      'SCR',
      'SDG',
      'SEK',
      'SGD',
      'SHP',
      'SOS',
      'SVC',
      'SZL',
      'THB',
      'TJS',
      'TMT',
      'TND',
      'TRY',
      'TTD',
      'TWD',
      'TZS',
      'UAH',
      'UGX',
      'USD',
      'UYU',
      'UZS',
      'VND',
      'XPF',
      'YER',
      'ZAR',
      'ZMW',
    ];
    expect(listed.filter((c) => currencyFlag(c) === undefined)).toEqual([]);
    expect(currencyFlag('EUR')).toBe(COUNTRY_FLAGS.eu);
    expect(currencyFlag('XPF')).toBe(COUNTRY_FLAGS.pf);
    expect(currencyFlag('usd')).toBeUndefined();
  });

  test("the trading charts' few flags are the full set's, one copy each (#2315 review)", () => {
    for (const [country, svg] of Object.entries(CORE_FLAGS)) {
      expect(COUNTRY_FLAGS[country]).toBe(svg);
    }
    // A handful: this file rides with every perp and option chart
    expect(JSON.stringify(CORE_FLAGS).length).toBeLessThan(2_000);
    expect(coreFlag('JPY')).toBe(currencyFlag('JPY'));
    expect(coreFlagUrl('JPY')).toBe(flagUrl('JPY'));
    // Not carried here: undefined, never another country's flag
    expect(coreFlagUrl('USD')).toBeUndefined();
    expect(coreFlagUrl('jpy')).toBeUndefined();
  });

  test('every vendored flag is one plain SVG', () => {
    for (const svg of Object.values(COUNTRY_FLAGS)) {
      expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg"');
      expect(svg).toEndWith('</svg>');
      expect(svg).not.toMatch(/<script|href=|on\w+=/i);
    }
  });
});
