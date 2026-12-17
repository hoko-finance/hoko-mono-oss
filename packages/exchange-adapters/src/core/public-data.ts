import type {
  ExchangePublicDataCatalog,
  MarketType,
  PublicDataCategory,
  PublicRestEndpoint,
  ResolvedPublicInstrument,
  ResolvedPublicLink,
} from '@hoko/schemas';

/**
 * Shared plumbing for the public-data catalogs (#2188). Each adapter owns its
 * catalog (`adapters/<x>/public-data-catalog.ts`) and its resolver; this file
 * only holds what all of them need: telling a unified symbol's market type
 * apart, a typed rejection, and turning a catalog endpoint into a URL.
 */

/**
 * Why a resolve was refused. Both are the caller's input, never upstream
 * state: resolve is pure conversion and never asks the exchange whether the
 * instrument exists (that would be the proxying the catalog avoids).
 */
export class PublicInstrumentError extends Error {
  constructor(
    readonly code: 'invalid_symbol' | 'unsupported_market_type',
    message: string,
  ) {
    super(message);
    this.name = 'PublicInstrumentError';
  }
}

/**
 * Shapes of Hoko unified symbols. The option pattern is the one
 * apps/api/src/routes/options.ts validates with (first segment may carry
 * `_USD` / `_USDC` for USD-margined); perp and spot follow the markets
 * routes (`BASE-QUOTE[-PERP]`).
 */
const OPTION_RE =
  /^[A-Z0-9]+(?:_USD[A-Z]*)?-\d{2}[A-Z]{3}\d{2}-\d+(?:\.\d+)?-[CP]$/;
const PERP_RE = /^[A-Z0-9]+-[A-Z0-9]+-PERP$/;
const SPOT_RE = /^[A-Z0-9]+-[A-Z0-9]+$/;

/** Longest live unified symbol is ~26 chars; anything past this is junk */
export const MAX_UNIFIED_SYMBOL_LENGTH = 40;

export function unifiedSymbolMarketType(symbol: string): MarketType {
  if (symbol.length <= MAX_UNIFIED_SYMBOL_LENGTH) {
    if (OPTION_RE.test(symbol)) return 'option';
    if (PERP_RE.test(symbol)) return 'perp';
    if (SPOT_RE.test(symbol)) return 'spot';
  }
  throw new PublicInstrumentError(
    'invalid_symbol',
    `not a Hoko unified symbol: ${symbol} (expected BASE-QUOTE, BASE-QUOTE-PERP or UNDERLYING-DDMMMYY-STRIKE-C|P)`,
  );
}

/** Every REST endpoint of a catalog, across categories */
export function catalogEndpoints(
  catalog: ExchangePublicDataCatalog,
): { category: PublicDataCategory; endpoint: PublicRestEndpoint }[] {
  return Object.entries(catalog.categories).flatMap(([category, entry]) =>
    entry.provided
      ? entry.rest.map((endpoint) => ({
          category: category as PublicDataCategory,
          endpoint,
        }))
      : [],
  );
}

/**
 * Build one resolve link from a catalog endpoint. Throws (a programming
 * error, caught by the catalog tests) when the endpoint id is unknown or a
 * query key isn't a documented parameter: a link must never use a
 * parameter the catalog doesn't list, or the two drift apart unseen.
 */
export function catalogLink(
  catalog: ExchangePublicDataCatalog,
  endpointId: string,
  query: Record<string, string>,
  adjustableParams: string[] = [],
): ResolvedPublicLink {
  const hit = catalogEndpoints(catalog).find(
    (e) => e.endpoint.id === endpointId,
  );
  if (!hit) {
    throw new Error(`${catalog.exchange}: no catalog endpoint ${endpointId}`);
  }
  const documented = new Set(hit.endpoint.params.map((p) => p.name));
  for (const key of [...Object.keys(query), ...adjustableParams]) {
    if (!documented.has(key)) {
      throw new Error(
        `${catalog.exchange}.${endpointId}: ${key} is not a documented parameter`,
      );
    }
  }
  const qs = new URLSearchParams(query).toString();
  return {
    category: hit.category,
    endpointId,
    method: 'GET',
    url: `${catalog.rest.production}${hit.endpoint.path}${qs ? `?${qs}` : ''}`,
    adjustableParams,
  };
}

/**
 * One exchange's catalog plus its resolver. The registry
 * (`public-data-catalogs.ts`) holds one per exchange; a new adapter
 * (Hyperliquid, Derive …) adds its own entry there.
 */
export interface PublicDataProvider {
  catalog: ExchangePublicDataCatalog;
  /**
   * Unified symbol → native id + ready-to-call URLs. `now` anchors the
   * default time window of endpoints that require one (Deribit candles /
   * funding history); throws PublicInstrumentError on bad input.
   */
  resolve(symbol: string, now: number): ResolvedPublicInstrument;
}

/**
 * Does a response carry a catalog field path (syntax in @hoko/schemas'
 * `publicResponseField`: `.key`, `[]` = every element, `[n]` = position)?
 *
 * - `present`: reached on every branch (null counts — "no best bid" is
 *   null on Deribit, and that's still the documented field);
 * - `missing`: some branch lacks it — the catalog is wrong or upstream
 *   changed, which is what the smoke exists to catch;
 * - `empty`: an array on the way was empty, so nothing below it could be
 *   checked. Not a pass, not a failure: the smoke reports it separately.
 */
export function probeResponsePath(
  root: unknown,
  path: string,
): 'present' | 'missing' | 'empty' {
  const tokens = path.match(/[A-Za-z_]\w*|\[\d*\]/g) ?? [];
  let values: unknown[] = [root];
  for (const token of tokens) {
    if (token === '[]') {
      if (!values.every(Array.isArray)) return 'missing';
      values = (values as unknown[][]).flat();
      if (values.length === 0) return 'empty';
    } else if (token.startsWith('[')) {
      const i = Number(token.slice(1, -1));
      if (!values.every((v) => Array.isArray(v) && i < v.length)) {
        return 'missing';
      }
      values = values.map((v) => (v as unknown[])[i]);
    } else {
      if (
        !values.every(
          (v) => typeof v === 'object' && v !== null && Object.hasOwn(v, token),
        )
      ) {
        return 'missing';
      }
      values = values.map((v) => (v as Record<string, unknown>)[token]);
    }
  }
  return 'present';
}

/** Shared check: is the market type one this exchange maps at all */
export function assertMarketTypeSupported(
  catalog: ExchangePublicDataCatalog,
  marketType: MarketType,
): void {
  if (!catalog.marketTypes.includes(marketType)) {
    throw new PublicInstrumentError(
      'unsupported_market_type',
      `${catalog.exchange}: Hoko maps ${catalog.marketTypes.join(' / ')} symbols only, not ${marketType}`,
    );
  }
}
