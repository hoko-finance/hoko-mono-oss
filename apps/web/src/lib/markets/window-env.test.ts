import { describe, expect, test } from 'bun:test';
import type { ExchangeAccount } from '@hoko/schemas';
import {
  docToSave,
  docWithEnv,
  isDemoSymbol,
  savedSymbolOf,
  symbolWithEnv,
  venueEnvOf,
  WATCH_ENV,
} from './window-env';

const account = (id: string, simulated: boolean, exchange = 'okx') =>
  ({ id, exchange, simulated, status: 'active' }) as ExchangeAccount;

describe('venueEnvOf', () => {
  // The list is newest first; the earliest bound is the default
  const accounts = [account('demo', true), account('live', false)];

  test('the picked account decides the feed', () => {
    expect(venueEnvOf('okx', accounts, 'demo', false)).toEqual({
      accountId: 'demo',
      simulated: true,
    });
    expect(venueEnvOf('okx', accounts, undefined, false)).toEqual({
      accountId: 'live',
      simulated: false,
    });
  });

  test('watching only, no account, or accounts not loaded: live, nothing traded', () => {
    expect(venueEnvOf('okx', accounts, 'demo', true)).toEqual(WATCH_ENV);
    expect(venueEnvOf('bitget', accounts, undefined, false)).toEqual(WATCH_ENV);
    expect(venueEnvOf('okx', undefined, 'demo', false)).toEqual(WATCH_ENV);
  });
});

describe('symbols', () => {
  const demo = () => true;
  test('live ⇄ demo keeps the contract and the session twin', () => {
    expect(symbolWithEnv('okx:BTC-USDT-PERP', demo)).toBe(
      'okx_demo:BTC-USDT-PERP',
    );
    expect(symbolWithEnv('okx_sess:BTC-USDT-PERP', demo)).toBe(
      'okx_demo_sess:BTC-USDT-PERP',
    );
    expect(savedSymbolOf('okx_demo_sess:BTC-USDT-PERP')).toBe(
      'okx_sess:BTC-USDT-PERP',
    );
    // Already there
    expect(symbolWithEnv('okx_demo:BTC-USDT-PERP', demo)).toBe(
      'okx_demo:BTC-USDT-PERP',
    );
    expect(isDemoSymbol('okx_demo_sess:BTC-USDT-PERP')).toBe(true);
    expect(isDemoSymbol('okx_sess:BTC-USDT-PERP')).toBe(false);
    expect(isDemoSymbol(undefined)).toBe(false);
  });

  test('each venue by its own account; other sources untouched', () => {
    const okxDemo = (ex: string) => ex === 'okx';
    expect(symbolWithEnv('bitget:ETH-USDT-PERP', okxDemo)).toBe(
      'bitget:ETH-USDT-PERP',
    );
    expect(symbolWithEnv('binance:BTCUSDT.P', okxDemo)).toBe(
      'binance:BTCUSDT.P',
    );
    // An underscore of the venue's own id
    expect(symbolWithEnv('md_stock:AAPL', okxDemo)).toBe('md_stock:AAPL');
    expect(symbolWithEnv('md_stock_sess:AAPL', okxDemo)).toBe(
      'md_stock_sess:AAPL',
    );
  });
});

describe('docWithEnv', () => {
  const doc = (symbol: string) =>
    JSON.stringify({
      version: 1,
      layout: 'hoko-2',
      charts: [
        {
          id: 'm1',
          symbol,
          provider: symbol.split(':')[0],
          drawings: { a: 1 },
        },
        { id: 'm2', symbol: 'binance:BTCUSDT.P' },
      ],
    });

  test('saved = live names; opened = the account’s feed; nothing else changes', () => {
    const saved = doc('okx:BTC-USDT-PERP');
    const open = doc('okx_demo:BTC-USDT-PERP');
    expect(docToSave(open, [])).toBe(saved);
    expect(docWithEnv(saved, (ex) => ex === 'okx')).toBe(open);
  });

  test('nothing to change, or unreadable: the very same text', () => {
    const spaced = '{ "charts": [ { "symbol": "okx:BTC-USDT-PERP" } ] }';
    expect(docToSave(spaced, ['x'])).toBe(spaced);
    expect(docToSave('not json', ['x'])).toBe('not json');
    expect(docToSave('{}', ['x'])).toBe('{}');
    expect(docWithEnv(spaced, () => false)).toBe(spaced);
  });

  test('a trading window’s layers are not saved, the user’s indicators are', () => {
    const natives = [
      'volume',
      { type: 'hoko-orders', inputs: { chart: 'markets:m1' } },
      { type: 'sma', inputs: { length: 9 } },
      'hoko-overlay',
    ];
    const raw = JSON.stringify({
      charts: [{ id: 'm1', indicators: { natives, extra: 1 } }],
    });
    expect(
      JSON.parse(docToSave(raw, ['hoko-overlay', 'hoko-orders'])).charts[0]
        .indicators,
    ).toEqual({
      natives: ['volume', { type: 'sma', inputs: { length: 9 } }],
      extra: 1,
    });
  });
});
