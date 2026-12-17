import type { ExchangePublicDataCatalog } from '@hoko/schemas';
import {
  assertMarketTypeSupported,
  catalogLink,
  type PublicDataProvider,
  PublicInstrumentError,
  unifiedSymbolMarketType,
} from '../../core/public-data';
import { perpIndexInstId, refToOkxInstId } from './map';

/**
 * OKX public market-data catalog (#2188). Every endpoint, parameter and
 * response field below was copied from the doc mirror
 * (`.claude/skills/okx-api/references/`, snapshot 2026-09-09) — the anchor
 * of each section sits in the comment above its entry — and every REST
 * entry is requested live by
 * `packages/exchange-adapters/conformance/public-data-smoke.ts`.
 * Don't add an entry from memory: look it up, then run the smoke.
 */

const DOCS = 'https://www.okx.com/docs-v5/en/';
const doc = (anchor: string) => `${DOCS}#${anchor}`;

const CANDLE_ROW = [
  { path: 'data[][0]', description: 'ts: bar open time (ms)' },
  { path: 'data[][1]', description: 'o: open' },
  { path: 'data[][2]', description: 'h: high' },
  { path: 'data[][3]', description: 'l: low' },
  { path: 'data[][4]', description: 'c: close' },
  {
    path: 'data[][5]',
    description:
      'vol: volume in contracts (derivatives) / base currency (spot)',
  },
  {
    path: 'data[][6]',
    description: 'volCcy: volume in base currency (derivatives) / quote (spot)',
  },
  { path: 'data[][8]', description: 'confirm: 0 = bar open, 1 = closed' },
];

const BAR_PARAM = {
  name: 'bar',
  required: false,
  description:
    'Default 1m. 1m/3m/5m/15m/30m/1H/2H/4H; 6H/12H/1D/2D/3D/1W/1M/3M open at UTC+8; append "utc" (1Dutc, 1Wutc …) for UTC-aligned bars',
};

const TIME_PAGING = [
  {
    name: 'after',
    required: false,
    description: 'Return records older than this ts (ms)',
  },
  {
    name: 'before',
    required: false,
    description:
      'Return records newer than this ts (ms); alone, returns the latest',
  },
];

export const okxPublicDataCatalog: ExchangePublicDataCatalog = {
  exchange: 'okx',
  displayName: 'OKX',
  apiVersion: 'v5',
  docsUrl: DOCS,
  docsCheckedAt: '2026-09-09',
  rest: {
    // overview.md#overview-production-trading-services. www.okx.com serves
    // the same API (Hoko's adapter uses it); US / AU users are told to use
    // us.okx.com and EEA users eea.okx.com instead.
    production: 'https://openapi.okx.com',
    demo: {
      baseUrl: 'https://openapi.okx.com',
      headers: { 'x-simulated-trading': '1' },
      notes:
        'Same host; the header switches to demo trading, which has its own order book (option books are much thinner than live).',
    },
    envelope:
      '{ "code": "0", "msg": "", "data": [...] }. code !== "0" is an error (e.g. 50011 = rate limited); HTTP 200 does not mean success. Numbers are strings.',
  },
  ws: {
    production: {
      public: 'wss://ws.okx.com:8443/ws/v5/public',
      business: 'wss://ws.okx.com:8443/ws/v5/business',
    },
    demo: {
      public: 'wss://wspap.okx.com:8443/ws/v5/public',
      business: 'wss://wspap.okx.com:8443/ws/v5/business',
    },
    notes: [
      'Candle channels (candle*, mark-price-candle*, index-candle*) live on the business URL; tickers / books / trades / funding-rate / opt-summary on public.',
      'Connection limit 3 per second per IP; 480 subscribe / unsubscribe / login requests per hour per connection.',
    ],
  },
  rateLimits: {
    summary:
      'Public REST is limited per IP, per endpoint (most 10–40 requests / 2 s; some also per instrument or instrument family). Exceeding returns code 50011.',
    details: [
      'Each endpoint lists its own limit and counting basis below.',
      'WebSocket: 3 connections / s / IP; 480 subscribe-type requests / hour / connection.',
    ],
  },
  marketTypes: ['spot', 'perp', 'option'],
  symbolRules: [
    {
      marketType: 'spot',
      variant: 'spot',
      hokoFormat: 'BASE-QUOTE',
      nativeFormat: 'BASE-QUOTE (instType SPOT)',
      rule: 'Identical.',
      examples: [
        {
          hoko: 'BTC-USDT',
          native: 'BTC-USDT',
          nativeParams: { instId: 'BTC-USDT' },
        },
      ],
    },
    {
      marketType: 'perp',
      variant: 'USDT / USDC-margined linear swap',
      hokoFormat: 'BASE-QUOTE-PERP',
      nativeFormat: 'BASE-QUOTE-SWAP (instType SWAP)',
      rule: 'Replace the -PERP suffix with -SWAP. Its index is BASE-QUOTE (the instId without the suffix).',
      examples: [
        {
          hoko: 'BTC-USDT-PERP',
          native: 'BTC-USDT-SWAP',
          nativeParams: { instId: 'BTC-USDT-SWAP' },
        },
      ],
    },
    {
      marketType: 'perp',
      variant: 'coin-margined (inverse) swap',
      hokoFormat: 'BASE-USD-PERP',
      nativeFormat: 'BASE-USD-SWAP (instType SWAP)',
      rule: 'Same suffix swap as linear; the USD quote marks the inverse family.',
      examples: [
        {
          hoko: 'BTC-USD-PERP',
          native: 'BTC-USD-SWAP',
          nativeParams: { instId: 'BTC-USD-SWAP' },
        },
      ],
    },
    {
      marketType: 'option',
      variant: 'coin-margined (inverse) option, instFamily BASE-USD',
      hokoFormat: 'BASE-DDMMMYY-STRIKE-C|P',
      nativeFormat: 'BASE-USD-YYMMDD-STRIKE-C|P (instType OPTION)',
      rule: 'Insert -USD after the underlying and rewrite the date DDMMMYY → YYMMDD. instFamily = the first two segments (BTC-USD); opt-summary expTime = the date segment.',
      examples: [
        {
          hoko: 'BTC-27MAR26-70000-C',
          native: 'BTC-USD-260327-70000-C',
          nativeParams: { instId: 'BTC-USD-260327-70000-C' },
        },
      ],
    },
    {
      marketType: 'option',
      variant: 'USD-margined (linear) option, instFamily BASE-USD_UM',
      hokoFormat: 'BASE_USD-DDMMMYY-STRIKE-C|P',
      nativeFormat: 'BASE-USD_UM-YYMMDD-STRIKE-C|P (instType OPTION)',
      rule: 'An underscore suffix _USD on the underlying selects the USD-margined family BASE-USD_UM; date rewritten as above.',
      examples: [
        {
          hoko: 'BTC_USD-27MAR26-70000-P',
          native: 'BTC-USD_UM-260327-70000-P',
          nativeParams: { instId: 'BTC-USD_UM-260327-70000-P' },
        },
      ],
    },
  ],
  categories: {
    instruments: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-instruments
        {
          id: 'instruments',
          method: 'GET',
          path: '/api/v5/public/instruments',
          summary:
            'Instrument specs: contract size, tick / lot size, expiry, strike, state.',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            {
              name: 'instType',
              required: true,
              description: 'SPOT / MARGIN / SWAP / FUTURES / OPTION / EVENTS',
            },
            {
              name: 'instFamily',
              required: false,
              description:
                'e.g. BTC-USD; FUTURES / SWAP / OPTION only (OPTION effectively needs it)',
            },
            { name: 'instId', required: false, description: 'One instrument' },
          ],
          example: { instType: 'SWAP', instId: 'BTC-USDT-SWAP' },
          responseFields: [
            { path: 'data[].instId', description: 'Instrument id' },
            { path: 'data[].instFamily', description: 'Instrument family' },
            {
              path: 'data[].ctVal',
              description:
                'Contract value (linear: in base; inverse: in USD); empty for spot',
            },
            {
              path: 'data[].ctMult',
              description: 'Contract multiplier (options 0.01 / 1)',
            },
            { path: 'data[].tickSz', description: 'Price tick' },
            { path: 'data[].lotSz', description: 'Size step' },
            { path: 'data[].minSz', description: 'Minimum order size' },
            {
              path: 'data[].expTime',
              description: 'Expiry / delisting time (ms); options / futures',
            },
            { path: 'data[].state', description: 'live / suspend / preopen …' },
          ],
          pagination: { style: 'none', description: 'Full list in one call.' },
          rateLimit: '20 requests / 2 s, per IP + instType',
          docsUrl: doc('public-data-rest-api-get-instruments'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'instruments',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"instruments","instType":"SWAP"}]}',
          summary: 'Pushes instrument spec changes for an instType.',
        },
      ],
    },
    ticker: {
      provided: true,
      rest: [
        // market-data.md#order-book-trading-market-data-get-ticker
        {
          id: 'ticker',
          method: 'GET',
          path: '/api/v5/market/ticker',
          summary:
            'Last price, best bid / ask and 24 h stats of one instrument.',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            {
              name: 'instId',
              required: true,
              description: 'e.g. BTC-USDT-SWAP',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP' },
          responseFields: [
            { path: 'data[].instId', description: 'Instrument id' },
            { path: 'data[].last', description: 'Last trade price' },
            { path: 'data[].bidPx', description: 'Best bid' },
            { path: 'data[].askPx', description: 'Best ask' },
            { path: 'data[].open24h', description: '24 h open' },
            { path: 'data[].high24h', description: '24 h high' },
            { path: 'data[].low24h', description: '24 h low' },
            {
              path: 'data[].vol24h',
              description: '24 h volume in contracts (spot: base)',
            },
            {
              path: 'data[].volCcy24h',
              description: '24 h volume in base (spot: quote)',
            },
            { path: 'data[].ts', description: 'Snapshot time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc('order-book-trading-market-data-get-ticker'),
        },
        // market-data.md#order-book-trading-market-data-get-tickers
        {
          id: 'tickers',
          method: 'GET',
          path: '/api/v5/market/tickers',
          summary:
            'Tickers of every instrument of a type (optionally a family).',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            {
              name: 'instType',
              required: true,
              description: 'SPOT / SWAP / FUTURES / OPTION / EVENTS',
            },
            {
              name: 'instFamily',
              required: false,
              description: 'e.g. BTC-USD; FUTURES / SWAP / OPTION only',
            },
          ],
          example: { instType: 'SWAP' },
          responseFields: [
            { path: 'data[].instId', description: 'Instrument id' },
            { path: 'data[].last', description: 'Last trade price' },
            { path: 'data[].ts', description: 'Snapshot time (ms)' },
          ],
          pagination: { style: 'none', description: 'Full list in one call.' },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc('order-book-trading-market-data-get-tickers'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'tickers',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"tickers","instId":"BTC-USDT-SWAP"}]}',
          summary:
            'Ticker pushes, at most every 100 ms, on trades / top-of-book changes.',
        },
      ],
    },
    orderbook: {
      provided: true,
      rest: [
        // market-data.md#order-book-trading-market-data-get-order-book
        {
          id: 'books',
          method: 'GET',
          path: '/api/v5/market/books',
          summary: 'Order book snapshot.',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            { name: 'instId', required: true, description: 'Instrument id' },
            {
              name: 'sz',
              required: false,
              description: 'Levels per side, max 400; default 1',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP', sz: '5' },
          responseFields: [
            {
              path: 'data[].asks',
              description:
                '[price, size, "0" (deprecated), order count]; size in contracts (spot: base)',
            },
            { path: 'data[].bids', description: 'Same shape as asks' },
            { path: 'data[].ts', description: 'Book time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '40 requests / 2 s, per IP',
          docsUrl: doc('order-book-trading-market-data-get-order-book'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'books',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"books","instId":"BTC-USDT-SWAP"}]}',
          summary:
            '400-level book, snapshot then incremental updates (also books5, bbo-tbt).',
        },
      ],
    },
    candles: {
      provided: true,
      rest: [
        // market-data.md#order-book-trading-market-data-get-candlesticks
        {
          id: 'candles',
          method: 'GET',
          path: '/api/v5/market/candles',
          summary:
            'Recent candles (only the latest 1,440 bars per interval). Works for option instIds too.',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            { name: 'instId', required: true, description: 'Instrument id' },
            BAR_PARAM,
            ...TIME_PAGING,
            {
              name: 'limit',
              required: false,
              description: 'Max 300, default 100',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP', bar: '1H', limit: '5' },
          responseFields: CANDLE_ROW,
          pagination: {
            style: 'time_cursor',
            description:
              'Newest first. Pass after = the oldest ts you have to walk back; older than 1,440 bars → use historyCandles.',
          },
          rateLimit: '40 requests / 2 s, per IP',
          docsUrl: doc('order-book-trading-market-data-get-candlesticks'),
        },
        // market-data.md#order-book-trading-market-data-get-candlesticks-history
        {
          id: 'historyCandles',
          method: 'GET',
          path: '/api/v5/market/history-candles',
          summary:
            'Candles going back years (1s bars: last 3 months; options have no 1s bars).',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            { name: 'instId', required: true, description: 'Instrument id' },
            ...TIME_PAGING,
            {
              ...BAR_PARAM,
              description: `${BAR_PARAM.description}; also 1s`,
            },
            {
              name: 'limit',
              required: false,
              description: 'Max 300, default 100',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP', bar: '1Dutc', limit: '5' },
          responseFields: CANDLE_ROW,
          pagination: {
            style: 'time_cursor',
            description: 'Newest first; after = oldest ts seen.',
          },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc(
            'order-book-trading-market-data-get-candlesticks-history',
          ),
        },
      ],
      ws: [
        {
          connection: 'business',
          channel: 'candle1H',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"candle1H","instId":"BTC-USDT-SWAP"}]}',
          summary:
            'candle{bar} channels (candle1m … candle3M, *utc variants), at most 1 push / s.',
        },
      ],
      notes: [
        'Daily and longer bars open at UTC+8 unless the bar ends in "utc".',
      ],
    },
    recentTrades: {
      provided: true,
      rest: [
        // market-data.md#order-book-trading-market-data-get-trades
        {
          id: 'trades',
          method: 'GET',
          path: '/api/v5/market/trades',
          summary: 'Most recent public trades (up to 500).',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            { name: 'instId', required: true, description: 'Instrument id' },
            {
              name: 'limit',
              required: false,
              description: 'Max 500, default 100',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP', limit: '5' },
          responseFields: [
            { path: 'data[].tradeId', description: 'Trade id' },
            { path: 'data[].px', description: 'Price' },
            {
              path: 'data[].sz',
              description: 'Size: contracts (derivatives) / base (spot)',
            },
            { path: 'data[].side', description: 'Taker side buy / sell' },
            { path: 'data[].ts', description: 'Trade time (ms)' },
          ],
          pagination: { style: 'none', description: 'Latest page only.' },
          rateLimit: '100 requests / 2 s, per IP',
          docsUrl: doc('order-book-trading-market-data-get-trades'),
        },
        // market-data.md#order-book-trading-market-data-get-trades-history
        {
          id: 'historyTrades',
          method: 'GET',
          path: '/api/v5/market/history-trades',
          summary: 'Public trades of the last 3 months, paged.',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            { name: 'instId', required: true, description: 'Instrument id' },
            {
              name: 'type',
              required: false,
              description: '1 = page by tradeId (default), 2 = page by ts',
            },
            {
              name: 'after',
              required: false,
              description: 'Older than this tradeId (type 1) or ts (type 2)',
            },
            {
              name: 'before',
              required: false,
              description: 'Newer than this tradeId; tradeId paging only',
            },
            {
              name: 'limit',
              required: false,
              description: 'Max 100, default 100',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP', limit: '5' },
          responseFields: [
            { path: 'data[].tradeId', description: 'Trade id' },
            { path: 'data[].px', description: 'Price' },
            { path: 'data[].sz', description: 'Size' },
            { path: 'data[].side', description: 'Taker side' },
            { path: 'data[].ts', description: 'Trade time (ms)' },
          ],
          pagination: {
            style: 'id_cursor',
            description:
              'type=1: after = oldest tradeId seen; type=2: after = oldest ts seen.',
          },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc('order-book-trading-market-data-get-trades-history'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'trades',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"trades","instId":"BTC-USDT-SWAP"}]}',
          summary: 'Public trades, possibly aggregated per taker order.',
        },
      ],
    },
    fundingRate: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-funding-rate
        {
          id: 'fundingRate',
          method: 'GET',
          path: '/api/v5/public/funding-rate',
          summary: 'Current (predicted) funding rate and next funding time.',
          marketTypes: ['perp'],
          params: [
            {
              name: 'instId',
              required: true,
              description: 'Swap instId, e.g. BTC-USDT-SWAP; ANY returns all',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP' },
          responseFields: [
            {
              path: 'data[].fundingRate',
              description:
                'Predicted rate of the current period (decimal; positive = longs pay)',
            },
            {
              path: 'data[].fundingTime',
              description: 'Settlement time of the current period (ms)',
            },
            {
              path: 'data[].nextFundingTime',
              description: 'Settlement time after that (ms)',
            },
            {
              path: 'data[].settFundingRate',
              description:
                'Rate being settled (settState processing) or last settled (settled)',
            },
            { path: 'data[].minFundingRate', description: 'Floor' },
            { path: 'data[].maxFundingRate', description: 'Cap' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '10 requests / 2 s, per IP + instId',
          docsUrl: doc('public-data-rest-api-get-funding-rate'),
          notes: [
            'Funding is usually every 8 h but OKX moves volatile instruments to 6 / 4 / 2 / 1 h; derive the interval from nextFundingTime − fundingTime.',
          ],
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'funding-rate',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"funding-rate","instId":"BTC-USDT-SWAP"}]}',
          summary: 'Funding rate pushes.',
        },
      ],
    },
    fundingRateHistory: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-funding-rate-history
        {
          id: 'fundingRateHistory',
          method: 'GET',
          path: '/api/v5/public/funding-rate-history',
          summary: 'Settled funding rates, last 3 months.',
          marketTypes: ['perp'],
          params: [
            { name: 'instId', required: true, description: 'Swap instId' },
            {
              name: 'before',
              required: false,
              description: 'Newer than this fundingTime (ms)',
            },
            {
              name: 'after',
              required: false,
              description: 'Older than this fundingTime (ms)',
            },
            {
              name: 'limit',
              required: false,
              description: 'Max 400, default 400',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP', limit: '5' },
          responseFields: [
            { path: 'data[].fundingTime', description: 'Settlement time (ms)' },
            {
              path: 'data[].realizedRate',
              description: 'Rate actually charged (decimal)',
            },
            { path: 'data[].fundingRate', description: 'Predicted rate' },
          ],
          pagination: {
            style: 'time_cursor',
            description: 'Newest first; after = oldest fundingTime seen.',
          },
          rateLimit: '10 requests / 2 s, per IP + instId',
          docsUrl: doc('public-data-rest-api-get-funding-rate-history'),
        },
      ],
      ws: [],
    },
    openInterest: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-open-interest
        {
          id: 'openInterest',
          method: 'GET',
          path: '/api/v5/public/open-interest',
          summary: 'Open interest of one instrument or a whole family.',
          marketTypes: ['perp', 'option'],
          params: [
            {
              name: 'instType',
              required: true,
              description: 'SWAP / FUTURES / OPTION / EVENTS',
            },
            {
              name: 'instFamily',
              required: false,
              description: 'e.g. BTC-USD; required for OPTION',
            },
            { name: 'instId', required: false, description: 'One instrument' },
          ],
          example: { instType: 'SWAP', instId: 'BTC-USDT-SWAP' },
          responseFields: [
            { path: 'data[].instId', description: 'Instrument id' },
            { path: 'data[].oi', description: 'Open interest in contracts' },
            { path: 'data[].oiCcy', description: 'Open interest in base' },
            { path: 'data[].oiUsd', description: 'Open interest in USD' },
            { path: 'data[].ts', description: 'Data time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '20 requests / 2 s, per IP + instId',
          docsUrl: doc('public-data-rest-api-get-open-interest'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'open-interest',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"open-interest","instId":"BTC-USDT-SWAP"}]}',
          summary: 'Open interest pushes.',
        },
      ],
    },
    markPrice: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-mark-price
        {
          id: 'markPrice',
          method: 'GET',
          path: '/api/v5/public/mark-price',
          summary: 'Current mark price.',
          marketTypes: ['perp', 'option'],
          params: [
            {
              name: 'instType',
              required: true,
              description: 'MARGIN / SWAP / FUTURES / OPTION / EVENTS',
            },
            {
              name: 'instFamily',
              required: false,
              description: 'FUTURES / SWAP / OPTION only',
            },
            { name: 'instId', required: false, description: 'One instrument' },
          ],
          example: { instType: 'SWAP', instId: 'BTC-USDT-SWAP' },
          responseFields: [
            { path: 'data[].instId', description: 'Instrument id' },
            { path: 'data[].markPx', description: 'Mark price' },
            { path: 'data[].ts', description: 'Data time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '10 requests / 2 s, per IP + instId',
          docsUrl: doc('public-data-rest-api-get-mark-price'),
        },
        // public-data-rest.md#public-data-rest-api-get-mark-price-candlesticks
        {
          id: 'markPriceCandles',
          method: 'GET',
          path: '/api/v5/market/mark-price-candles',
          summary: 'Mark price candles (latest 1,440 bars per interval).',
          marketTypes: ['perp', 'option'],
          params: [
            { name: 'instId', required: true, description: 'Instrument id' },
            ...TIME_PAGING,
            BAR_PARAM,
            {
              name: 'limit',
              required: false,
              description: 'Max 100, default 100',
            },
          ],
          example: { instId: 'BTC-USDT-SWAP', bar: '1H', limit: '5' },
          responseFields: [
            { path: 'data[][0]', description: 'ts (ms)' },
            { path: 'data[][1]', description: 'o' },
            { path: 'data[][4]', description: 'c' },
            { path: 'data[][5]', description: 'confirm' },
          ],
          pagination: {
            style: 'time_cursor',
            description:
              'Newest first; after = oldest ts. Older bars: /api/v5/market/history-mark-price-candles (same params).',
          },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc('public-data-rest-api-get-mark-price-candlesticks'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'mark-price',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"mark-price","instId":"BTC-USDT-SWAP"}]}',
          summary: 'Mark price pushes.',
        },
      ],
    },
    indexPrice: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-index-tickers
        {
          id: 'indexTickers',
          method: 'GET',
          path: '/api/v5/market/index-tickers',
          summary:
            'Index price. A USDT swap uses BASE-USDT; options use the BASE-USD index.',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            {
              name: 'quoteCcy',
              required: false,
              description:
                'USD / USDT / BTC / USDC; one of quoteCcy / instId is required',
            },
            {
              name: 'instId',
              required: false,
              description: 'Index, e.g. BTC-USD (same as uly)',
            },
          ],
          example: { instId: 'BTC-USD' },
          responseFields: [
            { path: 'data[].instId', description: 'Index' },
            { path: 'data[].idxPx', description: 'Index price' },
            { path: 'data[].ts', description: 'Update time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc('public-data-rest-api-get-index-tickers'),
        },
        // public-data-rest.md#public-data-rest-api-get-index-candlesticks
        {
          id: 'indexCandles',
          method: 'GET',
          path: '/api/v5/market/index-candles',
          summary: 'Index candles (latest 1,440 bars per interval).',
          marketTypes: ['spot', 'perp', 'option'],
          params: [
            {
              name: 'instId',
              required: true,
              description: 'Index, e.g. BTC-USD',
            },
            ...TIME_PAGING,
            BAR_PARAM,
            {
              name: 'limit',
              required: false,
              description: 'Max 100, default 100',
            },
          ],
          example: { instId: 'BTC-USD', bar: '1H', limit: '5' },
          responseFields: [
            { path: 'data[][0]', description: 'ts (ms)' },
            { path: 'data[][4]', description: 'c' },
            { path: 'data[][5]', description: 'confirm' },
          ],
          pagination: {
            style: 'time_cursor',
            description:
              'Newest first; after = oldest ts. Older bars: /api/v5/market/history-index-candles.',
          },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc('public-data-rest-api-get-index-candlesticks'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'index-tickers',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"index-tickers","instId":"BTC-USDT"}]}',
          summary: 'Index price pushes.',
        },
      ],
    },
    optionChain: {
      provided: true,
      rest: [
        // market-data.md#order-book-trading-market-data-get-tickers
        {
          id: 'optionChainTickers',
          method: 'GET',
          path: '/api/v5/market/tickers',
          summary:
            'Prices of every option of one family (the chain); pair with opt-summary for IV / greeks.',
          marketTypes: ['option'],
          params: [
            { name: 'instType', required: true, description: 'OPTION' },
            {
              name: 'instFamily',
              required: false,
              description:
                'BTC-USD / ETH-USD (coin-margined) or BTC-USD_UM / ETH-USD_UM (USD-margined)',
            },
          ],
          example: { instType: 'OPTION', instFamily: 'BTC-USD' },
          responseFields: [
            { path: 'data[].instId', description: 'Option instId' },
            { path: 'data[].last', description: 'Last price' },
            { path: 'data[].bidPx', description: 'Best bid' },
            { path: 'data[].askPx', description: 'Best ask' },
          ],
          pagination: { style: 'none', description: 'Whole family.' },
          rateLimit: '20 requests / 2 s, per IP',
          docsUrl: doc('order-book-trading-market-data-get-tickers'),
          notes: [
            'Coin-margined option prices are quoted in the underlying coin (a fraction of spot), USD-margined in USD.',
          ],
        },
      ],
      ws: [],
      notes: [
        'Strikes and expiries: instruments with instType=OPTION&instFamily=BTC-USD (fields stk, optType, expTime).',
      ],
    },
    ivGreeks: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-option-market-data
        {
          id: 'optSummary',
          method: 'GET',
          path: '/api/v5/public/opt-summary',
          summary:
            'IV and greeks of every option of a family (optionally one expiry).',
          marketTypes: ['option'],
          params: [
            {
              name: 'instFamily',
              required: true,
              description: 'e.g. BTC-USD / BTC-USD_UM',
            },
            {
              name: 'expTime',
              required: false,
              description: 'Expiry as YYMMDD, e.g. 260327',
            },
          ],
          example: { instFamily: 'BTC-USD' },
          responseFields: [
            { path: 'data[].instId', description: 'Option instId' },
            { path: 'data[].markVol', description: 'Mark IV (decimal)' },
            { path: 'data[].bidVol', description: 'Bid IV' },
            { path: 'data[].askVol', description: 'Ask IV' },
            {
              path: 'data[].delta',
              description:
                'Delta vs the underlying (OKX coin-denominated); deltaBS = Black-Scholes',
            },
            { path: 'data[].deltaBS', description: 'Black-Scholes delta' },
            { path: 'data[].gamma', description: 'Gamma (gammaBS: BS)' },
            { path: 'data[].vega', description: 'Vega (vegaBS: BS)' },
            { path: 'data[].theta', description: 'Theta (thetaBS: BS)' },
            { path: 'data[].fwdPx', description: 'Forward price' },
            { path: 'data[].ts', description: 'Update time (ms)' },
          ],
          pagination: { style: 'none', description: 'Whole family / expiry.' },
          rateLimit: '20 requests / 2 s, per IP + instFamily',
          docsUrl: doc('public-data-rest-api-get-option-market-data'),
          notes: [
            'May omit listed-but-not-yet-trading options, or options whose IV surface fit failed (frequent in demo).',
          ],
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'opt-summary',
          subscribe:
            '{"op":"subscribe","args":[{"channel":"opt-summary","instFamily":"BTC-USD"}]}',
          summary: 'IV / greeks pushes for a family.',
        },
      ],
    },
    deliveryExerciseHistory: {
      provided: true,
      rest: [
        // public-data-rest.md#public-data-rest-api-get-delivery-exercise-history
        {
          id: 'deliveryExerciseHistory',
          method: 'GET',
          path: '/api/v5/public/delivery-exercise-history',
          summary:
            'Futures delivery and option exercise records, last 3 months.',
          marketTypes: ['option'],
          params: [
            {
              name: 'instType',
              required: true,
              description: 'FUTURES / OPTION',
            },
            {
              name: 'instFamily',
              required: true,
              description: 'e.g. BTC-USD',
            },
            ...TIME_PAGING,
            {
              name: 'limit',
              required: false,
              description: 'Max 100, default 100',
            },
          ],
          example: { instType: 'OPTION', instFamily: 'BTC-USD', limit: '2' },
          responseFields: [
            { path: 'data[].ts', description: 'Delivery / exercise date (ms)' },
            {
              path: 'data[].details[].insId',
              description: 'Instrument id (the field really is spelled insId)',
            },
            { path: 'data[].details[].px', description: 'Settlement price' },
            {
              path: 'data[].details[].type',
              description: 'delivery / exercised / expired_otm',
            },
          ],
          pagination: {
            style: 'time_cursor',
            description: 'Newest first; after = oldest ts seen.',
          },
          rateLimit: '40 requests / 2 s, per IP + instType + instFamily',
          docsUrl: doc('public-data-rest-api-get-delivery-exercise-history'),
        },
      ],
      ws: [],
    },
  },
  notes: [
    'Size units differ by market: derivatives count contracts (contract value = ctVal × ctMult from instruments), spot counts base currency.',
    'Timestamps are Unix milliseconds as strings.',
  ],
};

/**
 * Resolve through the adapter's own mapping (`refToOkxInstId`,
 * `perpIndexInstId` in map.ts): the catalog must hand out exactly the ids
 * Hoko trades with, so no conversion is written here.
 */
function resolveOkx(symbol: string) {
  const marketType = unifiedSymbolMarketType(symbol);
  const catalog = okxPublicDataCatalog;
  assertMarketTypeSupported(catalog, marketType);
  // The adapter maps any `_X` suffix to the _UM family; only `_USD` is a
  // real OKX family, so reject the rest here rather than emit an id that
  // looks valid and names nothing (e.g. Deribit's BTC_USDC-…)
  if (marketType === 'option' && !/^[A-Z0-9]+(_USD)?-/.test(symbol)) {
    throw new PublicInstrumentError(
      'invalid_symbol',
      `okx: option underlying must be BASE or BASE_USD: ${symbol}`,
    );
  }
  const instId = refToOkxInstId({ exchange: 'okx', marketType, symbol });
  const candles = (id: string) =>
    catalogLink(catalog, id, { instId, bar: '1H', limit: '100' }, [
      'bar',
      'after',
      'before',
      'limit',
    ]);
  const base = [
    catalogLink(catalog, 'ticker', { instId }),
    catalogLink(catalog, 'books', { instId, sz: '20' }, ['sz']),
    candles('candles'),
    candles('historyCandles'),
    catalogLink(catalog, 'trades', { instId, limit: '100' }, ['limit']),
  ];
  const notes: string[] = [];

  if (marketType === 'spot') {
    return { marketType, instId, links: base, notes };
  }
  if (marketType === 'perp') {
    return {
      marketType,
      instId,
      links: [
        ...base,
        catalogLink(catalog, 'fundingRate', { instId }),
        catalogLink(catalog, 'fundingRateHistory', { instId, limit: '100' }, [
          'after',
          'before',
          'limit',
        ]),
        catalogLink(catalog, 'openInterest', { instType: 'SWAP', instId }),
        catalogLink(catalog, 'markPrice', { instType: 'SWAP', instId }),
        catalogLink(catalog, 'indexTickers', {
          instId: perpIndexInstId(symbol),
        }),
      ],
      notes,
    };
  }
  // Option: instFamily and expiry are the instId's own segments
  // (BTC-USD-260327-70000-C → BTC-USD / 260327), read off the adapter's
  // output rather than re-derived from the unified symbol
  const [base0, quote, expTime] = instId.split('-');
  const instFamily = `${base0}-${quote}`;
  notes.push(
    'Option candles go through the same candles endpoints with the option instId.',
  );
  return {
    marketType,
    instId,
    links: [
      ...base,
      catalogLink(catalog, 'optSummary', {
        instFamily,
        expTime: expTime ?? '',
      }),
      catalogLink(catalog, 'markPrice', { instType: 'OPTION', instId }),
      catalogLink(catalog, 'openInterest', {
        instType: 'OPTION',
        instFamily,
        instId,
      }),
      catalogLink(catalog, 'indexTickers', { instId: `${base0}-USD` }),
      catalogLink(
        catalog,
        'deliveryExerciseHistory',
        { instType: 'OPTION', instFamily, limit: '20' },
        ['after', 'before', 'limit'],
      ),
    ],
    notes,
  };
}

export const okxPublicData: PublicDataProvider = {
  catalog: okxPublicDataCatalog,
  resolve(symbol) {
    const { marketType, instId, links, notes } = resolveOkx(symbol);
    return {
      exchange: 'okx',
      symbol,
      marketType,
      nativeId: instId,
      nativeParams: { instId },
      links,
      notes,
    };
  },
};
