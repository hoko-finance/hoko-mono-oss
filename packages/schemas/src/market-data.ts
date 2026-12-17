import { z } from 'zod';
import {
  type CandleInterval,
  candleInterval,
  candleIntervalMs,
} from './market';

/**
 * Market-data sources for the 「行情」 page's stocks / ETF / forex / futures /
 * index windows (epic #2287). Each user enters their **own** key in settings:
 * the free tiers of both sources license personal use only, so data fetched
 * with one user's key is shown to that user alone (and cached per user).
 *
 * - `alpaca`: US stocks and ETFs (NASDAQ / NYSE / AMEX …). Key id + secret.
 * - `massive` (formerly Polygon.io): forex, CME futures, indices. One key.
 */
export const marketDataProvider = z.enum(['alpaca', 'massive']);
export type MarketDataProvider = z.infer<typeof marketDataProvider>;
export const MARKET_DATA_PROVIDERS = marketDataProvider.options;

/**
 * Every source a class can be read from: the keyed providers above, and
 * `yahoo` — Yahoo Finance's unofficial endpoints (#2318), no key, switched
 * on per user in settings (`PUT /market-data/yahoo`). Decided 2026-12-15
 * for the gaps no free key fills (Massive's free plan has no SPX / DJI /
 * VIX, and its forex and futures stop at the previous close), knowing what
 * it costs: no license (Yahoo's terms allow personal use only), no SLA (its
 * endpoints change and rate-limit without notice), and the api's own egress
 * calls it. The settings card says so where the switch is
 */
export const marketDataSource = z.enum(['alpaca', 'massive', 'yahoo']);
export type MarketDataSource = z.infer<typeof marketDataSource>;
export const MARKET_DATA_SOURCES = marketDataSource.options;

/** Whether a source works off a stored key (vs. a switch: `yahoo`) */
export function isKeyedSource(s: MarketDataSource): s is MarketDataProvider {
  return s !== 'yahoo';
}

/**
 * One key field. Loose on purpose: neither vendor documents a fixed shape,
 * and a wrong-but-plausible key is caught by the verification call anyway.
 * The charset keeps whitespace and quotes (paste accidents) out.
 */
const keyField = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * Asset classes a window can show from these sources (crypto stays with the
 * exchanges). Same ids as the symbol search's tabs
 */
export const marketDataAssetClass = z.enum([
  'stock',
  'etf',
  'forex',
  'futures',
  'index',
]);
export type MarketDataAssetClass = z.infer<typeof marketDataAssetClass>;
export const MARKET_DATA_ASSET_CLASSES = marketDataAssetClass.options;

/**
 * Which source can serve which class, in the order a class falls back
 * through them. Listed in settings as is, so a user sees what each key
 * unlocks. Alpaca's free tier: 200 requests / min, full-market history
 * except the last 15 minutes. Massive's: 5 requests / min per class, mostly
 * end-of-day — hence Alpaca first for stocks and ETFs. Yahoo (#2318) covers
 * every class and comes last: a key the user holds is a licensed source,
 * Yahoo only when chosen or when nothing else serves
 */
export const MARKET_DATA_COVERAGE: Readonly<
  Record<MarketDataAssetClass, readonly MarketDataSource[]>
> = {
  stock: ['alpaca', 'massive', 'yahoo'],
  etf: ['alpaca', 'massive', 'yahoo'],
  forex: ['massive', 'yahoo'],
  futures: ['massive', 'yahoo'],
  index: ['massive', 'yahoo'],
};

/**
 * The user's choice of source per class (`PUT /market-data/routing`). Only
 * classes with more than one source are worth a choice; an absent class
 * takes the coverage order. A choice naming a source that can't serve the
 * class is refused
 */
export const marketDataRouting = z
  .partialRecord(marketDataAssetClass, marketDataSource)
  .refine(
    (r) =>
      Object.entries(r).every(([cls, p]) =>
        MARKET_DATA_COVERAGE[cls as MarketDataAssetClass].includes(
          p as MarketDataSource,
        ),
      ),
    { message: 'provider_not_covering_class' },
  );
export type MarketDataRouting = z.infer<typeof marketDataRouting>;

/**
 * What a stored key's plan includes (#2311): `true` = the vendor served it
 * with this key, `false` = it refused the class itself (not every 403 does:
 * a plan also refuses timeframes and recency — api's `refusalSpeaksForClass`
 * and `massivePlanRefusal` say which count), absent = not known yet (never
 * asked, or the answer couldn't tell: rate limit, timeout, another refusal).
 * Unknown counts as included: a key is only kept from data on the vendor's
 * word.
 *
 * Per class for what a plan sells whole (stocks, forex, futures), and per
 * ticker (`tickers`, keyed `index:SPX`) for what it sells ticker by ticker:
 * Massive's free Indices Basic has "limited index tickers" — measured with a
 * free key 2026-12-15, I:NDX and I:COMP 200, I:SPX, I:DJI and I:VIX 403. For
 * those classes the class flag is derived from the tickers (any included →
 * included; every listed one refused → not), so one refused index doesn't
 * lock the rest
 */
const entitlementFlags = Object.fromEntries(
  MARKET_DATA_ASSET_CLASSES.map((c) => [c, z.boolean().optional()]),
) as Record<MarketDataAssetClass, z.ZodOptional<z.ZodBoolean>>;

export const marketDataEntitlements = z.object({
  ...entitlementFlags,
  tickers: z.record(z.string(), z.boolean()).optional(),
});
export type MarketDataEntitlements = z.infer<typeof marketDataEntitlements>;

/** Classes a plan sells ticker by ticker (see `marketDataEntitlements`) */
export const PER_TICKER_CLASSES: readonly MarketDataAssetClass[] = ['index'];

/** `tickers` key of one symbol: `index:SPX` */
export function entitlementKey(
  cls: MarketDataAssetClass,
  ticker: string,
): string {
  return `${cls}:${ticker}`;
}

/** Whether this key's plan includes one symbol (undefined = unknown) */
export function tickerEntitled(
  ent: MarketDataEntitlements | undefined,
  cls: MarketDataAssetClass,
  ticker: string,
): boolean | undefined {
  if (!PER_TICKER_CLASSES.includes(cls)) return ent?.[cls];
  return ent?.tickers?.[entitlementKey(cls, ticker)];
}

/** Some of the class's tickers are known refused while the class isn't */
export function partlyEntitled(
  ent: MarketDataEntitlements | undefined,
  cls: MarketDataAssetClass,
): boolean {
  if (!PER_TICKER_CLASSES.includes(cls) || ent?.[cls] === false) return false;
  return Object.entries(ent?.tickers ?? {}).some(
    ([k, v]) => k.startsWith(`${cls}:`) && v === false,
  );
}

/**
 * The source a class is read from: the user's choice if it has a key whose
 * plan includes the class, else the first covering source that has one;
 * null = none (the symbol search shows "add a key" or "your plan lacks it"
 * there, `marketDataClassBlock` tells which). `configured` holds the keyed
 * providers with a key, and `yahoo` when its switch is on
 */
export function resolveMarketDataSource(
  cls: MarketDataAssetClass,
  routing: MarketDataRouting,
  configured: ReadonlySet<MarketDataSource>,
  entitlements: Partial<
    Record<MarketDataProvider, MarketDataEntitlements>
  > = {},
): MarketDataSource | null {
  const usable = (p: MarketDataSource) =>
    configured.has(p) &&
    (!isKeyedSource(p) || entitlements[p]?.[cls] !== false);
  const chosen = routing[cls];
  if (chosen && usable(chosen)) return chosen;
  return MARKET_DATA_COVERAGE[cls].find(usable) ?? null;
}

/** The sources a user can read from: keys held, and Yahoo if switched on */
export function configuredSources(
  settings: Pick<MarketDataSettings, 'providers' | 'yahoo'>,
): Set<MarketDataSource> {
  const out = new Set<MarketDataSource>(
    settings.providers.filter((p) => p.configured).map((p) => p.provider),
  );
  // Optional on read: an api from before #2318 answers without it, and a
  // web build can reach it first (the PWA keeps its bundle, deploys roll)
  if (settings.yahoo?.enabled) out.add('yahoo');
  return out;
}

/**
 * Why a class has no source: `no_key` (no covering key at all) or `plan`
 * (keys are there, every one's plan lacks the class); null = it has one
 */
export function marketDataClassBlock(
  cls: MarketDataAssetClass,
  settings: Pick<MarketDataSettings, 'providers' | 'routing' | 'yahoo'>,
): 'no_key' | 'plan' | null {
  const configured = configuredSources(settings);
  const entitlements = Object.fromEntries(
    settings.providers.map((p) => [p.provider, p.entitlements]),
  );
  if (resolveMarketDataSource(cls, settings.routing, configured, entitlements))
    return null;
  return MARKET_DATA_COVERAGE[cls].some((p) => configured.has(p))
    ? 'plan'
    : 'no_key';
}

/**
 * The finest bar each source serves per class: the 「行情」 page's interval
 * picker offers nothing finer for a window on that source (Vela's per-symbol
 * `timeframes.finest`), and `/market-data/bars` refuses it. Every source here
 * bottoms out at one minute today (measured 2026-12-15, #2281) — the table is
 * what a coarser source (daily-only data, say) plugs into. Yahoo's minute
 * bars reach back about 30 days only: older pages come back empty, which the
 * chart reads as the start of history
 */
export const MARKET_DATA_FINEST: Readonly<
  Record<
    MarketDataSource,
    Partial<Record<MarketDataAssetClass, CandleInterval>>
  >
> = {
  alpaca: { stock: '1m', etf: '1m' },
  massive: {
    stock: '1m',
    etf: '1m',
    forex: '1m',
    futures: '1m',
    index: '1m',
  },
  yahoo: {
    stock: '1m',
    etf: '1m',
    forex: '1m',
    futures: '1m',
    index: '1m',
  },
};

/** The finest bar `provider` serves for `cls` (null = it doesn't serve it) */
export function finestIntervalOf(
  provider: MarketDataSource,
  cls: MarketDataAssetClass,
): CandleInterval | null {
  return MARKET_DATA_FINEST[provider][cls] ?? null;
}

/** Whether `interval` is at least as coarse as the source's finest */
export function servesInterval(
  provider: MarketDataSource,
  cls: MarketDataAssetClass,
  interval: CandleInterval,
): boolean {
  const finest = finestIntervalOf(provider, cls);
  return (
    finest !== null && candleIntervalMs[interval] >= candleIntervalMs[finest]
  );
}

/** Alpaca: `APCA-API-KEY-ID` + `APCA-API-SECRET-KEY` */
export const alpacaCredentials = z.strictObject({
  keyId: keyField,
  secretKey: keyField,
});
export type AlpacaCredentials = z.infer<typeof alpacaCredentials>;

/** Massive: one `apiKey` */
export const massiveCredentials = z.strictObject({ apiKey: keyField });
export type MassiveCredentials = z.infer<typeof massiveCredentials>;

/** `PUT /market-data/credentials` body */
export const putMarketDataCredentials = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('alpaca'),
    credentials: alpacaCredentials,
  }),
  z.strictObject({
    provider: z.literal('massive'),
    credentials: massiveCredentials,
  }),
]);
export type PutMarketDataCredentials = z.infer<typeof putMarketDataCredentials>;

/** Characters of the key shown back (its tail), to tell which key is stored */
export const MARKET_DATA_KEY_HINT_LEN = 4;

/**
 * What the api says about a stored key: never the key itself. `keyHint` is
 * the last 4 characters of the key id (Alpaca) or key (Massive)
 */
export const marketDataCredentialStatus = z.object({
  provider: marketDataProvider,
  configured: z.boolean(),
  keyHint: z.string().nullable(),
  /** ISO time of the last successful check against the vendor */
  verifiedAt: z.string().nullable(),
  /** What this key's plan includes, as far as known (#2311); {} without a key */
  entitlements: marketDataEntitlements,
});
export type MarketDataCredentialStatus = z.infer<
  typeof marketDataCredentialStatus
>;

/**
 * Why a key was refused on save (`error` of the 400 / 502):
 * - `credentials_invalid`: the vendor said 401 / 403
 * - `vendor_unreachable`: timeout, 5xx or a network error — nothing stored,
 *   try again
 */
export const marketDataCredentialError = z.enum([
  'credentials_invalid',
  'vendor_unreachable',
]);
export type MarketDataCredentialError = z.infer<
  typeof marketDataCredentialError
>;

/** Yahoo's switch (#2318): off until the user turns it on */
export const marketDataYahooSettings = z.object({ enabled: z.boolean() });
export type MarketDataYahooSettings = z.infer<typeof marketDataYahooSettings>;

/** `PUT /market-data/yahoo` body */
export const putMarketDataYahoo = z.strictObject({ enabled: z.boolean() });

/** `GET /market-data/settings`: the keys' state and the routing, never a key */
export const marketDataSettings = z.object({
  providers: z.array(marketDataCredentialStatus),
  routing: marketDataRouting,
  yahoo: marketDataYahooSettings,
});
export type MarketDataSettings = z.infer<typeof marketDataSettings>;

/** One symbol of a class (`GET /market-data/symbols`) */
export const marketDataSymbol = z.object({
  /**
   * Vendor-neutral: `AAPL`, `EURUSD`, `SPX`, `ES1!` (front-month futures,
   * TradingView's spelling) — the class's vendor may change with the user's
   * choice, the ticker doesn't
   */
  ticker: z.string(),
  description: z.string(),
  type: marketDataAssetClass,
  /** Listing venue (NASDAQ, NYSE, AMEX, CBOE, CME, CBOT, NYMEX, COMEX) */
  prefix: z.string().optional(),
});
export type MarketDataSymbolRow = z.infer<typeof marketDataSymbol>;

export const marketDataSymbols = z.object({
  source: marketDataSource,
  /** The finest bar this class is served at from `source` (MARKET_DATA_FINEST) */
  finest: candleInterval,
  symbols: z.array(marketDataSymbol),
});

/** `GET /market-data/quote`: last price and the previous close */
export const marketDataQuote = z.object({
  ticker: z.string(),
  price: z.string(),
  prevClose: z.string().nullable(),
  ts: z.number(),
});

/**
 * Why a data request failed (`error` of the 4xx / 5xx):
 * - `no_source`: no key the user holds covers the class → settings
 * - `credentials_invalid`: the vendor refused the stored key (401)
 * - `plan_not_entitled`: the key's plan lacks this data (Massive free: indices)
 * - `rate_limited`: the vendor's per-minute quota; Retry-After set
 * - `not_found`: no such symbol
 * - `vendor_unreachable`: timeout / 5xx
 * - `interval_not_served`: finer than the source's finest bar (`finest` in
 *   the body)
 */
export const marketDataFailure = z.enum([
  'no_source',
  'interval_not_served',
  'credentials_invalid',
  'plan_not_entitled',
  'rate_limited',
  'not_found',
  'vendor_unreachable',
]);
export type MarketDataFailureCode = z.infer<typeof marketDataFailure>;
