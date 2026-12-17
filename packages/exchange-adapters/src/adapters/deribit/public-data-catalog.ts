import type { ExchangePublicDataCatalog } from '@hoko/schemas';
import {
  assertMarketTypeSupported,
  catalogLink,
  type PublicDataProvider,
  PublicInstrumentError,
  unifiedSymbolMarketType,
} from '../../core/public-data';
import {
  deribitCurrencyForSymbol,
  deribitIndexName,
  refToDeribitInstrumentName,
} from './map';

/**
 * Deribit public market-data catalog (#2188). Methods, parameters and
 * response fields are copied from the doc mirror
 * (`.claude/skills/deribit-api/references/market-data.md`, spec 2.1.1,
 * snapshot 2026-09-09; the anchor sits above each entry) and requested live
 * by `conformance/public-data-smoke.ts`. Look up before adding; smoke after.
 */

const doc = (method: string) =>
  `https://docs.deribit.com/api-reference/market-data/${method}`;

const DEFAULT_LIMIT =
  'Non-matching-engine default: 500 credits per request from a 50,000-credit pool refilled at 10,000 / s (≈ 20 requests / s sustained, burst 100); unauthenticated HTTP is stricter.';

const WINDOW = [
  {
    name: 'start_timestamp',
    required: true,
    description: 'Window start (ms)',
  },
  { name: 'end_timestamp', required: true, description: 'Window end (ms)' },
];

const INSTRUMENT = {
  name: 'instrument_name',
  required: true,
  description: 'e.g. BTC-PERPETUAL, BTC-27MAR26-70000-C',
};

export const deribitPublicDataCatalog: ExchangePublicDataCatalog = {
  exchange: 'deribit',
  displayName: 'Deribit',
  apiVersion: 'v2 (JSON-RPC over HTTP / WebSocket)',
  docsUrl: 'https://docs.deribit.com/',
  docsCheckedAt: '2026-09-09',
  rest: {
    production: 'https://www.deribit.com',
    demo: {
      baseUrl: 'https://test.deribit.com',
      headers: {},
      notes:
        'Separate testnet host with its own books; underlying prices can differ noticeably from production.',
    },
    envelope:
      'JSON-RPC: { "jsonrpc": "2.0", "result": …, "usIn", "usOut", "usDiff", "testnet" }; an error has "error": { "code", "message" } instead of result (10028 = too_many_requests). Numbers are JSON numbers.',
  },
  ws: {
    production: { public: 'wss://www.deribit.com/ws/api/v2' },
    demo: { public: 'wss://test.deribit.com/ws/api/v2' },
    notes: [
      'Subscribe with JSON-RPC public/subscribe; public/subscribe itself costs 3,000 credits (≈ 3.3 / s, burst 10).',
      'Every REST method below can also be called over the WebSocket as {"jsonrpc":"2.0","id":1,"method":"public/…","params":{…}}.',
      'Unauthenticated subscriptions get 100ms or agg2 intervals; raw needs an authorized connection.',
    ],
  },
  rateLimits: {
    summary:
      'Credit-based (leaky bucket). Public market data: ≈ 20 requests / s sustained, burst 100; public/get_instruments: 1 request / s, burst 50. Exceeding returns error 10028 and may close the session.',
    details: [
      DEFAULT_LIMIT,
      'public/get_instruments costs 10,000 credits from a 500,000 pool: 1 / s sustained, burst 50.',
      'Using the Deribit website consumes the same credits.',
    ],
  },
  // The trading adapter declares options only, but the mapping in map.ts
  // also covers perpetuals (it is what the market-data side uses), and a
  // perpetual's funding is exactly the kind of context an agent wants next
  // to an option trade
  marketTypes: ['option', 'perp'],
  symbolRules: [
    {
      marketType: 'option',
      variant: 'coin-margined (inverse) option, currency BTC / ETH',
      hokoFormat: 'BASE-DDMMMYY-STRIKE-C|P',
      nativeFormat: 'BASE-DMMMYY-STRIKE-C|P',
      rule: 'Drop the zero padding of the day (08AUG25 → 8AUG25); otherwise identical.',
      examples: [
        {
          hoko: 'BTC-27MAR26-70000-C',
          native: 'BTC-27MAR26-70000-C',
          nativeParams: { instrument_name: 'BTC-27MAR26-70000-C' },
        },
        {
          hoko: 'ETH-08AUG25-3000-P',
          native: 'ETH-8AUG25-3000-P',
          nativeParams: { instrument_name: 'ETH-8AUG25-3000-P' },
        },
      ],
    },
    {
      marketType: 'option',
      variant: 'USDC-margined (linear) option, currency USDC',
      hokoFormat: 'BASE_USDC-DDMMMYY-STRIKE-C|P',
      nativeFormat: 'BASE_USDC-DMMMYY-STRIKE-C|P',
      rule: 'Same date rule; a fractional strike is written with d instead of the decimal point (1.3 → 1d3).',
      examples: [
        {
          hoko: 'XRP_USDC-30SEP26-1.3-C',
          native: 'XRP_USDC-30SEP26-1d3-C',
          nativeParams: { instrument_name: 'XRP_USDC-30SEP26-1d3-C' },
        },
      ],
    },
    {
      marketType: 'perp',
      variant: 'coin-margined (inverse) perpetual',
      hokoFormat: 'BASE-USD-PERP',
      nativeFormat: 'BASE-PERPETUAL',
      rule: 'BASE-USD-PERP ↔ BASE-PERPETUAL.',
      examples: [
        {
          hoko: 'BTC-USD-PERP',
          native: 'BTC-PERPETUAL',
          nativeParams: { instrument_name: 'BTC-PERPETUAL' },
        },
      ],
    },
    {
      marketType: 'perp',
      variant: 'USDC-margined (linear) perpetual',
      hokoFormat: 'BASE-USDC-PERP',
      nativeFormat: 'BASE_USDC-PERPETUAL',
      rule: 'BASE-USDC-PERP ↔ BASE_USDC-PERPETUAL.',
      examples: [
        {
          hoko: 'ETH-USDC-PERP',
          native: 'ETH_USDC-PERPETUAL',
          nativeParams: { instrument_name: 'ETH_USDC-PERPETUAL' },
        },
      ],
    },
  ],
  categories: {
    instruments: {
      provided: true,
      rest: [
        // market-data.md#public-get-instruments
        {
          id: 'getInstruments',
          method: 'GET',
          path: '/api/v2/public/get_instruments',
          summary: 'Active (or recently expired) instruments of a currency.',
          marketTypes: ['option', 'perp'],
          params: [
            {
              name: 'currency',
              required: true,
              description:
                'BTC / ETH / USDC / USDT / EURR / any. USDC holds every linear option and perpetual (SOL_USDC-…, BTC_USDC-…)',
            },
            {
              name: 'kind',
              required: false,
              description:
                'future / option / spot / future_combo / option_combo',
            },
            {
              name: 'expired',
              required: false,
              description: 'true = recently expired instead of active',
            },
          ],
          example: { currency: 'BTC', kind: 'future' },
          responseFields: [
            {
              path: 'result[].instrument_name',
              description: 'Native instrument name',
            },
            { path: 'result[].kind', description: 'future / option / …' },
            {
              path: 'result[].contract_size',
              description:
                'Contract size (inverse perps / futures: USD; options: base coin)',
            },
            { path: 'result[].tick_size', description: 'Minimum price step' },
            {
              path: 'result[].min_trade_amount',
              description: 'Minimum order amount',
            },
            {
              path: 'result[].expiration_timestamp',
              description: 'Expiry (ms)',
            },
            {
              path: 'result[].price_index',
              description: 'Index the instrument settles on (index_name)',
            },
            { path: 'result[].is_active', description: 'Tradable now' },
          ],
          pagination: { style: 'none', description: 'Full list in one call.' },
          rateLimit: '1 request / s sustained, burst 50 (10,000 credits each)',
          docsUrl: doc('public-get_instruments'),
          notes: [
            'Options add strike and option_type (call / put).',
            'Prefer caching this: it has the tightest limit of all public methods.',
          ],
        },
      ],
      ws: [],
    },
    ticker: {
      provided: true,
      rest: [
        // market-data.md#public-ticker
        {
          id: 'ticker',
          method: 'GET',
          path: '/api/v2/public/ticker',
          summary:
            'Last / best bid-ask / mark / index / 24 h stats / open interest; options add IV and greeks, perpetuals add funding.',
          marketTypes: ['option', 'perp'],
          params: [INSTRUMENT],
          example: { instrument_name: 'BTC-PERPETUAL' },
          responseFields: [
            {
              path: 'result.instrument_name',
              description: 'Native instrument name',
            },
            { path: 'result.last_price', description: 'Last trade price' },
            { path: 'result.best_bid_price', description: 'Best bid' },
            { path: 'result.best_ask_price', description: 'Best ask' },
            { path: 'result.mark_price', description: 'Mark price' },
            { path: 'result.index_price', description: 'Index price' },
            {
              path: 'result.open_interest',
              description:
                'Open interest (inverse perps / futures: USD; options: base coin)',
            },
            { path: 'result.stats.volume', description: '24 h volume (base)' },
            { path: 'result.timestamp', description: 'Snapshot time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-ticker'),
          notes: [
            'Option prices (last / bid / ask / mark) of coin-margined options are in the underlying coin; multiply by underlying_price or index_price for USD.',
          ],
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'ticker.{instrument_name}.{interval}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["ticker.BTC-PERPETUAL.100ms"]}}',
          summary: 'Ticker pushes (same fields as public/ticker).',
        },
      ],
    },
    orderbook: {
      provided: true,
      rest: [
        // market-data.md#public-get-order-book
        {
          id: 'getOrderBook',
          method: 'GET',
          path: '/api/v2/public/get_order_book',
          summary: 'Order book plus the ticker fields.',
          marketTypes: ['option', 'perp'],
          params: [
            INSTRUMENT,
            {
              name: 'depth',
              required: false,
              description: '1 / 5 / 10 / 20 / 50 / 100 / 1000 / 10000',
            },
          ],
          example: { instrument_name: 'BTC-PERPETUAL', depth: '5' },
          responseFields: [
            {
              path: 'result.bids',
              description: '[price, amount] descending',
            },
            { path: 'result.asks', description: '[price, amount] ascending' },
            { path: 'result.timestamp', description: 'Book time (ms)' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_order_book'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'book.{instrument_name}.{interval}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["book.BTC-PERPETUAL.100ms"]}}',
          summary:
            'Full book snapshot then increments; book.{instrument_name}.{group}.{depth}.{interval} for grouped snapshots.',
        },
      ],
    },
    candles: {
      provided: true,
      rest: [
        // market-data.md#public-get-tradingview-chart-data
        {
          id: 'chartData',
          method: 'GET',
          path: '/api/v2/public/get_tradingview_chart_data',
          summary:
            'Trade candles for a time window; works for options and perpetuals alike.',
          marketTypes: ['option', 'perp'],
          params: [
            INSTRUMENT,
            ...WINDOW,
            {
              name: 'resolution',
              required: true,
              description:
                'Minutes 1 / 3 / 5 / 10 / 15 / 30 / 60 / 120 / 180 / 360 / 720, or 1D',
            },
          ],
          example: {
            instrument_name: 'BTC-PERPETUAL',
            start_timestamp: '1796860800000',
            end_timestamp: '1796875200000',
            resolution: '60',
          },
          responseFields: [
            { path: 'result.ticks', description: 'Bar open times (ms)' },
            { path: 'result.open', description: 'Opens' },
            { path: 'result.high', description: 'Highs' },
            { path: 'result.low', description: 'Lows' },
            { path: 'result.close', description: 'Closes' },
            { path: 'result.volume', description: 'Volume in base' },
            { path: 'result.cost', description: 'Volume in quote' },
            { path: 'result.status', description: 'ok / no_data' },
          ],
          pagination: {
            style: 'time_range',
            description:
              'Parallel arrays, one element per bar, inclusive at both ends; page by moving the window.',
          },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_tradingview_chart_data'),
          notes: [
            'Before an option was listed (or with no trades yet) status is no_data.',
          ],
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'chart.trades.{instrument_name}.{resolution}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["chart.trades.BTC-PERPETUAL.60"]}}',
          summary: 'Candle updates for the current bar.',
        },
      ],
    },
    recentTrades: {
      provided: true,
      rest: [
        // market-data.md#public-get-last-trades-by-instrument
        {
          id: 'lastTradesByInstrument',
          method: 'GET',
          path: '/api/v2/public/get_last_trades_by_instrument',
          summary: 'Latest trades, filterable by sequence or time.',
          marketTypes: ['option', 'perp'],
          params: [
            INSTRUMENT,
            {
              name: 'start_seq',
              required: false,
              description: 'First trade_seq to return',
            },
            {
              name: 'end_seq',
              required: false,
              description: 'Last trade_seq to return',
            },
            {
              name: 'start_timestamp',
              required: false,
              description: 'Earliest time (ms)',
            },
            {
              name: 'end_timestamp',
              required: false,
              description: 'Latest time (ms)',
            },
            {
              name: 'count',
              required: false,
              description: 'Default 10, max 1000',
            },
            {
              name: 'sorting',
              required: false,
              description: 'asc / desc / default',
            },
          ],
          example: { instrument_name: 'BTC-PERPETUAL', count: '5' },
          responseFields: [
            { path: 'result.trades[].trade_id', description: 'Trade id' },
            {
              path: 'result.trades[].trade_seq',
              description: 'Sequence within the instrument',
            },
            { path: 'result.trades[].price', description: 'Price' },
            {
              path: 'result.trades[].amount',
              description:
                'Amount (inverse perps / futures: USD; options: base coin)',
            },
            {
              path: 'result.trades[].direction',
              description: 'Taker side buy / sell',
            },
            {
              path: 'result.trades[].mark_price',
              description: 'Mark price at the trade',
            },
            {
              path: 'result.trades[].index_price',
              description: 'Index price at the trade',
            },
            { path: 'result.trades[].timestamp', description: 'Time (ms)' },
            { path: 'result.has_more', description: 'More trades available' },
          ],
          pagination: {
            style: 'id_cursor',
            description:
              'Page with start_seq / end_seq (gapless) or the timestamps; has_more says whether to continue.',
          },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_last_trades_by_instrument'),
          notes: [
            'Option trades also carry iv (implied vol of the trade price).',
          ],
        },
        // market-data.md#public-get-last-trades-by-instrument-and-time
        {
          id: 'lastTradesByInstrumentAndTime',
          method: 'GET',
          path: '/api/v2/public/get_last_trades_by_instrument_and_time',
          summary: 'Trades of one instrument inside a time window.',
          marketTypes: ['option', 'perp'],
          params: [
            INSTRUMENT,
            ...WINDOW,
            {
              name: 'count',
              required: false,
              description: 'Default 10, max 1000',
            },
            {
              name: 'sorting',
              required: false,
              description: 'asc / desc / default',
            },
          ],
          example: {
            instrument_name: 'BTC-PERPETUAL',
            start_timestamp: '1796860800000',
            end_timestamp: '1796875200000',
            count: '5',
          },
          responseFields: [
            { path: 'result.trades[].trade_id', description: 'Trade id' },
            { path: 'result.trades[].price', description: 'Price' },
            { path: 'result.trades[].amount', description: 'Amount' },
            { path: 'result.trades[].timestamp', description: 'Time (ms)' },
            { path: 'result.has_more', description: 'More trades available' },
          ],
          pagination: {
            style: 'time_range',
            description:
              'Narrow the window or continue from the last timestamp while has_more.',
          },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_last_trades_by_instrument_and_time'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'trades.{instrument_name}.{interval}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["trades.BTC-PERPETUAL.100ms"]}}',
          summary: 'Public trade pushes.',
        },
      ],
    },
    fundingRate: {
      provided: true,
      rest: [
        // market-data.md#public-ticker (perpetual fields)
        {
          id: 'perpetualTicker',
          method: 'GET',
          path: '/api/v2/public/ticker',
          summary:
            'Current funding of a perpetual: the ticker of the perpetual.',
          marketTypes: ['perp'],
          params: [INSTRUMENT],
          example: { instrument_name: 'BTC-PERPETUAL' },
          responseFields: [
            {
              path: 'result.current_funding',
              description: 'Current instantaneous funding (perpetual only)',
            },
            {
              path: 'result.funding_8h',
              description: 'Funding accumulated over the current 8 h window',
            },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-ticker'),
          notes: [
            'Deribit funding accrues continuously (settled daily at 08:00 UTC), not in discrete 8 h payments.',
          ],
        },
        // market-data.md#public-get-funding-rate-value
        {
          id: 'fundingRateValue',
          method: 'GET',
          path: '/api/v2/public/get_funding_rate_value',
          summary: 'Funding accrued by a perpetual over a time window.',
          marketTypes: ['perp'],
          params: [INSTRUMENT, ...WINDOW],
          example: {
            instrument_name: 'BTC-PERPETUAL',
            start_timestamp: '1796860800000',
            end_timestamp: '1796889600000',
          },
          responseFields: [
            { path: 'result', description: 'Funding over the window (number)' },
          ],
          pagination: {
            style: 'time_range',
            description: 'One number per window.',
          },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_funding_rate_value'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'perpetual.{instrument_name}.{interval}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["perpetual.BTC-PERPETUAL.100ms"]}}',
          summary: 'Current interest (funding) rate pushes for a perpetual.',
        },
      ],
    },
    fundingRateHistory: {
      provided: true,
      rest: [
        // market-data.md#public-get-funding-rate-history
        {
          id: 'fundingRateHistory',
          method: 'GET',
          path: '/api/v2/public/get_funding_rate_history',
          summary: 'Hourly funding history of a perpetual.',
          marketTypes: ['perp'],
          params: [INSTRUMENT, ...WINDOW],
          example: {
            instrument_name: 'BTC-PERPETUAL',
            start_timestamp: '1796860800000',
            end_timestamp: '1796875200000',
          },
          responseFields: [
            { path: 'result[].timestamp', description: 'Hour (ms)' },
            { path: 'result[].interest_1h', description: '1 h rate' },
            { path: 'result[].interest_8h', description: '8 h rate' },
            { path: 'result[].index_price', description: 'Index price' },
          ],
          pagination: {
            style: 'time_range',
            description: 'One row per hour inside the window.',
          },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_funding_rate_history'),
        },
      ],
      ws: [],
    },
    openInterest: {
      provided: true,
      rest: [
        // market-data.md#public-get-book-summary-by-instrument
        {
          id: 'bookSummaryByInstrument',
          method: 'GET',
          path: '/api/v2/public/get_book_summary_by_instrument',
          summary: 'Summary of one instrument, including open interest.',
          marketTypes: ['option', 'perp'],
          params: [INSTRUMENT],
          example: { instrument_name: 'BTC-PERPETUAL' },
          responseFields: [
            {
              path: 'result[].open_interest',
              description:
                'Open interest (inverse perps / futures: USD; options: base coin)',
            },
            { path: 'result[].mark_price', description: 'Mark price' },
            { path: 'result[].volume', description: '24 h volume (base)' },
            {
              path: 'result[].creation_timestamp',
              description: 'Snapshot time (ms)',
            },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_book_summary_by_instrument'),
        },
      ],
      ws: [],
      notes: [
        'Per-currency totals: book summary by currency (endpoint id bookSummaryByCurrency).',
      ],
    },
    markPrice: {
      provided: true,
      rest: [
        // market-data.md#public-get-mark-price-history
        {
          id: 'markPriceHistory',
          method: 'GET',
          path: '/api/v2/public/get_mark_price_history',
          summary:
            '5-minute mark price history — only for the options that feed the volatility index; everything else returns [].',
          marketTypes: ['option'],
          params: [INSTRUMENT, ...WINDOW],
          example: {
            instrument_name: 'BTC-27MAR26-70000-C',
            start_timestamp: '1796860800000',
            end_timestamp: '1796875200000',
          },
          responseFields: [
            {
              path: 'result',
              description: '[[timestamp ms, mark price], …]',
            },
          ],
          pagination: { style: 'time_range', description: 'Move the window.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_mark_price_history'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'markprice.options.{index_name}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["markprice.options.btc_usd"]}}',
          summary: 'Mark prices of every option on an index.',
        },
      ],
      notes: [
        'Current mark price: mark_price of the ticker (endpoint id ticker).',
      ],
    },
    indexPrice: {
      provided: true,
      rest: [
        // market-data.md#public-get-index-price
        {
          id: 'indexPrice',
          method: 'GET',
          path: '/api/v2/public/get_index_price',
          summary: 'Current index price and estimated delivery price.',
          marketTypes: ['option', 'perp'],
          params: [
            {
              name: 'index_name',
              required: true,
              description:
                'btc_usd / eth_usd for the inverse products; <coin>_usdc for linear ones (btc_usdc, sol_usdc …) — the instrument’s price_index',
            },
          ],
          example: { index_name: 'btc_usd' },
          responseFields: [
            { path: 'result.index_price', description: 'Index price' },
            {
              path: 'result.estimated_delivery_price',
              description: 'Estimated delivery price',
            },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_index_price'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'deribit_price_index.{index_name}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["deribit_price_index.btc_usd"]}}',
          summary: 'Index price pushes.',
        },
      ],
    },
    optionChain: {
      provided: true,
      rest: [
        // market-data.md#public-get-book-summary-by-currency
        {
          id: 'bookSummaryByCurrency',
          method: 'GET',
          path: '/api/v2/public/get_book_summary_by_currency',
          summary:
            'Every instrument of a currency in one call; with kind=option this is the option chain with mark IV.',
          marketTypes: ['option', 'perp'],
          params: [
            {
              name: 'currency',
              required: true,
              description:
                'BTC / ETH (inverse) or USDC (every linear option: BTC_USDC-…, SOL_USDC-…) / USDT / EURR',
            },
            {
              name: 'kind',
              required: false,
              description:
                'future / option / spot / future_combo / option_combo',
            },
          ],
          example: { currency: 'BTC', kind: 'option' },
          responseFields: [
            {
              path: 'result[].instrument_name',
              description: 'Native instrument name',
            },
            { path: 'result[].mark_price', description: 'Mark price' },
            { path: 'result[].mark_iv', description: 'Mark IV (options, %)' },
            { path: 'result[].bid_price', description: 'Best bid' },
            { path: 'result[].ask_price', description: 'Best ask' },
            {
              path: 'result[].underlying_price',
              description: 'Underlying price used for IV (options)',
            },
            { path: 'result[].open_interest', description: 'Open interest' },
            { path: 'result[].volume', description: '24 h volume (base)' },
          ],
          pagination: { style: 'none', description: 'Whole currency.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_book_summary_by_currency'),
        },
      ],
      ws: [],
    },
    ivGreeks: {
      provided: true,
      rest: [
        // market-data.md#public-ticker (option fields)
        {
          id: 'optionTicker',
          method: 'GET',
          path: '/api/v2/public/ticker',
          summary: 'IV and greeks of one option: the ticker of the option.',
          marketTypes: ['option'],
          params: [INSTRUMENT],
          example: { instrument_name: 'BTC-27MAR26-70000-C' },
          responseFields: [
            { path: 'result.mark_iv', description: 'Mark IV (%)' },
            { path: 'result.bid_iv', description: 'IV of the best bid (%)' },
            { path: 'result.ask_iv', description: 'IV of the best ask (%)' },
            {
              path: 'result.greeks.delta',
              description: 'Black-Scholes delta',
            },
            { path: 'result.greeks.gamma', description: 'Gamma' },
            { path: 'result.greeks.vega', description: 'Vega' },
            {
              path: 'result.greeks.theta',
              description: 'Theta (min of 1-day and lifetime theta)',
            },
            { path: 'result.greeks.rho', description: 'Rho' },
            {
              path: 'result.underlying_price',
              description: 'Underlying price used for IV',
            },
            { path: 'result.interest_rate', description: 'Rate used for IV' },
          ],
          pagination: { style: 'none', description: 'Single snapshot.' },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-ticker'),
        },
        // market-data.md#public-get-volatility-index-data
        {
          id: 'volatilityIndexData',
          method: 'GET',
          path: '/api/v2/public/get_volatility_index_data',
          summary: 'DVOL (Deribit volatility index) candles.',
          marketTypes: ['option'],
          params: [
            {
              name: 'currency',
              required: true,
              description: 'BTC / ETH / USDC / USDT / EURR',
            },
            ...WINDOW,
            {
              name: 'resolution',
              required: true,
              description: 'Seconds 1 / 60 / 3600 / 43200, or 1D',
            },
          ],
          example: {
            currency: 'BTC',
            start_timestamp: '1796860800000',
            end_timestamp: '1796875200000',
            resolution: '3600',
          },
          responseFields: [
            {
              path: 'result.data',
              description: '[[timestamp ms, open, high, low, close], …]',
            },
            {
              path: 'result.continuation',
              description: 'Next end_timestamp to page back; null when done',
            },
          ],
          pagination: {
            style: 'continuation_token',
            description: 'Pass continuation as end_timestamp of the next call.',
          },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_volatility_index_data'),
        },
        // market-data.md#public-get-historical-volatility. The mirror's
        // response table says objects { timestamp, value }; production
        // returns [timestamp, value] pairs (measured 2026-12-10), so the
        // fields below follow the wire. BTC returned [] that day; the
        // example uses ETH so the smoke has rows to check
        {
          id: 'historicalVolatility',
          method: 'GET',
          path: '/api/v2/public/get_historical_volatility',
          summary: 'Realized (historical) volatility series of a currency.',
          marketTypes: ['option'],
          params: [
            {
              name: 'currency',
              required: true,
              description: 'BTC / ETH / USDC / USDT / EURR',
            },
          ],
          example: { currency: 'ETH' },
          responseFields: [
            { path: 'result[][0]', description: 'Timestamp (ms)' },
            { path: 'result[][1]', description: 'Volatility (%)' },
          ],
          pagination: { style: 'none', description: 'Fixed recent series.' },
          notes: [
            'Rows are [timestamp, value] arrays (the official response table describes objects). May be empty for a currency.',
          ],
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_historical_volatility'),
        },
      ],
      ws: [
        {
          connection: 'public',
          channel: 'ticker.{instrument_name}.{interval}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["ticker.BTC-27MAR26-70000-C.100ms"]}}',
          summary: 'Option ticker pushes carry IVs and greeks.',
        },
        {
          connection: 'public',
          channel: 'deribit_volatility_index.{index_name}',
          subscribe:
            '{"jsonrpc":"2.0","id":1,"method":"public/subscribe","params":{"channels":["deribit_volatility_index.btc_usd"]}}',
          summary: 'DVOL pushes.',
        },
      ],
    },
    deliveryExerciseHistory: {
      provided: true,
      rest: [
        // market-data.md#public-get-delivery-prices
        {
          id: 'deliveryPrices',
          method: 'GET',
          path: '/api/v2/public/get_delivery_prices',
          summary:
            'Historical delivery (expiry settlement) prices of an index.',
          marketTypes: ['option', 'perp'],
          params: [
            {
              name: 'index_name',
              required: true,
              description: 'btc_usd / eth_usd / <coin>_usdc …',
            },
            {
              name: 'offset',
              required: false,
              description: 'Default 0',
            },
            {
              name: 'count',
              required: false,
              description: 'Default 10, max 1000',
            },
          ],
          example: { index_name: 'btc_usd', count: '5' },
          responseFields: [
            { path: 'result.data[].date', description: 'YYYY-MM-DD' },
            {
              path: 'result.data[].delivery_price',
              description: 'Delivery price',
            },
            { path: 'result.records_total', description: 'Total records' },
          ],
          pagination: {
            style: 'offset',
            description: 'offset + count, newest first.',
          },
          rateLimit: DEFAULT_LIMIT,
          docsUrl: doc('public-get_delivery_prices'),
        },
      ],
      ws: [],
      notes: [
        'Delivery prices are per index and date (the official docs: the prices used when futures and options expire); look up the instrument’s price_index and its expiry date.',
        'public/get_last_settlements_by_currency / _by_instrument are documented but answer error 13025 method_switched_off_by_admin in production (checked 2026-12-10), so they are not listed.',
      ],
    },
  },
  notes: [
    'Amounts: inverse perpetuals / futures in USD, options and linear products in base coin.',
    'Timestamps are Unix milliseconds (numbers).',
  ],
};

/**
 * The index an instrument settles on (its `price_index`). Coin-margined
 * products sit on btc_usd / eth_usd — map.ts's `deribitIndexName`, which
 * already knows only BTC and ETH have a `_usd` index — while every
 * USDC-margined product sits on `<coin>_usdc` (measured 2026-12-10:
 * BTC_USDC options have price_index btc_usdc, not btc_usd).
 */
function settlementIndexOf(symbol: string): string {
  const head = symbol.split('-')[0] ?? '';
  const base = head.split('_')[0] ?? '';
  const linear = head.includes('_') || /-USDC-PERP$/.test(symbol);
  return linear ? `${base.toLowerCase()}_usdc` : deribitIndexName(base);
}

const DAY = 86_400_000;
const HOUR = 3_600_000;

export const deribitPublicData: PublicDataProvider = {
  catalog: deribitPublicDataCatalog,
  resolve(symbol, now) {
    const catalog = deribitPublicDataCatalog;
    const marketType = unifiedSymbolMarketType(symbol);
    assertMarketTypeSupported(catalog, marketType);
    // The adapter's mapping is looser than what Deribit lists: it passes an
    // option's BTC_USD-… (OKX's USD-margined spelling) through unchanged and
    // maps BASE-USDT-PERP to BASE_USDT-PERPETUAL, which is not an active
    // instrument (measured 2026-12-10). Refuse both rather than hand out a
    // URL that only returns an error
    if (marketType === 'option' && !/^[A-Z0-9]+(_USDC)?-/.test(symbol)) {
      throw new PublicInstrumentError(
        'invalid_symbol',
        `deribit: option underlying must be BASE or BASE_USDC: ${symbol}`,
      );
    }
    if (marketType === 'perp' && !/-USDC?-PERP$/.test(symbol)) {
      throw new PublicInstrumentError(
        'invalid_symbol',
        `deribit: perpetual quote must be USD (inverse) or USDC (linear): ${symbol}`,
      );
    }
    let instrument_name: string;
    try {
      instrument_name = refToDeribitInstrumentName({ marketType, symbol });
    } catch (err) {
      throw new PublicInstrumentError(
        'invalid_symbol',
        `deribit: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Endpoints that require a window get the last day, hour-aligned so the
    // URL is stable within the hour (cache-friendly for the caller)
    const end = Math.floor(now / HOUR) * HOUR;
    const window = {
      start_timestamp: String(end - DAY),
      end_timestamp: String(end),
    };
    const windowParams = ['start_timestamp', 'end_timestamp'];
    const index_name = settlementIndexOf(symbol);
    const id = { instrument_name };
    const links = [
      catalogLink(catalog, 'ticker', id),
      catalogLink(catalog, 'getOrderBook', { ...id, depth: '20' }, ['depth']),
      catalogLink(
        catalog,
        'chartData',
        { ...id, ...window, resolution: '60' },
        [...windowParams, 'resolution'],
      ),
      catalogLink(catalog, 'lastTradesByInstrument', { ...id, count: '100' }, [
        'count',
        'start_timestamp',
        'end_timestamp',
        'sorting',
      ]),
      catalogLink(catalog, 'bookSummaryByInstrument', id),
      catalogLink(catalog, 'indexPrice', { index_name }),
      catalogLink(catalog, 'deliveryPrices', { index_name, count: '10' }, [
        'offset',
        'count',
      ]),
    ];
    if (marketType === 'perp') {
      links.push(
        catalogLink(
          catalog,
          'fundingRateHistory',
          { ...id, ...window },
          windowParams,
        ),
      );
    } else {
      links.push(
        catalogLink(catalog, 'bookSummaryByCurrency', {
          currency: deribitCurrencyForSymbol(symbol),
          kind: 'option',
        }),
      );
    }
    return {
      exchange: 'deribit',
      symbol,
      marketType,
      nativeId: instrument_name,
      nativeParams: id,
      links,
      notes:
        marketType === 'option'
          ? [
              'IV and greeks: mark_iv / bid_iv / ask_iv / greeks of the ticker link.',
            ]
          : [
              'Current funding: current_funding / funding_8h of the ticker link.',
            ],
    };
  },
};
