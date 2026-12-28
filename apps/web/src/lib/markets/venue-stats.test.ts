import { describe, expect, test } from 'bun:test';
import type { Ticker } from '@hoko/schemas';
import {
  binanceStats,
  hyperliquidStats,
  statsAt,
  statsOfTicker,
} from './venue-stats';

const okx = {
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  last: '50000',
  bid: '0',
  ask: '0',
  markPrice: '50010',
  open24h: '40000',
  high24h: '51000',
  low24h: '39000',
  volume24h: '100',
  openInterest: '10',
  change24hPct: '25.00',
  ts: 1,
} satisfies Ticker;

describe('our own venues', () => {
  test('turnover approximated where the venue gives none, open interest at the mark', () => {
    expect(statsOfTicker(okx)).toEqual({
      last: 50000,
      changePct: 25,
      open24h: 40000,
      turnover24h: 5_000_000,
      openInterest: 500_100,
    });
    expect(statsOfTicker({ ...okx, turnover24h: '4700000' }).turnover24h).toBe(
      4_700_000,
    );
  });

  test('a figure the ticker lacks is missing, not zero', () => {
    const { openInterest: _o, ...bare } = okx;
    const s = statsOfTicker({ ...bare, volume24h: '0' });
    expect(s.openInterest).toBeUndefined();
    expect(s.turnover24h).toBeUndefined();
  });
});

describe('Binance', () => {
  // Field names from the samples in ccxt's binance.js
  const ticker = {
    symbol: 'SUSDT',
    lastPrice: '0.3150000',
    openPrice: '0.3000000',
    highPrice: '0.3411000',
    lowPrice: '0.2971000',
    volume: '120588225',
    quoteVolume: '38709237.2289000',
  };

  test('perp: with open interest in dollars', () => {
    const s = binanceStats(ticker, { symbol: 'SUSDT', openInterest: '1000' });
    expect(s.changePct).toBeCloseTo(5);
    expect(s.turnover24h).toBe(38709237.2289);
    expect(s.openInterest).toBeCloseTo(315);
  });

  test('not quoted in dollars: no dollar amounts, prices stay', () => {
    const s = binanceStats(
      { ...ticker, symbol: 'ETHBTC' },
      { openInterest: '1000' },
    );
    expect(s.turnover24h).toBeUndefined();
    expect(s.openInterest).toBeUndefined();
    expect(s.last).toBe(0.315);
  });

  test('no open interest, or an error body', () => {
    expect(binanceStats(ticker).openInterest).toBeUndefined();
    expect(binanceStats({ code: -1121 }).last).toBeUndefined();
  });
});

describe('Hyperliquid', () => {
  // Cut from a real answer, 2026-12-25
  const body = [
    { universe: [{ name: 'BTC' }, { name: 'EMPTY' }] },
    [
      {
        openInterest: '48224.4889000001',
        prevDayPx: '47126.0',
        dayNtlVlm: '2789435512.7184004784',
        markPx: '49460.0',
        midPx: '49462.5',
      },
      { openInterest: '0.0', prevDayPx: '1', markPx: '2', midPx: null },
    ],
  ];

  test('by coin', () => {
    const s = hyperliquidStats(body);
    expect(s.BTC?.last).toBe(49462.5);
    expect(s.BTC?.changePct).toBeCloseTo(4.957, 2);
    expect(s.BTC?.openInterest).toBeCloseTo(48224.4889000001 * 49460);
    // An empty book: the mark; no turnover, no open interest
    expect(s.EMPTY).toEqual({
      last: 2,
      open24h: 1,
      changePct: 100,
      turnover24h: undefined,
      openInterest: undefined,
    });
    expect(hyperliquidStats(null)).toEqual({});
  });

  test('a newer price moves the change with it', () => {
    const s = hyperliquidStats(body).BTC;
    expect(statsAt(s, 47126)?.changePct).toBe(0);
    expect(statsAt(s, undefined)).toBe(s);
    // Nothing known but the price (a stock window)
    expect(statsAt(undefined, 272.4)).toEqual({
      last: 272.4,
      changePct: undefined,
    });
  });
});
