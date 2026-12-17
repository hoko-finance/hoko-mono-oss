import { describe, expect, test } from 'bun:test';
import {
  hasDistinctRth,
  SESSION_BASES,
  US_EQUITY_BASES,
} from '@hoko/market-hours';
import { TRADFI_BASES } from './coin-names';
import { tradFiSessionOf } from './trading-sessions';

const spec = (base: string, assetClass?: 'equity' | 'commodity') => {
  const s = tradFiSessionOf({ assetClass, base });
  if (!s) throw new Error(`no spec for ${base}`);
  return s;
};

describe('which perps get a session', () => {
  test('US stocks are NYSE, by asset class or by the hand table', () => {
    for (const base of ['AAPL', 'TSLA', 'nvda']) {
      expect(tradFiSessionOf({ assetClass: 'equity', base })?.id).toBe(
        'us-equity',
      );
      // Bitget: no asset class, the hand table says TradFi
      expect(tradFiSessionOf({ assetClass: undefined, base })?.id).toBe(
        'us-equity',
      );
    }
  });

  test('SK hynix, gold, Brent and the Nikkei are not US stocks', () => {
    expect(spec('SKHYNIX', 'equity').id).toBe('krx-equity');
    // Its Nasdaq ADR is a US stock: Bitget files it with no asset class
    expect(spec('SKHY', 'equity').id).toBe('us-equity');
    expect(tradFiSessionOf({ assetClass: undefined, base: 'SKHY' })?.id).toBe(
      'us-equity',
    );
    expect(spec('XAU', 'commodity').id).toBe('cme-globex');
    expect(spec('BZ').id).toBe('ice-brent');
    // OKX files JP225 under equities (instCategory 3): the base decides
    expect(spec('JP225', 'equity').id).toBe('ose-nikkei');
    for (const base of ['SKHYNIX', 'XAU', 'JP225', 'BZ']) {
      expect(US_EQUITY_BASES as readonly string[]).not.toContain(base);
    }
  });

  test('crypto has none, except BTC / ETH on their US ETF’s hours (#1950)', () => {
    for (const assetClass of [undefined, 'crypto'] as const) {
      expect(tradFiSessionOf({ assetClass, base: 'BTC' })?.tv).toBe(
        'NASDAQ:IBIT',
      );
      expect(tradFiSessionOf({ assetClass, base: 'ETH' })?.tv).toBe(
        'NASDAQ:ETHA',
      );
      expect(tradFiSessionOf({ assetClass, base: 'SOL' })).toBeNull();
    }
    // The exchange says crypto: trust it over the base's name
    expect(tradFiSessionOf({ assetClass: 'crypto', base: 'AAPL' })).toBeNull();
  });

  test('a TradFi underlying outside the table trades around the clock', () => {
    // OKX lists ORCL as a stock; we have no spec for it
    expect(tradFiSessionOf({ assetClass: 'equity', base: 'ORCL' })).toBeNull();
    expect(
      tradFiSessionOf({ assetClass: 'commodity', base: 'H100' }),
    ).toBeNull();
  });

  test('every hand-listed TradFi base has a spec, and nothing else does', () => {
    expect([...SESSION_BASES].sort()).toEqual([...TRADFI_BASES].sort());
  });

  test('every market in the table has an RTH to switch to (Brent since #1948)', () => {
    for (const base of SESSION_BASES) {
      expect(hasDistinctRth(spec(base))).toBe(true);
    }
  });

  test('the US ETFs and stocks of #1948 on Bitget (no asset class) are NYSE', () => {
    for (const base of [
      'QQQ',
      'TQQQ',
      'SQQQ',
      'SOXL',
      'SOXS',
      'AMD',
      'CRCL',
      'ANT',
    ]) {
      expect(tradFiSessionOf({ assetClass: undefined, base })?.id).toBe(
        'us-equity',
      );
    }
  });
});
