import { describe, expect, test } from 'bun:test';
import type { PerpContract } from '@hoko/schemas';
import { t } from '@/i18n';
import type { Watchlist } from '@/lib/watchlist-groups';
import {
  alternativesOf,
  baseOfRow,
  contractRow,
  dataRow,
  interleave,
  isPageSymbolSearchKey,
  rankVenueRows,
  sessionOfRow,
  symbolSearchChords,
  targetOfRowId,
  venueRow,
  watchSymbolOf,
  withWatchlist,
} from './markets-symbol-search';

const contract = (symbol: string, base: string): PerpContract => ({
  symbol,
  base,
  quote: 'USDT',
  tickSize: '0.1',
  last: '100.12',
  change24hPct: '1.5',
  turnover24h: '1000',
});

const okxBtc = contractRow('okx', contract('BTC-USDT-PERP', 'BTC'));
const bitgetBtc = contractRow('bitget', contract('BTC-USDT-PERP', 'BTC'));
const okxEth = contractRow('okx', contract('ETH-USDT-PERP', 'ETH'));
const binBtcPerp = venueRow('binance', {
  ticker: 'BTCUSDT.P',
  description: 'BTC / USDT Perpetual',
  type: 'futures',
});
const binBtcSpot = venueRow('binance', {
  ticker: 'BTCUSDT',
  description: 'BTC / USDT',
  type: 'crypto',
});
const hlAapl = venueRow('hyperliquid', {
  ticker: 'xyz:AAPL',
  description: 'Apple',
  type: 'futures',
});

describe('rows (#2286)', () => {
  test('ids carry venue and symbol, a HIP-3 colon included', () => {
    expect(targetOfRowId('hyperliquid:xyz:AAPL')).toEqual({
      venue: 'hyperliquid',
      symbol: 'xyz:AAPL',
    });
    expect(targetOfRowId('okx:')).toBeNull();
    expect(targetOfRowId(':BTC')).toBeNull();
  });

  test('our contracts: display ticker, price on its tick, change', () => {
    expect(okxBtc).toMatchObject({
      id: 'okx:BTC-USDT-PERP',
      // TradingView's perp form on this page (#2293)
      ticker: 'BTCUSDT.P',
      kind: 'perp',
      price: '100.1',
      changePct: 1.5,
      turnover24h: 1000,
    });
  });

  test('turnover: unknown is left out, not shown as zero', () => {
    const none = contractRow('okx', {
      ...contract('BTC-USDT-PERP', 'BTC'),
      turnover24h: '0',
    });
    expect(none).not.toHaveProperty('turnover24h');
    expect(binBtcPerp).not.toHaveProperty('turnover24h');
    expect(
      venueRow('hyperliquid', { ticker: 'BTC', type: 'futures' }, 2e9),
    ).toMatchObject({ turnover24h: 2e9 });
  });

  test('Binance: perps and USDT spot; other quotes left out', () => {
    expect(binBtcPerp).toMatchObject({ ticker: 'BTCUSDT.P', kind: 'perp' });
    expect(binBtcSpot).toMatchObject({ ticker: 'BTCUSDT', kind: 'spot' });
    expect(
      venueRow('binance', {
        ticker: 'BTCFDUSD',
        description: 'BTC / FDUSD',
        type: 'crypto',
      }),
    ).toBeNull();
  });

  test('Hyperliquid perps read with their USDC quote (#2293)', () => {
    expect(hlAapl?.ticker).toBe('xyz:AAPLUSDC.P');
    expect(
      venueRow('hyperliquid', {
        ticker: 'BTC',
        description: 'BTC / USD Perpetual',
        type: 'futures',
      })?.ticker,
    ).toBe('BTCUSDC.P');
  });

  test('base and watch key across spellings', () => {
    if (!binBtcPerp || !binBtcSpot || !hlAapl) throw new Error('rows');
    expect(baseOfRow(binBtcPerp)).toBe('BTC');
    expect(baseOfRow(hlAapl)).toBe('AAPL');
    expect(watchSymbolOf(binBtcPerp)).toBe('BTC-USDT-PERP');
    expect(watchSymbolOf(hlAapl)).toBe('AAPL-USDT-PERP');
    // The watchlist holds USDT perps: spot and the USDC perp have no star
    expect(watchSymbolOf(binBtcSpot)).toBeUndefined();
    const usdc = venueRow('binance', {
      ticker: 'BTCUSDC.P',
      description: 'BTC / USDC Perpetual',
      type: 'futures',
    });
    if (!usdc) throw new Error('row');
    expect(watchSymbolOf(usdc)).toBeUndefined();
    // A base the unified symbol can't spell (lower case kept by Hyperliquid)
    const k = venueRow('hyperliquid', { ticker: 'k-PEPE', type: 'futures' });
    if (!k) throw new Error('row');
    expect(watchSymbolOf(k)).toBeUndefined();
  });

  test('venue lists: leaders first, perp before spot', () => {
    const a = venueRow('binance', {
      ticker: 'AAVEUSDT.P',
      type: 'futures',
      description: 'x',
    });
    if (!a || !binBtcPerp || !binBtcSpot) throw new Error('rows');
    expect(rankVenueRows([a, binBtcSpot, binBtcPerp]).map((r) => r.id)).toEqual(
      [binBtcPerp.id, binBtcSpot.id, a.id],
    );
  });

  test('interleave round-robins venues', () => {
    expect(
      interleave<string>([['o1', 'o2', 'o3'], ['b1'], ['x1', 'x2']]),
    ).toEqual(['o1', 'b1', 'x1', 'o2', 'x2', 'o3']);
  });
});

describe('watchlist (#2286)', () => {
  const watchlist: Watchlist = {
    symbols: ['ETH-USDT-PERP', 'BTC-USDT-PERP'],
    items: [
      { symbol: 'ETH-USDT-PERP', groupId: 'g1' },
      { symbol: 'BTC-USDT-PERP', groupId: null },
    ],
    groups: [{ id: 'g1', name: '主流' }],
  };
  const rows = [okxBtc, bitgetBtc, okxEth];

  test("each starred coin listed once, on the window's venue, in watchlist order", () => {
    const out = withWatchlist(rows, watchlist, 'bitget', ['okx', 'bitget']);
    expect(out.map((r) => [r.id, r.watched ?? false, r.watchGroup])).toEqual([
      ['okx:ETH-USDT-PERP', true, '主流'],
      ['bitget:BTC-USDT-PERP', true, ''],
      ['okx:BTC-USDT-PERP', true, undefined],
    ]);
  });

  test("falls back to the venue order when the window's venue lacks it", () => {
    const out = withWatchlist(rows, watchlist, 'binance', ['bitget', 'okx']);
    expect(out[1]?.id).toBe('bitget:BTC-USDT-PERP');
  });
});

describe('detail (#2286)', () => {
  test('other ways to trade: same base elsewhere, not itself', () => {
    if (!binBtcPerp || !binBtcSpot) throw new Error('rows');
    const all = [okxBtc, bitgetBtc, okxEth, binBtcPerp, binBtcSpot];
    expect(alternativesOf(okxBtc, all).map((r) => r.id)).toEqual([
      'bitget:BTC-USDT-PERP',
      'binance:BTCUSDT.P',
      'binance:BTCUSDT',
    ]);
  });

  test("crypto trades 24/7; a stock perp shows its underlying's session", () => {
    expect(sessionOfRow(okxBtc, Date.now())).toEqual({ session: 'always' });
    if (!hlAapl) throw new Error('row');
    // Wednesday 2026-12-16 15:00 UTC = 10:00 New York, regular hours
    const open = Date.parse('2026-12-16T15:00:00Z');
    expect(sessionOfRow(hlAapl, open)).toEqual({
      session: 'regular',
      underlyingSession: true,
    });
    // Sunday: closed
    const sunday = Date.parse('2026-12-20T15:00:00Z');
    expect(sessionOfRow(hlAapl, sunday).session).toBe('closed');
  });
});

describe('market-data rows (#2285)', () => {
  test('an index the plan refuses (#2311): listed, marked, not openable', () => {
    const spx = {
      ticker: 'SPX',
      description: 'S&P 500',
      type: 'index' as const,
    };
    expect(dataRow('index', spx, true).unavailable).toBe(
      t('markets-search-plan-lacks-row'),
    );
    expect(dataRow('index', spx).unavailable).toBeUndefined();
  });

  test('the id loads the class venue; the row lists under its listing venue', () => {
    const r = dataRow('stock', {
      ticker: 'AAPL',
      description: 'Apple Inc.',
      type: 'stock',
      prefix: 'NASDAQ',
    });
    expect(r).toMatchObject({
      id: 'md_stock:AAPL',
      ticker: 'AAPL',
      venue: 'NASDAQ',
      category: 'stock',
      kind: 'stock',
    });
    expect(targetOfRowId(r.id)).toEqual({ venue: 'md_stock', symbol: 'AAPL' });
    // Front-month futures keep their `!`; forex has no listing venue
    expect(
      dataRow('futures', {
        ticker: 'ES1!',
        description: 'E-mini',
        type: 'futures',
        prefix: 'CME',
      }).id,
    ).toBe('md_futures:ES1!');
    expect(
      dataRow('forex', {
        ticker: 'EURUSD',
        description: 'EUR-USD',
        type: 'forex',
      }).venue,
    ).toBe('FOREX');
  });

  test('no star on a data row (the watchlist is perps)', () => {
    expect(
      watchSymbolOf(
        dataRow('stock', {
          ticker: 'AAPL',
          description: 'Apple',
          type: 'stock',
        }),
      ),
    ).toBeUndefined();
  });

  test('a stock row shows its own session; forex / futures none', () => {
    const now = Date.parse('2026-12-15T15:00:00Z'); // Tuesday 10:00 New York
    expect(
      sessionOfRow(
        dataRow('stock', {
          ticker: 'AAPL',
          description: 'Apple',
          type: 'stock',
        }),
        now,
      ).session,
    ).toBe('regular');
    expect(
      sessionOfRow(
        dataRow('forex', {
          ticker: 'EURUSD',
          description: 'EUR',
          type: 'forex',
        }),
        now,
      ),
    ).toEqual({});
  });

  test('a shared name across markets is not one underlying: SPX the index vs the SPX6900 coin', () => {
    const index = dataRow('index', {
      ticker: 'SPX',
      description: 'S&P 500',
      type: 'index',
    });
    const coinPerp = venueRow('binance', {
      ticker: 'SPXUSDT.P',
      description: 'SPX / USDT Perpetual',
      type: 'futures',
    });
    const coinHl = venueRow('hyperliquid', {
      ticker: 'SPX',
      description: 'SPX / USD Perpetual',
      type: 'futures',
    });
    if (!coinPerp || !coinHl) throw new Error('rows');
    const all = [index, coinPerp, coinHl];
    expect(alternativesOf(index, all)).toEqual([]);
    // The coin's other venues still list each other
    expect(alternativesOf(coinPerp, all).map((r) => r.id)).toEqual([
      'hyperliquid:SPX',
    ]);
  });

  test("a stock and a coin with the stock's ticker don't pair either", () => {
    const stock = dataRow('stock', {
      ticker: 'SOL',
      description: 'Emeren Group',
      type: 'stock',
    });
    const coin = contractRow('okx', contract('SOL-USDT-PERP', 'SOL'));
    expect(alternativesOf(stock, [stock, coin])).toEqual([]);
  });

  test('gold as forex pairs with the gold perps; the euro with venue EUR pairs, not a coin', () => {
    const xauusd = dataRow('forex', {
      ticker: 'XAUUSD',
      description: 'Gold',
      type: 'forex',
    });
    const xauPerp = contractRow('bitget', contract('XAU-USDT-PERP', 'XAU'));
    expect(alternativesOf(xauusd, [xauusd, xauPerp]).map((r) => r.id)).toEqual([
      'bitget:XAU-USDT-PERP',
    ]);
    const eurusd = dataRow('forex', {
      ticker: 'EURUSD',
      description: 'Euro',
      type: 'forex',
    });
    const eurSpot = venueRow('binance', {
      ticker: 'EURUSDT',
      description: 'EUR / USDT',
      type: 'crypto',
    });
    if (!eurSpot) throw new Error('row');
    expect(alternativesOf(eurusd, [eurusd, eurSpot]).map((r) => r.id)).toEqual([
      'binance:EURUSDT',
    ]);
  });

  test('AAPL the stock lists the AAPL perps as other ways to trade it', () => {
    const stock = dataRow('stock', {
      ticker: 'AAPL',
      description: 'Apple',
      type: 'stock',
    });
    const perp = contractRow('okx', contract('AAPL-USDT-PERP', 'AAPL'));
    expect(alternativesOf(stock, [stock, perp]).map((r) => r.id)).toEqual([
      'okx:AAPL-USDT-PERP',
    ]);
  });
});

describe('⌘K anywhere on the page', () => {
  const key = (over: Partial<KeyboardEvent> = {}) =>
    ({
      key: 'k',
      code: 'KeyK',
      altKey: false,
      ctrlKey: false,
      metaKey: true,
      shiftKey: false,
      repeat: false,
      defaultPrevented: false,
      target: null,
      ...over,
    }) as KeyboardEvent;

  test('⌘K on a Mac, Ctrl+K elsewhere; the user’s rebinding wins; [] turns it off', () => {
    const chords = symbolSearchChords({});
    expect(chords).toEqual(['mod+k']);
    expect(isPageSymbolSearchKey(key(), chords, true)).toBe(true);
    expect(
      isPageSymbolSearchKey(
        key({ metaKey: false, ctrlKey: true }),
        chords,
        false,
      ),
    ).toBe(true);
    // Ctrl+K on a Mac is not ⌘K
    expect(
      isPageSymbolSearchKey(
        key({ metaKey: false, ctrlKey: true }),
        chords,
        true,
      ),
    ).toBe(false);
    const rebound = symbolSearchChords({ 'hoko.symbol-search': ['alt+s'] });
    expect(isPageSymbolSearchKey(key(), rebound, true)).toBe(false);
    expect(
      isPageSymbolSearchKey(
        key({ metaKey: false, altKey: true, key: 'ß', code: 'KeyS' }),
        rebound,
        true,
      ),
    ).toBe(true);
    expect(symbolSearchChords({ 'hoko.symbol-search': [] })).toEqual([]);
  });

  test('not while typing, not on repeat, not when the chart’s keymap already took it', () => {
    const chords = ['mod+k'];
    expect(isPageSymbolSearchKey(key({ repeat: true }), chords, true)).toBe(
      false,
    );
    expect(
      isPageSymbolSearchKey(key({ defaultPrevented: true }), chords, true),
    ).toBe(false);
    // A focused text field: the target's closest() finds the input
    const field = { closest: () => ({}) } as unknown as EventTarget;
    expect(isPageSymbolSearchKey(key({ target: field }), chords, true)).toBe(
      false,
    );
  });
});
