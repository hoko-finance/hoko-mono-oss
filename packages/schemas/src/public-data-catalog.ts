import { z } from 'zod';
import { exchangeId, marketType } from './exchange';

/**
 * Catalog of each exchange's **public** market-data endpoints (#2188, epic
 * #2181), served to AI agents by the api under `/agent/v1/data-sources`.
 *
 * Why a directory and not a proxy: an agent analysing a user's trades
 * sometimes needs data Hoko doesn't store (candles around a fill, the funding
 * rate at that time, an option's IV / greeks, open interest …). Every one of
 * those is public on the exchange; what the agent lacks is *where* to ask
 * and *how the instrument is spelled there*. Answering that costs us nothing,
 * whereas proxying would put the agent's traffic on our egress IP — the same
 * IP order pricing rides on (audit M-2 in the api's rate-limit middleware).
 *
 * The data itself lives next to each adapter
 * (`packages/exchange-adapters/src/adapters/<x>/public-data-catalog.ts`);
 * this file only fixes its shape, so a new exchange can't silently leave a
 * category out: every category key is required, and an exchange that lacks
 * one must say so (`provided: false` + why).
 */

/**
 * Data categories. One endpoint list per category; candles cover every
 * market type the endpoint accepts (option candles included — see each
 * endpoint's `marketTypes`), so there is no separate option-candles key.
 */
export const PUBLIC_DATA_CATEGORIES = [
  'instruments',
  'ticker',
  'orderbook',
  'candles',
  'recentTrades',
  'fundingRate',
  'fundingRateHistory',
  'openInterest',
  'markPrice',
  'indexPrice',
  'optionChain',
  'ivGreeks',
  'deliveryExerciseHistory',
] as const;
export const publicDataCategory = z.enum(PUBLIC_DATA_CATEGORIES);
export type PublicDataCategory = z.infer<typeof publicDataCategory>;

export const publicEndpointParam = z.strictObject({
  name: z.string().min(1),
  required: z.boolean(),
  /** Allowed values / defaults / limits, as the exchange documents them */
  description: z.string().min(1),
});

/**
 * A key field of the response, addressed from the JSON root: `.` descends
 * into an object, `[]` into every element of an array, `[n]` into a
 * positional element (`data[][0]` = first column of each candle row).
 * The smoke script resolves exactly this syntax against live responses, so
 * a path here is something we have seen, not something we assume.
 */
export const publicResponseField = z.strictObject({
  path: z.string().regex(/^[A-Za-z_][\w]*(\.[A-Za-z_]\w*|\[\d*\])*$/),
  description: z.string().min(1),
});

export const publicPagination = z.strictObject({
  style: z.enum([
    /** Single page, no paging parameters */
    'none',
    /** after / before (or similar) take a timestamp of the previous page */
    'time_cursor',
    /** after / before take an id of the previous page */
    'id_cursor',
    /** A page number */
    'page',
    /** offset + count */
    'offset',
    /** An opaque continuation token returned by the previous page */
    'continuation_token',
    /** A required start / end window; narrow it to page */
    'time_range',
  ]),
  description: z.string().min(1),
});

export const publicRestEndpoint = z.strictObject({
  /**
   * Unique within one exchange's catalog; `resolve` links point back to it.
   * The same path may appear under two ids when the category view needs
   * different parameters (OKX `/market/tickers` for one product type vs the
   * option chain of one underlying).
   */
  id: z.string().regex(/^[a-z][a-zA-Z0-9]*$/),
  method: z.literal('GET'),
  /** Appended to `rest.production` (or the demo base URL) */
  path: z.string().startsWith('/'),
  summary: z.string().min(1),
  /** Which Hoko market types the endpoint serves */
  marketTypes: z.array(marketType).min(1),
  params: z.array(publicEndpointParam),
  /** A working query for documentation; every key is one of `params` */
  example: z.record(z.string(), z.string()),
  responseFields: z.array(publicResponseField).min(1),
  pagination: publicPagination,
  /** As the exchange documents it, with the counting basis (IP, IP + instrument …) */
  rateLimit: z.string().min(1),
  docsUrl: z.url(),
  notes: z.array(z.string()).optional(),
});
export type PublicRestEndpoint = z.infer<typeof publicRestEndpoint>;

export const publicWsChannel = z.strictObject({
  /** Key into the exchange's `ws.production` / `ws.demo` URL map */
  connection: z.string().min(1),
  channel: z.string().min(1),
  /** A complete subscribe message, ready to send */
  subscribe: z.string().min(1),
  summary: z.string().min(1),
});

export const publicDataCategoryEntry = z.discriminatedUnion('provided', [
  z.strictObject({
    provided: z.literal(true),
    rest: z.array(publicRestEndpoint).min(1),
    ws: z.array(publicWsChannel),
    notes: z.array(z.string()).optional(),
  }),
  z.strictObject({
    provided: z.literal(false),
    /** Why — so "not provided" is a fact about the exchange, not an omission */
    reason: z.string().min(1),
    /** Nearest substitute, if any */
    alternatives: z.array(z.string()).optional(),
  }),
]);
export type PublicDataCategoryEntry = z.infer<typeof publicDataCategoryEntry>;

/**
 * Hoko unified symbol ↔ exchange-native instrument id, one row per market
 * type / margin family. The rules are descriptions of the adapter's own
 * mapping functions (which `resolve` calls), not a second implementation.
 */
export const symbolConversionRule = z.strictObject({
  marketType,
  /** e.g. "USDT-margined linear", "coin-margined (inverse)" */
  variant: z.string().min(1),
  hokoFormat: z.string().min(1),
  nativeFormat: z.string().min(1),
  rule: z.string().min(1),
  examples: z
    .array(
      z.strictObject({
        hoko: z.string().min(1),
        native: z.string().min(1),
        /** Query parameters that identify the instrument on the exchange */
        nativeParams: z.record(z.string(), z.string()),
      }),
    )
    .min(1),
});
export type SymbolConversionRule = z.infer<typeof symbolConversionRule>;

const categoryEntries = z.strictObject(
  Object.fromEntries(
    PUBLIC_DATA_CATEGORIES.map((c) => [c, publicDataCategoryEntry]),
  ) as Record<PublicDataCategory, typeof publicDataCategoryEntry>,
);

export const exchangePublicDataCatalog = z.strictObject({
  exchange: exchangeId,
  displayName: z.string().min(1),
  /** API generation the catalog covers (Bitget: UTA v3 only) */
  apiVersion: z.string().min(1),
  docsUrl: z.url(),
  /** Date of the doc snapshot every entry was checked against */
  docsCheckedAt: z.iso.date(),
  rest: z.strictObject({
    production: z.url(),
    /**
     * Demo / testnet market data. Not a copy of live: each exchange runs a
     * separate matching book there (see core/market-env.ts in the adapters).
     */
    demo: z
      .strictObject({
        baseUrl: z.url(),
        /** Headers that switch the environment on the same host */
        headers: z.record(z.string(), z.string()),
        notes: z.string().min(1),
      })
      .nullable(),
    /** How a success / an error looks on the wire */
    envelope: z.string().min(1),
  }),
  ws: z.strictObject({
    production: z.record(z.string(), z.url()),
    demo: z.record(z.string(), z.url()).nullable(),
    notes: z.array(z.string()),
  }),
  rateLimits: z.strictObject({
    summary: z.string().min(1),
    details: z.array(z.string()),
  }),
  /** Market types Hoko can map a unified symbol for on this exchange */
  marketTypes: z.array(marketType).min(1),
  symbolRules: z.array(symbolConversionRule).min(1),
  categories: categoryEntries,
  notes: z.array(z.string()),
});
export type ExchangePublicDataCatalog = z.infer<
  typeof exchangePublicDataCatalog
>;

/** `GET /agent/v1/data-sources` */
export const publicDataCatalogList = z.strictObject({
  exchanges: z.array(exchangePublicDataCatalog),
});
export type PublicDataCatalogList = z.infer<typeof publicDataCatalogList>;

/** One ready-to-call public URL for a resolved instrument */
export const resolvedPublicLink = z.strictObject({
  category: publicDataCategory,
  /** `id` of the catalog endpoint this URL instantiates */
  endpointId: z.string().min(1),
  method: z.literal('GET'),
  url: z.url(),
  /**
   * Parameters the caller is expected to change (time window, interval,
   * page size); the URL carries a working default for each
   */
  adjustableParams: z.array(z.string()),
});
export type ResolvedPublicLink = z.infer<typeof resolvedPublicLink>;

/** `GET /agent/v1/instruments/resolve` */
export const resolvedPublicInstrument = z.strictObject({
  exchange: exchangeId,
  /** Hoko unified symbol, as given */
  symbol: z.string(),
  marketType,
  /** The exchange's own instrument id */
  nativeId: z.string(),
  /** Query parameters that identify the instrument on the exchange */
  nativeParams: z.record(z.string(), z.string()),
  links: z.array(resolvedPublicLink).min(1),
  notes: z.array(z.string()),
});
export type ResolvedPublicInstrument = z.infer<typeof resolvedPublicInstrument>;
