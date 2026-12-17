import {
  exchangePublicDataCatalog,
  publicDataCatalogList,
  resolvedPublicInstrument,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  agentDataSourceCatalog,
  agentDataSourceCatalogs,
  agentResolveInstrument,
} from '../lib/agent-reads';
import { publicRateLimit } from '../middleware/rate-limit';

/**
 * Agent Kit: where to get public market data (#2188, epic #2181).
 *
 * - `GET /data-sources` / `GET /data-sources/{exchange}`: the catalog of each
 *   exchange's public endpoints and symbol rules (data in
 *   `@hoko/exchange-adapters`, shape in `@hoko/schemas`).
 * - `GET /instruments/resolve`: a Hoko symbol → the exchange's own id plus
 *   ready-to-call public URLs, via the adapters' own mapping.
 *
 * A directory, never a proxy: nothing here calls an exchange. The agent
 * fetches the data itself, so its traffic doesn't land on our egress IP —
 * the IP order pricing shares (audit M-2) — and we don't carry exchanges'
 * rate limits for it.
 *
 * Public and account-free (it's public information, and an agent may
 * consult it before any key exists), so rate-limited per IP. Mounted under
 * `/agent/v1` next to the authenticated agent router (#2183): that router
 * must not put an auth middleware on `/agent/v1/*` ahead of this one, or
 * these public routes would start answering 401.
 */

/**
 * 120 / min / IP. The answers are static (catalog) or pure computation
 * (resolve), so the limit only guards against a script hammering the
 * process; an agent needs a handful of calls per analysis
 */
const agentDataRateLimit = publicRateLimit({ windowMs: 60_000, max: 120 });

/**
 * Exchange ids are short words; the cap keeps junk out of the error echo
 * and the rate-limit key space
 */
const exchangeParam = z.string().min(1).max(32);

const errorBody = z.object({
  error: z.enum([
    'unknown_exchange',
    'invalid_symbol',
    'unsupported_market_type',
  ]),
  message: z.string(),
  /** On unknown_exchange: the exchanges that do have a catalog */
  supported: z.array(z.string()).optional(),
});

const listRoute = createRoute({
  method: 'get',
  path: '/data-sources',
  middleware: [agentDataRateLimit] as const,
  responses: {
    200: {
      description:
        '全部已接交易所的公开数据接口目录（端点、参数、关键返回字段、分页、限速）与合约代码换算规则',
      content: { 'application/json': { schema: publicDataCatalogList } },
    },
    429: { description: '按 IP 限速' },
  },
});

const oneRoute = createRoute({
  method: 'get',
  path: '/data-sources/{exchange}',
  middleware: [agentDataRateLimit] as const,
  request: { params: z.object({ exchange: exchangeParam }) },
  responses: {
    200: {
      description: '单个交易所的公开数据接口目录',
      content: { 'application/json': { schema: exchangePublicDataCatalog } },
    },
    404: {
      description: '没有该交易所的目录',
      content: { 'application/json': { schema: errorBody } },
    },
    429: { description: '按 IP 限速' },
  },
});

const resolveRoute = createRoute({
  method: 'get',
  path: '/instruments/resolve',
  middleware: [agentDataRateLimit] as const,
  request: {
    query: z.object({
      exchange: exchangeParam,
      /** Hoko unified symbol: BTC-USDT, BTC-USDT-PERP, BTC-27MAR26-70000-C … */
      symbol: z.string().min(1).max(64),
    }),
  },
  responses: {
    200: {
      description:
        '统一代码 → 交易所原生代码，并给出可直接调用的公开接口 URL（ticker、K 线、资金费率或期权汇总等）；不检查合约是否存在',
      content: { 'application/json': { schema: resolvedPublicInstrument } },
    },
    404: {
      description: '没有该交易所的目录',
      content: { 'application/json': { schema: errorBody } },
    },
    422: {
      description: 'symbol 不是 Hoko 统一代码，或该交易所不换算这种市场类型',
      content: { 'application/json': { schema: errorBody } },
    },
    429: { description: '按 IP 限速' },
  },
});

/** Static data: let agents and any shared cache keep it for a while */
const CATALOG_CACHE = 'public, max-age=300';
/**
 * Deribit's links carry an hour-aligned default window, so a minute of
 * caching never hands out a stale one
 */
const RESOLVE_CACHE = 'public, max-age=60';

export function createAgentDataSourcesRoutes(now: () => number = Date.now) {
  // Bodies built in lib/agent-reads.ts, shared with the remote MCP tools
  // list_data_sources / resolve_instrument (#2200)
  return new OpenAPIHono()
    .openapi(listRoute, (c) => {
      c.header('Cache-Control', CATALOG_CACHE);
      return c.json(agentDataSourceCatalogs(), 200);
    })
    .openapi(oneRoute, (c) => {
      const r = agentDataSourceCatalog(c.req.valid('param').exchange);
      if (!r.ok) return c.json(r.error, 404);
      c.header('Cache-Control', CATALOG_CACHE);
      return c.json(r.catalog, 200);
    })
    .openapi(resolveRoute, (c) => {
      const { exchange, symbol } = c.req.valid('query');
      const r = agentResolveInstrument(exchange, symbol, now());
      if (r.ok) {
        c.header('Cache-Control', RESOLVE_CACHE);
        return c.json(r.resolved, 200);
      }
      return r.status === 404 ? c.json(r.error, 404) : c.json(r.error, 422);
    });
}

export const agentDataSourcesRoutes = createAgentDataSourcesRoutes();
