import type { ExchangePublicDataCatalog } from '@hoko/schemas';
import {
  assertMarketTypeSupported,
  catalogLink,
  type PublicDataProvider,
  PublicInstrumentError,
  unifiedSymbolMarketType,
} from '../../core/public-data';
import { perpSymbolToBitget, perpSymbolToBitgetCategory } from './map';

/**
 * Bitget public market-data catalog (#2188) — **UTA v3 only**, like the
 * rest of this adapter (v2 classic endpoints are deliberately absent).
 * Endpoints, parameters and response fields are copied from the doc mirror
 * (`.claude/skills/bitget-api/references/`, snapshot 2026-09-09; the anchor
 * sits above each entry) and requested live by
 * `conformance/public-data-smoke.ts`. Look up before adding; smoke after.
 */

const MARKET_DATA_DOCS =
  'https://www.bitget.com/zh-CN/docs/catalog/market/market-data';
const DERIVATIVES_DOCS =
  'https://www.bitget.com/zh-CN/docs/catalog/market/derivatives';

const CATEGORY_PARAM = {
  name: 'category',
  required: true,
  description:
    'SPOT / USDT-FUTURES / COIN-FUTURES / USDC-FUTURES (uppercase on REST)',
};

const CANDLE_ROW = [
  { path: 'data[][0]', description: 'Bar open time (ms)' },
  { path: 'data[][1]', description: 'Open' },
  { path: 'data[][2]', description: 'High' },
  { path: 'data[][3]', description: 'Low' },
  { path: 'data[][4]', description: 'Close' },
  { path: 'data[][5]', description: 'Volume in base coin' },
  { path: 'data[][6]', description: 'Volume in quote coin' },
];

const CANDLE_PARAMS = (limitDescription: string) => [
  CATEGORY_PARAM,
  { name: 'symbol', required: true, description: 'e.g. BTCUSDT' },
  {
    name: 'interval',
    required: true,
    description: '1m, 3m, 5m, 15m, 30m, 1H, 4H, 6H, 12H, 1D',
  },
  {
    name: 'startTime',
    required: false,
    description: 'Bars after this time (ms)',
  },
  {
    name: 'endTime',
    required: false,
    description: 'Bars before this time (ms)',
  },
  {
    name: 'type',
    required: false,
    description: 'market (default) / mark / index / premium',
  },
  { name: 'limit', required: false, description: limitDescription },
];

export const bitgetPublicDataCatalog: ExchangePublicDataCatalog = {
  exchange: 'bitget',
  displayName: 'Bitget',
  apiVersion: 'UTA v3 (/api/v3)',
  docsUrl: 'https://www.bitget.com/zh-CN/docs/uta/Introduction',
  docsCheckedAt: '2026-09-09',
  rest: {
    production: 'https://api.bitget.com',
    demo: {
      baseUrl: 'https://api.bitget.com',
      headers: { paptrading: '1' },
      notes:
        'Same host; the header switches public REST to demo trading, which has its own book (prices differ slightly from live).',
    },
    envelope:
      '{ "code": "00000", "msg": "success", "requestTime": …, "data": … }. code !== "00000" is an error; HTTP 429 when rate limited. Numbers are strings.',
  },
  ws: {
    production: { public: 'wss://ws.bitget.com/v3/ws/public' },
    demo: { public: 'wss://wspap.bitget.com/v3/ws/public' },
    notes: [
      'Subscription args use lowercase instType (usdt-futures, spot …), unlike the uppercase REST category.',
      'Send the string "ping" every 30 s; 300 connection attempts / IP / 5 min, 100 connections / IP, 240 subscribe requests / hour / connection, 10 messages / s / connection.',
    ],
  },
  rateLimits: {
    summary:
      'Every public market endpoint below: 20 requests / s / IP; plus an overall 6,000 requests / min / IP on the main domain. REST and WebSocket share quota.',
    details: [
      'Exceeding returns HTTP 429.',
      'Endpoints are limited independently of each other.',
    ],
  },
  // marketTypes of the adapter also lists spot, but its public symbol
  // mapping (map.ts) covers USDT-margined perps (see resolve below); a spot symbol
  // would come back as a perp from bitgetSymbolToPerp. Catalog what we can
  // round-trip.
  marketTypes: ['perp'],
  symbolRules: [
    {
      marketType: 'perp',
      variant: 'USDT-margined (category USDT-FUTURES)',
      hokoFormat: 'BASE-USDT-PERP',
      nativeFormat: 'BASEUSDT + category=USDT-FUTURES',
      rule: 'Drop the separators and the -PERP suffix; category is USDT-FUTURES. Every request needs both symbol and category.',
      examples: [
        {
          hoko: 'BTC-USDT-PERP',
          native: 'BTCUSDT',
          nativeParams: { category: 'USDT-FUTURES', symbol: 'BTCUSDT' },
        },
      ],
    },
    {
      marketType: 'perp',
      variant: 'USDC-margined (category USDC-FUTURES)',
      hokoFormat: 'BASE-USDC-PERP',
      nativeFormat: 'BASEPERP + category=USDC-FUTURES',
      rule: 'Base coin + PERP (not BASEUSDC); category is USDC-FUTURES. Every request needs both symbol and category.',
      examples: [
        {
          hoko: 'BTC-USDC-PERP',
          native: 'BTCPERP',
          nativeParams: { category: 'USDC-FUTURES', symbol: 'BTCPERP' },
        },
      ],
    },
  ],
  categories: {
    instruments: {
      provided: true,
      rest: [
        // market-data.md#get-instruments
        {
          id: 'instruments',
          method: 'GET',
          path: '/api/v3/market/instruments',
          summary:
            'Instrument specs: precision, min / max order size, funding interval, status.',
          marketTypes: ['perp'],
          params: [
            {
              ...CATEGORY_PARAM,
              description: `${CATEGORY_PARAM.description}; also MARGIN`,
            },
            { name: 'symbol', required: false, description: 'e.g. BTCUSDT' },
          ],
          example: { category: 'USDT-FUTURES', symbol: 'BTCUSDT' },
          responseFields: [
            { path: 'data[].symbol', description: 'Native symbol' },
            { path: 'data[].baseCoin', description: 'Base coin' },
            { path: 'data[].quoteCoin', description: 'Quote coin' },
            {
              path: 'data[].pricePrecision',
              description: 'Price decimals (with priceMultiplier)',
            },
            {
              path: 'data[].quantityPrecision',
              description: 'Quantity decimals',
            },
            {
              path: 'data[].minOrderQty',
              description: 'Minimum order size in base (futures)',
            },
            {
              path: 'data[].fundInterval',
              description: 'Funding interval in hours (futures)',
            },
            {
              path: 'data[].status',
              description:
                'listed / online / limit_open / limit_close / offline …',
            },
          ],
          pagination: { style: 'none', description: 'Full list in one call.' },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
      ],
      ws: [],
    },
    ticker: {
      provided: true,
      rest: [
        // market-data.md#get-tickers
        {
          id: 'tickers',
          method: 'GET',
          path: '/api/v3/market/tickers',
          summary:
            'Last / best bid-ask / 24 h stats; on futures also mark, index, funding rate and open interest.',
          marketTypes: ['perp'],
          params: [
            CATEGORY_PARAM,
            {
              name: 'symbol',
              required: false,
              description: 'e.g. BTCUSDT; omit for the whole category',
            },
          ],
          example: { category: 'USDT-FUTURES', symbol: 'BTCUSDT' },
          responseFields: [
            { path: 'data[].symbol', description: 'Native symbol' },
            { path: 'data[].lastPrice', description: 'Last price' },
            { path: 'data[].bid1Price', description: 'Best bid' },
            { path: 'data[].ask1Price', description: 'Best ask' },
            { path: 'data[].highPrice24h', description: '24 h high' },
            { path: 'data[].lowPrice24h', description: '24 h low' },
            { path: 'data[].volume24h', description: '24 h volume' },
            { path: 'data[].turnover24h', description: '24 h turnover' },
            { path: 'data[].markPrice', description: 'Mark price (futures)' },
            { path: 'data[].indexPrice', description: 'Index price (futures)' },
            {
              path: 'data[].fundingRate',
              description: 'Current funding rate (futures, decimal)',
            },
            {
              path: 'data[].openInterest',
              description: 'Open interest (futures)',
            },
            { path: 'data[].ts', description: 'Snapshot time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'ticker',
          subscribe:
            '{"op":"subscribe","args":[{"instType":"usdt-futures","topic":"ticker","symbol":"BTCUSDT"}]}',
          summary:
            'Ticker pushes; futures pushes carry markPrice, indexPrice, fundingRate, nextFundingTime, openInterest.',
        },
      ],
    },
    orderbook: {
      provided: true,
      rest: [
        // market-data.md#get-order-book
        {
          id: 'orderbook',
          method: 'GET',
          path: '/api/v3/market/orderbook',
          summary: 'Order book snapshot.',
          marketTypes: ['perp'],
          params: [
            CATEGORY_PARAM,
            { name: 'symbol', required: true, description: 'e.g. BTCUSDT' },
            {
              name: 'limit',
              required: false,
              description: 'Levels, default 5, max 1000',
            },
          ],
          example: { category: 'USDT-FUTURES', symbol: 'BTCUSDT', limit: '5' },
          responseFields: [
            {
              path: 'data.a',
              description: 'Asks [price, size], ascending',
            },
            { path: 'data.b', description: 'Bids [price, size], descending' },
            { path: 'data.ts', description: 'Book time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'books',
          subscribe:
            '{"op":"subscribe","args":[{"instType":"usdt-futures","topic":"books","symbol":"BTCUSDT"}]}',
          summary: 'Full book then increments (books1 = top of book).',
        },
      ],
    },
    candles: {
      provided: true,
      rest: [
        // market-data.md#get-kline-candlestick
        {
          id: 'candles',
          method: 'GET',
          path: '/api/v3/market/candles',
          summary:
            'Recent candles (latest 1,000 per interval); type=mark / index gives mark / index candles.',
          marketTypes: ['perp'],
          params: CANDLE_PARAMS('Default 1000, max 1000'),
          example: {
            category: 'USDT-FUTURES',
            symbol: 'BTCUSDT',
            interval: '1H',
            limit: '5',
          },
          responseFields: CANDLE_ROW,
          pagination: {
            style: 'time_cursor',
            description:
              'Narrow with startTime / endTime; for bars older than the latest 1,000 use historyCandles.',
          },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
        // market-data.md#get-kline-candlestick-history
        {
          id: 'historyCandles',
          method: 'GET',
          path: '/api/v3/market/history-candles',
          summary: 'Older candles; one query spans at most 90 days.',
          marketTypes: ['perp'],
          params: CANDLE_PARAMS('Default 100, max 100'),
          example: {
            category: 'USDT-FUTURES',
            symbol: 'BTCUSDT',
            interval: '1D',
            limit: '5',
          },
          responseFields: CANDLE_ROW,
          pagination: {
            style: 'time_cursor',
            description:
              'Walk back with endTime = oldest bar time; startTime–endTime ≤ 90 days.',
          },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'kline',
          subscribe:
            '{"op":"subscribe","args":[{"instType":"usdt-futures","topic":"kline","symbol":"BTCUSDT","interval":"1H"}]}',
          summary: 'Candle pushes (object rows, not arrays as on REST).',
        },
      ],
    },
    recentTrades: {
      provided: true,
      rest: [
        // market-data.md#get-recent-public-fills
        {
          id: 'fills',
          method: 'GET',
          path: '/api/v3/market/fills',
          summary: 'Most recent public trades (up to 100).',
          marketTypes: ['perp'],
          params: [
            CATEGORY_PARAM,
            { name: 'symbol', required: true, description: 'e.g. BTCUSDT' },
            {
              name: 'limit',
              required: false,
              description: 'Default 100, max 100',
            },
          ],
          example: { category: 'USDT-FUTURES', symbol: 'BTCUSDT', limit: '5' },
          responseFields: [
            { path: 'data[].execId', description: 'Trade id' },
            { path: 'data[].price', description: 'Price' },
            {
              path: 'data[].size',
              description: 'Size in base coin (coin-margined: quote)',
            },
            { path: 'data[].side', description: 'Taker side buy / sell' },
            { path: 'data[].ts', description: 'Trade time (ms)' },
          ],
          pagination: {
            style: 'none',
            description:
              'Latest page only; no public trade history endpoint in v3.',
          },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'publicTrade',
          subscribe:
            '{"op":"subscribe","args":[{"instType":"usdt-futures","topic":"publicTrade","symbol":"BTCUSDT"}]}',
          summary: 'Public trade pushes.',
        },
      ],
    },
    fundingRate: {
      provided: true,
      rest: [
        // market-derivatives.md#get-current-funding-rate
        {
          id: 'currentFundRate',
          method: 'GET',
          path: '/api/v3/market/current-fund-rate',
          summary: 'Current funding rate, interval and next update time.',
          marketTypes: ['perp'],
          params: [
            {
              name: 'category',
              required: false,
              description:
                'USDT-FUTURES / COIN-FUTURES / USDC-FUTURES; category and symbol cannot both be empty',
            },
            { name: 'symbol', required: false, description: 'e.g. BTCUSDT' },
          ],
          example: { category: 'USDT-FUTURES', symbol: 'BTCUSDT' },
          responseFields: [
            { path: 'data[].symbol', description: 'Native symbol' },
            {
              path: 'data[].fundingRate',
              description: 'Current rate (decimal)',
            },
            {
              path: 'data[].fundingRateInterval',
              description: 'Interval in hours',
            },
            {
              path: 'data[].nextUpdate',
              description: 'Next funding time (ms)',
            },
            { path: 'data[].minFundingRate', description: 'Floor' },
            { path: 'data[].maxFundingRate', description: 'Cap' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '20 requests / s / IP',
          docsUrl: DERIVATIVES_DOCS,
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'ticker',
          subscribe:
            '{"op":"subscribe","args":[{"instType":"usdt-futures","topic":"ticker","symbol":"BTCUSDT"}]}',
          summary:
            'No dedicated channel: the futures ticker push carries fundingRate and nextFundingTime.',
        },
      ],
    },
    fundingRateHistory: {
      provided: true,
      rest: [
        // market-derivatives.md#get-funding-rate-history
        {
          id: 'historyFundRate',
          method: 'GET',
          path: '/api/v3/market/history-fund-rate',
          summary: 'Settled funding rates, last 90 days.',
          marketTypes: ['perp'],
          params: [
            {
              name: 'category',
              required: true,
              description: 'USDT-FUTURES / COIN-FUTURES / USDC-FUTURES',
            },
            { name: 'symbol', required: true, description: 'e.g. BTCUSDT' },
            {
              name: 'cursor',
              required: false,
              description: 'Page number, default 1, max 100',
            },
            {
              name: 'limit',
              required: false,
              description: 'Per page, default 20, max 100',
            },
          ],
          example: { category: 'USDT-FUTURES', symbol: 'BTCUSDT', limit: '5' },
          responseFields: [
            {
              path: 'data.resultList[].fundingRate',
              description: 'Settled rate (decimal)',
            },
            {
              path: 'data.resultList[].fundingRateTimestamp',
              description: 'Settlement time (ms)',
            },
          ],
          pagination: {
            style: 'page',
            description: 'Newest first; cursor = 1, 2, … (page number).',
          },
          rateLimit: '20 requests / s / IP',
          docsUrl: DERIVATIVES_DOCS,
        },
      ],
      ws: [],
    },
    openInterest: {
      provided: true,
      rest: [
        // market-derivatives.md#get-open-interest
        {
          id: 'openInterest',
          method: 'GET',
          path: '/api/v3/market/open-interest',
          summary: 'Open interest (sum of long and short positions).',
          marketTypes: ['perp'],
          params: [
            {
              name: 'category',
              required: true,
              description: 'USDT-FUTURES / COIN-FUTURES / USDC-FUTURES',
            },
            { name: 'symbol', required: false, description: 'e.g. BTCUSDT' },
          ],
          example: { category: 'USDT-FUTURES', symbol: 'BTCUSDT' },
          responseFields: [
            { path: 'data.list[].symbol', description: 'Native symbol' },
            {
              path: 'data.list[].openInterest',
              description: 'Open interest in base coin',
            },
            { path: 'data.ts', description: 'Record time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: '20 requests / s / IP',
          docsUrl: DERIVATIVES_DOCS,
        },
      ],
      ws: [],
      notes: [
        'Also the openInterest field of tickers and the futures ticker push.',
      ],
    },
    markPrice: {
      provided: true,
      rest: [
        // market-data.md#get-kline-candlestick (type=mark)
        {
          id: 'markPriceCandles',
          method: 'GET',
          path: '/api/v3/market/candles',
          summary: 'Mark price candles: the candles endpoint with type=mark.',
          marketTypes: ['perp'],
          params: CANDLE_PARAMS('Default 1000, max 1000'),
          example: {
            category: 'USDT-FUTURES',
            symbol: 'BTCUSDT',
            interval: '1H',
            type: 'mark',
            limit: '5',
          },
          responseFields: CANDLE_ROW.slice(0, 5),
          pagination: {
            style: 'time_cursor',
            description:
              'As candles; older bars via history-candles with type=mark.',
          },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
      ],
      ws: [],
      notes: [
        'Current mark price: markPrice of tickers (endpoint id tickers).',
      ],
    },
    indexPrice: {
      provided: true,
      rest: [
        // market-data.md#get-kline-candlestick (type=index)
        {
          id: 'indexPriceCandles',
          method: 'GET',
          path: '/api/v3/market/candles',
          summary: 'Index price candles: the candles endpoint with type=index.',
          marketTypes: ['perp'],
          params: CANDLE_PARAMS('Default 1000, max 1000'),
          example: {
            category: 'USDT-FUTURES',
            symbol: 'BTCUSDT',
            interval: '1H',
            type: 'index',
            limit: '5',
          },
          responseFields: CANDLE_ROW.slice(0, 5),
          pagination: {
            style: 'time_cursor',
            description:
              'As candles; older bars via history-candles with type=index.',
          },
          rateLimit: '20 requests / s / IP',
          docsUrl: MARKET_DATA_DOCS,
        },
      ],
      ws: [],
      notes: [
        'Current index price: indexPrice of tickers (endpoint id tickers).',
      ],
    },
    optionChain: {
      provided: false,
      reason:
        'Bitget UTA v3 lists no crypto options. (Its Stock+ US-equity options under /api/v3/stockplus are a separate product Hoko does not use.)',
    },
    ivGreeks: {
      provided: false,
      reason: 'No crypto options on Bitget UTA v3, hence no IV / greeks.',
    },
    deliveryExerciseHistory: {
      provided: false,
      reason:
        'UTA v3 has no public delivery / exercise history endpoint, and Hoko maps only perpetuals here. Delivery futures expose deliveryTime / deliveryStatus on tickers only.',
    },
  },
  notes: [
    'USDC-margined perpetuals (category USDC-FUTURES) are named BASEPERP on Bitget (BTCPERP, ETHPERP …), not BASEUSDC: Hoko BTC-USDC-PERP ↔ BTCPERP. Hoko itself trades USDT-margined perpetuals only, but resolve maps both.',
    'Coin-margined futures (COIN-FUTURES, e.g. BTCUSD) are not mapped by Hoko either.',
    'UTA v3 only. Sizes are in base coin for USDT / USDC futures (no contract multiplier).',
    'Timestamps are Unix milliseconds as strings.',
  ],
};

/**
 * Through the adapter's own mapping (`perpSymbolToBitget` /
 * `perpSymbolToBitgetCategory` in map.ts) — the ids Hoko trades with.
 */
export const bitgetPublicData: PublicDataProvider = {
  catalog: bitgetPublicDataCatalog,
  resolve(symbol) {
    const catalog = bitgetPublicDataCatalog;
    const marketType = unifiedSymbolMarketType(symbol);
    assertMarketTypeSupported(catalog, marketType);
    const category = perpSymbolToBitgetCategory(symbol);
    // USDT- and USDC-margined linear perps (USDC ones are BASEPERP on
    // Bitget, which map.ts handles since #2194). Anything else — e.g.
    // BTC-USD-PERP — would become a category that doesn't exist
    if (category !== 'USDT-FUTURES' && category !== 'USDC-FUTURES') {
      throw new PublicInstrumentError(
        'invalid_symbol',
        `bitget: only USDT- / USDC-margined perpetuals (BASE-USDT-PERP, BASE-USDC-PERP) are mapped: ${symbol}`,
      );
    }
    const nativeId = perpSymbolToBitget(symbol);
    const id = { category, symbol: nativeId };
    const candles = (endpointId: string, interval: string) =>
      catalogLink(catalog, endpointId, { ...id, interval, limit: '100' }, [
        'interval',
        'startTime',
        'endTime',
        'limit',
      ]);
    return {
      exchange: 'bitget',
      symbol,
      marketType,
      nativeId,
      nativeParams: id,
      links: [
        catalogLink(catalog, 'tickers', id),
        catalogLink(catalog, 'orderbook', { ...id, limit: '50' }, ['limit']),
        candles('candles', '1H'),
        candles('historyCandles', '1D'),
        catalogLink(catalog, 'fills', { ...id, limit: '100' }, ['limit']),
        catalogLink(catalog, 'currentFundRate', id),
        catalogLink(catalog, 'historyFundRate', { ...id, limit: '100' }, [
          'cursor',
          'limit',
        ]),
        catalogLink(catalog, 'openInterest', id),
        catalogLink(
          catalog,
          'markPriceCandles',
          { ...id, interval: '1H', type: 'mark', limit: '100' },
          ['interval', 'startTime', 'endTime', 'limit'],
        ),
      ],
      notes: [
        'Mark and index price: markPrice / indexPrice of the tickers link; candles with type=mark / type=index for history.',
      ],
    };
  },
};
