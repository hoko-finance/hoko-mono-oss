import {
  candle,
  candleInterval,
  marketDataAssetClass,
  marketDataFailure,
  marketDataProvider,
  marketDataQuote,
  marketDataRouting,
  marketDataSettings,
  marketDataSymbols,
  putMarketDataCredentials,
  putMarketDataYahoo,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { forgetUser } from '../lib/market-data/cache';
import {
  deleteMarketDataCredentials,
  readMarketDataSettings,
  saveMarketDataCredentials,
  saveMarketDataRouting,
  saveMarketDataYahoo,
} from '../lib/market-data/credentials';
import { probeEntitlements } from '../lib/market-data/entitlements';
import { spendMassiveCall } from '../lib/market-data/quota';
import { bars, quote, searchSymbols } from '../lib/market-data/service';
import { MarketDataError } from '../lib/market-data/types';
import { verifyMarketDataCredentials } from '../lib/market-data/verify';
import { ensureUser } from '../lib/users';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import { canUseMarketData } from '../market-data-access';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

/**
 * The user's own market-data source keys and per-class source choice
 * (`/market-data`, #2282, epic #2287). The free tiers of Alpaca and Massive
 * license personal use only, so each user brings their own key and the
 * 「行情」 page shows them data fetched with it, to them alone.
 *
 * Keys go in once and never come back out: reads return the provider's
 * state and the key's last 4 characters. Privy login only.
 */

/**
 * 10 saves / min / user: each save calls the vendor once (Massive's free
 * tier allows 5 / min per key), and a person pastes a key now and then
 */
const saveRateLimit = rateLimit({
  windowMs: 60_000,
  max: 10,
  methods: ['PUT'],
});
const deleteRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  methods: ['DELETE'],
});

/**
 * Data reads: a page of windows polls bars once a minute each, the search
 * box asks per keystroke (debounced). The vendor quotas sit behind this
 * (Massive's 5 / min is enforced in lib/market-data/quota.ts)
 */
const readRateLimit = rateLimit({
  windowMs: 60_000,
  max: 240,
  methods: ['GET'],
});

/** Two short keys or five enum values; 16KB is generous */
const smallBody = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => c.json({ error: 'payload_too_large' as const }, 413),
});

/**
 * Answers only those the 「行情」 page opens to (the edition seam
 * market-data-access.ts: the hosted live terminal's allowlist, everyone on
 * the paper deployment and in the public edition). Runs right after `requireAuth` on every route: without
 * it the allowlist only hid the page and the settings card, while the
 * endpoints answered any logged-in user. 403 with a JSON error like the
 * other refusals here, so the web's error paths read it as they read those
 * (not retried: a 4xx)
 */
export function marketDataAccessGate(
  canUse: (privyDid: string) => Promise<boolean>,
): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    if (!(await canUse(c.get('privyDid')))) {
      return c.json({ error: 'markets_not_allowed' as const }, 403);
    }
    await next();
  };
}
export const marketDataAccess = marketDataAccessGate(canUseMarketData);

const notAllowedResponse = {
  description:
    'markets_not_allowed：部署方只对部分账号开放「行情」页（托管实盘的白名单），本账号不在内',
  content: {
    'application/json': {
      schema: z.object({ error: z.literal('markets_not_allowed') }),
    },
  },
};

const settingsResponse = {
  description:
    '每个数据源是否已配置、Key 末 4 位、上次验证时间，以及按类别的数据源选择；不含任何 Key',
  content: { 'application/json': { schema: marketDataSettings } },
};

const getSettingsRoute = createRoute({
  method: 'get',
  path: '/settings',
  middleware: [requireAuth, marketDataAccess] as const,
  responses: { 200: settingsResponse, 403: notAllowedResponse },
});

const putCredentialsRoute = createRoute({
  method: 'put',
  path: '/credentials',
  middleware: [
    requireAuth,
    marketDataAccess,
    saveRateLimit,
    smallBody,
  ] as const,
  request: {
    body: {
      content: { 'application/json': { schema: putMarketDataCredentials } },
    },
  },
  responses: {
    200: settingsResponse,
    400: validationErrorResponse,
    403: notAllowedResponse,
    422: {
      description:
        'credentials_invalid：数据源拒绝了这把 Key（401 / 403），未保存',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('credentials_invalid') }),
        },
      },
    },
    502: {
      description:
        'vendor_unreachable：数据源超时 / 5xx / 限速，未保存，可重试',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('vendor_unreachable') }),
        },
      },
    },
    413: {
      description: '请求体超过 16KB',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('payload_too_large') }),
        },
      },
    },
  },
});

const deleteCredentialsRoute = createRoute({
  method: 'delete',
  path: '/credentials/{provider}',
  middleware: [requireAuth, marketDataAccess, deleteRateLimit] as const,
  request: { params: z.object({ provider: marketDataProvider }) },
  responses: {
    200: settingsResponse,
    400: validationErrorResponse,
    403: notAllowedResponse,
  },
});

const putRoutingRoute = createRoute({
  method: 'put',
  path: '/routing',
  middleware: [
    requireAuth,
    marketDataAccess,
    saveRateLimit,
    smallBody,
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: marketDataRouting } } },
  },
  responses: {
    200: settingsResponse,
    400: validationErrorResponse,
    403: notAllowedResponse,
    413: {
      description: '请求体超过 16KB',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('payload_too_large') }),
        },
      },
    },
  },
});

/**
 * Yahoo Finance as a source, on or off (#2318). No key and no vendor call:
 * the switch only says the user accepts what the settings card describes
 * (unofficial endpoints, personal use under Yahoo's terms, may lag or stop)
 */
const putYahooRoute = createRoute({
  method: 'put',
  path: '/yahoo',
  middleware: [
    requireAuth,
    marketDataAccess,
    saveRateLimit,
    smallBody,
  ] as const,
  request: {
    body: { content: { 'application/json': { schema: putMarketDataYahoo } } },
  },
  responses: {
    200: settingsResponse,
    400: validationErrorResponse,
    403: notAllowedResponse,
    413: {
      description: '请求体超过 16KB',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('payload_too_large') }),
        },
      },
    },
  },
});

const failureResponse = (description: string) => ({
  description,
  content: {
    'application/json': { schema: z.object({ error: marketDataFailure }) },
  },
});
const dataFailures = {
  404: failureResponse('not_found：数据源没有这个标的'),
  409: failureResponse(
    'no_source：用户没有覆盖这个类别的 Key，也没开 Yahoo（去设置填或开）',
  ),
  422: failureResponse(
    'credentials_invalid：数据源拒绝了已存的 Key；plan_not_entitled：这把 Key 的套餐不含这类数据（Massive 免费档无指数）；interval_not_served：比该数据源最细的周期还细',
  ),
  429: failureResponse(
    'rate_limited：数据源的每分钟额度（Massive 免费档 5 次），见 Retry-After',
  ),
  502: failureResponse('vendor_unreachable：数据源超时 / 5xx'),
};

/**
 * A ticker's shape: letters, digits and . - ! (BRK.B, ES1!). It starts with
 * a letter or digit and a dot only ever sits before one: the ticker is a
 * path segment of the vendor URL (Alpaca `/v2/stocks/{ticker}/bars`, Massive
 * `/v2/aggs/ticker/{ticker}/…`), `encodeURIComponent` leaves dots alone, and
 * URL parsing collapses a `.` / `..` segment — `..` turned
 * `/v2/stocks/../bars` into `/v2/bars`, another endpoint called with the
 * user's key (PR #2301 review)
 */
export const tickerParam = z
  .string()
  .min(1)
  .max(16)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9!-]|\.(?=[A-Za-z0-9]))*$/);

const symbolsRoute = createRoute({
  method: 'get',
  path: '/symbols',
  middleware: [requireAuth, marketDataAccess, readRateLimit] as const,
  request: {
    query: z.object({
      class: marketDataAssetClass,
      /** Ticker or name; empty = the class's leaders */
      q: z.string().max(40).optional(),
    }),
  },
  responses: {
    200: {
      description:
        '该类别的标的（最多 50 行：空查询时热门在前；有查询时代码完全匹配 > 前缀 > 包含 > 名称），以及实际用的数据源',
      content: { 'application/json': { schema: marketDataSymbols } },
    },
    400: validationErrorResponse,
    403: notAllowedResponse,
    ...dataFailures,
  },
});

const barsRoute = createRoute({
  method: 'get',
  path: '/bars',
  middleware: [requireAuth, marketDataAccess, readRateLimit] as const,
  request: {
    query: z.object({
      class: marketDataAssetClass,
      ticker: tickerParam,
      interval: candleInterval,
      limit: z.coerce.number().int().min(1).max(1000).optional(),
      /** Only bars opening strictly earlier (ms), as /perps/candles */
      before: z.coerce.number().int().positive().optional(),
    }),
  },
  responses: {
    200: {
      description:
        'K 线（升序，与 /perps/candles 同形状）。Alpaca 最新一页截到约 15 分钟前；Massive 免费档外汇 / 期货只到前一日收盘；Yahoo 的分钟线只回溯约 30 天。空数组 = 到头',
      content: { 'application/json': { schema: z.array(candle) } },
    },
    400: validationErrorResponse,
    403: notAllowedResponse,
    ...dataFailures,
  },
});

const quoteRoute = createRoute({
  method: 'get',
  path: '/quote',
  middleware: [requireAuth, marketDataAccess, readRateLimit] as const,
  request: {
    query: z.object({ class: marketDataAssetClass, ticker: tickerParam }),
  },
  responses: {
    200: {
      description: '最新价与前收（null = 数据源没有）',
      content: {
        'application/json': {
          schema: z.object({ quote: marketDataQuote.nullable() }),
        },
      },
    },
    400: validationErrorResponse,
    403: notAllowedResponse,
    ...dataFailures,
  },
});

const STATUS_OF = {
  no_source: 409,
  interval_not_served: 422,
  credentials_invalid: 422,
  plan_not_entitled: 422,
  rate_limited: 429,
  not_found: 404,
  vendor_unreachable: 502,
} as const;

/**
 * A vendor failure as its response; anything else rethrows (a 500 through
 * app.onError, reported). Rate limits carry a Retry-After of a minute: the
 * vendor gives none, and its window is a minute
 */
function failure(c: Context, err: unknown) {
  if (!(err instanceof MarketDataError)) throw err;
  if (err.failure === 'rate_limited') c.header('Retry-After', '60');
  return c.json({ error: err.failure }, STATUS_OF[err.failure]);
}

export const marketDataRoutes = new OpenAPIHono<AuthEnv>({
  defaultHook: validationDefaultHook(),
})
  .openapi(getSettingsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    c.header('Cache-Control', 'no-store');
    return c.json(await readMarketDataSettings(user.id), 200);
  })
  .openapi(putCredentialsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const input = c.req.valid('json');
    // The key check is one of the key's calls too (Massive counts every
    // request): spent ahead so the plan probes below stop in time. Spent
    // out already is no reason to refuse the save — the check still runs
    if (input.provider === 'massive') {
      await spendMassiveCall(user.id).catch(() => {});
    }
    const checked = await verifyMarketDataCredentials(input);
    if (!checked.ok) {
      return checked.error === 'credentials_invalid'
        ? c.json({ error: 'credentials_invalid' as const }, 422)
        : c.json({ error: 'vendor_unreachable' as const }, 502);
    }
    // What the plan includes (#2311): a few calls of the key's own quota;
    // whatever can't be told stays unknown and is learnt from real requests
    const entitlements = {
      ...checked.observed,
      ...(await probeEntitlements(input, {
        spend: () => spendMassiveCall(user.id),
      })),
    };
    await saveMarketDataCredentials(user.id, input, new Date(), entitlements);
    forgetUser(user.id);
    c.header('Cache-Control', 'no-store');
    return c.json(await readMarketDataSettings(user.id), 200);
  })
  .openapi(deleteCredentialsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    await deleteMarketDataCredentials(user.id, c.req.valid('param').provider);
    forgetUser(user.id);
    c.header('Cache-Control', 'no-store');
    return c.json(await readMarketDataSettings(user.id), 200);
  })
  .openapi(putRoutingRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    await saveMarketDataRouting(user.id, c.req.valid('json'));
    forgetUser(user.id);
    c.header('Cache-Control', 'no-store');
    return c.json(await readMarketDataSettings(user.id), 200);
  })
  .openapi(putYahooRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    await saveMarketDataYahoo(user.id, c.req.valid('json').enabled);
    // A class may now read from another source: what was cached from the
    // old one must not be served on
    forgetUser(user.id);
    c.header('Cache-Control', 'no-store');
    return c.json(await readMarketDataSettings(user.id), 200);
  })
  .openapi(symbolsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { class: cls, q } = c.req.valid('query');
    try {
      return c.json(await searchSymbols(user.id, cls, q ?? ''), 200);
    } catch (err) {
      return failure(c, err);
    }
  })
  .openapi(barsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const {
      class: cls,
      ticker,
      interval,
      limit,
      before,
    } = c.req.valid('query');
    try {
      const rows = await bars(user.id, cls, {
        ticker: ticker.toUpperCase(),
        interval,
        limit: limit ?? 300,
        ...(before === undefined ? {} : { before }),
      });
      return c.json(rows, 200);
    } catch (err) {
      return failure(c, err);
    }
  })
  .openapi(quoteRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { class: cls, ticker } = c.req.valid('query');
    try {
      return c.json(
        { quote: await quote(user.id, cls, ticker.toUpperCase()) },
        200,
      );
    } catch (err) {
      return failure(c, err);
    }
  });
