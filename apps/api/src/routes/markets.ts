import { NormalizedError } from '@hoko/exchange-adapters';
import type { InstrumentRef, OptionUnderlying } from '@hoko/schemas';
import { exchangeId, optionUnderlying, ticker } from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { isFundingTurnedNegative } from '../lib/funding-signal';
import { cached, getPublicClient, optionChainCacheKey } from '../lib/market';
import { runNoviceMatch } from '../lib/option-match';
import { publicRateLimit } from '../middleware/rate-limit';

/**
 * Cross-market-type ticker snapshot (for mixed dashboards like the
 * dashboard's "行情速览" (Market overview)):
 * one request can ask for both spot (BTC-USDT) and perps (QQQ-USDT-PERP),
 * with marketType inferred from the symbol suffix, so the frontend needn't
 * send two requests for one card.
 */

/**
 * Spot BTC-USDT / perp BTC-USDT-PERP; the length cap stops synthetic keys
 * from blowing up the cache (audit M-2)
 */
const tickerSymbol = z
  .string()
  .max(24)
  .regex(/^[A-Z0-9]+-[A-Z0-9]+(-PERP)?$/);

/**
 * Public market-data routes are rate limited per IP (audit M-2); quota on the
 * same basis as the options market-data routes
 */
const marketDataRateLimit = publicRateLimit({ windowMs: 60_000, max: 240 });

function toRef(
  exchange: z.infer<typeof exchangeId>,
  symbol: string,
): InstrumentRef {
  return {
    exchange,
    marketType: symbol.endsWith('-PERP') ? 'perp' : 'spot',
    symbol,
  };
}

const tickersRoute = createRoute({
  method: 'get',
  path: '/tickers',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeId,
      /** Comma-separated, e.g. BTC-USDT,ETH-USDT,QQQ-USDT-PERP */
      symbols: z.string(),
    }),
  },
  responses: {
    200: {
      description:
        '逐 symbol 的 ticker；单个 symbol 上游失败只返回该项的 error，不影响其余（前端该格显示 —）',
      content: {
        'application/json': {
          schema: z.array(
            z.object({
              symbol: z.string(),
              ticker: ticker.optional(),
              error: z.string().optional(),
            }),
          ),
        },
      },
    },
    400: {
      description: 'symbols 为空或格式不合法',
      content: {
        'application/json': { schema: z.object({ error: z.string() }) },
      },
    },
  },
});

/** At most 20 per call, so the endpoint can't be used as a full-market scan */
const MAX_SYMBOLS = 20;

// ---- Today's opportunities (dashboard) ----

/**
 * First rule of the rule engine, "option steady-tier candidate": scan BTC and
 * ETH once each — 24h momentum sets the direction (up → bullish, down →
 * bearish), take the nearest next-day expiry chain and run the simple-mode
 * matching pipeline's steady tier, producing real numbers for "breakeven
 * needs a x% rise/fall, implied expected move y%".
 * The recommendation is a traffic entry point, not trading params: always
 * computed from OKX live public data + the coin-margined chain (demo accounts
 * see the same list too); after clicking into simple mode it re-matches and
 * re-prices against the user's actual account environment.
 */
const optionSteadyItem = z.object({
  kind: z.literal('option_steady'),
  underlying: optionUnderlying,
  direction: z.enum(['up', 'down']),
  /**
   * Days to expiry (0 = expires today), same basis as simple mode's expiry
   * shortcut tiers
   */
  days: z.number(),
  expiryTs: z.number(),
  /** Basis for the direction: OKX perp 24h change % */
  change24hPct: z.number(),
  /** Move needed to break even (signed: negative for bearish) */
  breakevenMovePct: z.number(),
  /**
   * Implied expected move % (ATM straddle approximation), shown against
   * breakevenMovePct
   */
  impliedExpectedMovePct: z.number().optional(),
});

/**
 * Second rule, "funding rate turned negative" (#220): OKX USDT perps for
 * BTC/ETH whose last settled rate ≥ 0 while the next predicted rate < 0
 * (criteria in lib/funding-signal.ts). Shorts start paying longs — the card
 * only states this and the risk, **doesn't pick a direction for the user**,
 * and clicking lands on that contract in the perp page.
 */
const fundingTurnedNegativeItem = z.object({
  kind: z.literal('funding_turned_negative'),
  underlying: optionUnderlying,
  /**
   * Perp contract symbol (unified format, e.g. BTC-USDT-PERP), carried to the
   * perp page on click
   */
  symbol: z.string(),
  /** Predicted rate for the next settlement (decimal, -0.0001 = -0.01%) */
  rate: z.string(),
  /** Last settled rate (decimal) */
  lastSettledRate: z.string(),
  nextFundingTs: z.number(),
  intervalHours: z.number(),
});

const opportunityItem = z.discriminatedUnion('kind', [
  optionSteadyItem,
  fundingTurnedNegativeItem,
]);
export type OpportunityItem = z.infer<typeof opportunityItem>;
type OpportunityKind = OpportunityItem['kind'];

/**
 * Callers without `kinds` only get these kinds.
 *
 * Why filter by caller declaration: frontends older than #220 (old bundles
 * cached by the PWA can live in production a long time, beyond what deploy
 * order controls) ignore kind and draw every item as option_steady — a
 * funding rate card on an old bundle would render as "BTC 看跌 · 稳健档 /
 * undefinedD 期权 … -NaN%" and link to /options.
 * So new kinds are always **explicit opt-in**: the frontend lists in `kinds`
 * the ones it knows; future rules follow the same practice — don't stuff
 * them into this default set.
 */
const LEGACY_OPPORTUNITY_KINDS: ReadonlySet<OpportunityKind> = new Set([
  'option_steady',
]);

const opportunitiesRoute = createRoute({
  method: 'get',
  path: '/opportunities',
  middleware: [marketDataRateLimit] as const,
  request: {
    query: z.object({
      /**
       * Comma-separated kinds the caller can render (e.g.
       * `option_steady,funding_turned_negative`); default = only
       * option_steady (compat with old frontends, see
       * LEGACY_OPPORTUNITY_KINDS).
       * Unknown kinds are ignored.
       */
      kinds: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description:
        '今日机会列表；逐标的容错，单个标的扫描失败（上游不可用/无合格候选）只是不出现在列表里，空数组 = 今日无机会',
      content: {
        'application/json': { schema: z.array(opportunityItem) },
      },
    },
  },
});

const OPP_UNDERLYINGS: OptionUnderlying[] = ['BTC', 'ETH'];
/**
 * Same basis as simple mode's expiry shortcut tiers: don't recommend "today"
 * with under 4 hours to expiry
 */
const TODAY_MIN_LEAD_MS = 4 * 3_600_000;
const DAY_MS = 86_400_000;
/**
 * Nominal budget for running the pipeline: the card only shows breakeven
 * move and implied volatility (neither depends on budget); a generous budget
 * just keeps the "budget feasibility" stage from wrongly eliminating
 * candidates
 */
const NOMINAL_BUDGET_USD = '10000';

async function scanOptionSteady(
  underlying: OptionUnderlying,
): Promise<z.infer<typeof optionSteadyItem> | null> {
  const client = getPublicClient('okx');
  // 24h change comes from the perp (same basis as simple mode's underlying
  // dropdown); the cache key is shared with /tickers
  const perpSymbol = `${underlying}-USDT-PERP`;
  const t = await cached(`ticker:okx:${perpSymbol}`, 3_000, () =>
    client.getTicker(toRef('okx', perpSymbol)),
  );
  const change24hPct = Number(t.change24hPct);
  if (!Number.isFinite(change24hPct)) return null;
  // Audit L-19: 0% may be a genuinely flat market or upstream missing the
  // field and filling 0; neither is enough to judge direction, yet the old
  // `>= 0` produced a bullish card from it. No directional basis, no card —
  // consistent with this file's per-underlying fault tolerance of "no
  // qualifying candidate, not in the list"
  if (change24hPct === 0) return null;
  const direction = change24hPct > 0 ? 'up' : 'down';

  // Expiry: prefer the nearest "next day or later" (the steady tier's
  // default covers today/1d; the next-day tier isn't subject to the 4-hour
  // threshold, so it can always be recommended at any time), falling back to
  // today if there's none
  const expiries = await cached(
    `opt:expiries:okx:${underlying}:coin`,
    60_000,
    () => client.getOptionExpiries(underlying, 'coin'),
  );
  const now = Date.now();
  // Audit L-19: exchange expiries are fixed at UTC 08:00, so day boundaries
  // must truncate at UTC midnight. The old `d.setHours(0,0,0,0)` used the
  // server process's local timezone, so instances in different TZs would put
  // the same chain into different "days", directly affecting which expiry is
  // chosen and the days returned to the frontend (0 = expires today);
  // integer division by DAY_MS is equivalent to UTC truncation and immune
  // to DST
  const startOfDay = (ts: number) => Math.floor(ts / DAY_MS) * DAY_MS;
  const today0 = startOfDay(now);
  const days = (ts: number) => Math.round((startOfDay(ts) - today0) / DAY_MS);
  const expiryTs =
    expiries.find((ts) => days(ts) >= 1) ??
    expiries.find((ts) => days(ts) === 0 && ts - now >= TODAY_MIN_LEAD_MS);
  if (expiryTs === undefined) return null;

  const chain = await cached(
    optionChainCacheKey('okx', false, underlying, 'coin', expiryTs),
    3_000,
    () => client.getOptionChain(underlying, expiryTs, 'coin'),
  );
  // Pure computation reused without audit persistence — the audit records
  // users' match requests; system scans don't count
  const comp = runNoviceMatch(chain, {
    exchange: 'okx',
    underlying,
    settle: 'coin',
    direction,
    expiryTs,
    tier: 'steady',
    budget: NOMINAL_BUDGET_USD,
    budgetCcy: 'usd',
  });
  const card = comp.cards[0];
  if (!card) return null;
  return {
    kind: 'option_steady',
    underlying,
    direction,
    days: days(expiryTs),
    expiryTs,
    change24hPct,
    breakevenMovePct: Number(card.breakevenMovePct),
    impliedExpectedMovePct:
      comp.impliedExpectedMovePct !== undefined
        ? Number(comp.impliedExpectedMovePct.toFixed(4))
        : undefined,
  };
}

async function scanFundingTurnedNegative(
  underlying: OptionUnderlying,
): Promise<z.infer<typeof fundingTurnedNegativeItem> | null> {
  const symbol = `${underlying}-USDT-PERP`;
  // The whole opportunity table already has a 30s cache; no separate cache
  // here
  const f = await getPublicClient('okx').getFundingRate(toRef('okx', symbol));
  if (!isFundingTurnedNegative(f) || f.lastSettledRate === undefined) {
    return null;
  }
  return {
    kind: 'funding_turned_negative',
    underlying,
    symbol,
    rate: f.rate,
    lastSettledRate: f.lastSettledRate,
    nextFundingTs: f.nextFundingTs,
    intervalHours: f.intervalHours,
  };
}

/** Market data is public, unauthenticated */
const router = new OpenAPIHono();

export const marketsRoutes = router
  .openapi(tickersRoute, async (c) => {
    const { exchange, symbols } = c.req.valid('query');
    const wanted = [
      ...new Set(
        symbols
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (wanted.length === 0 || wanted.length > MAX_SYMBOLS) {
      return c.json(
        { error: `symbols must contain 1..${MAX_SYMBOLS} entries` },
        400,
      );
    }
    const invalid = wanted.filter((s) => !tickerSymbol.safeParse(s).success);
    if (invalid.length > 0) {
      return c.json({ error: `invalid symbols: ${invalid.join(',')}` }, 400);
    }

    const items = await Promise.all(
      wanted.map(async (symbol) => {
        try {
          // Per-symbol cache: different dashboards want different symbol
          // combinations, so caching per combination hits poorly
          const t = await cached(`ticker:${exchange}:${symbol}`, 3_000, () =>
            getPublicClient(exchange).getTicker(toRef(exchange, symbol)),
          );
          return { symbol, ticker: t };
        } catch (e) {
          return {
            symbol,
            error:
              e instanceof NormalizedError
                ? e.message
                : 'exchange upstream error',
          };
        }
      }),
    );
    return c.json(items, 200);
  })
  .openapi(opportunitiesRoute, async (c) => {
    // Whole-table 30s cache: converges every user's dashboard polling into
    // a low-frequency exchange scan; per-underlying fault tolerance, so one
    // underlying failing doesn't sink the whole card (it just doesn't appear
    // today)
    const items = await cached('opportunities:okx:coin', 30_000, async () => {
      // For one underlying, the option card comes first, the funding rate
      // card after; each rule tolerates its own failures
      const scanned = await Promise.all(
        OPP_UNDERLYINGS.flatMap((u) => [
          scanOptionSteady(u).catch(() => null),
          scanFundingTurnedNegative(u).catch(() => null),
        ]),
      );
      return scanned.filter((x): x is OpportunityItem => x !== null);
    });
    const { kinds } = c.req.valid('query');
    const accepted: ReadonlySet<string> =
      kinds === undefined
        ? LEGACY_OPPORTUNITY_KINDS
        : new Set(kinds.split(',').map((k) => k.trim()));
    return c.json(
      items.filter((o) => accepted.has(o.kind)),
      200,
    );
  });
