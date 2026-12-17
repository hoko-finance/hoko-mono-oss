import {
  agentFillsQuery,
  agentFillsResult,
  agentFundingPaymentsQuery,
  agentFundingPaymentsResult,
  agentMeResult,
  agentOptionSettlementsQuery,
  agentOptionSettlementsResult,
  agentOrderHistoryQuery,
  agentOrderHistoryResult,
  agentOrdersQuery,
  agentOrdersResult,
  agentPositionHistoryQuery,
  agentPositionHistoryResult,
  agentPositionsQuery,
  agentPositionsResult,
  agentTradeNotesQuery,
  agentTradeNotesResult,
  agentTradePlaybook,
  apiKeyAuthError,
  apiKeyScopeError,
  tradePlaybookList,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  agentFills,
  agentFundingPayments,
  agentMeForApiKey,
  agentOpenOrders,
  agentOptionSettlements,
  agentOrderHistory,
  agentPositionHistory,
  agentPositions,
  agentTradeNotes,
  agentTradePlaybookById,
  agentTradePlaybooks,
} from '../lib/agent-reads';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import { type ApiKeyEnv, requireApiKey } from '../middleware/api-key';
import { agentIpRateLimit } from '../middleware/rate-limit';

/**
 * The read-only agent API (`/agent/v1`, #2183, Discussion #2180): what AI
 * assistants read with a Hoko API Key (`Authorization: Bearer hk_…`).
 *
 * ## Read-only by construction
 * - **GET only.** tests/agent-api.test.ts scans the mounted route table for
 *   any other method under `/agent/v1`.
 * - The key's context has `userId`, never `privyDid` (middleware/api-key.ts),
 *   so none of the Privy routes — every write among them — can run on it;
 *   and `requireAuth` refuses `hk_` keys outright. Privy tokens are refused
 *   here (they aren't `hk_`-shaped).
 * - Every handler calls the **same** data-layer function as the web's route
 *   for the same data, with the key owner's `userId`. No second query: the
 *   numbers an assistant reports are the numbers the user sees. What's added
 *   on top (`lib/agent-records.ts`) only names the account and the
 *   exchange's own instrument id. The bodies are built in
 *   `lib/agent-reads.ts`, shared with the remote MCP tools (#2200) so both
 *   surfaces return the same JSON.
 *
 * ## Middleware per route, not `use('*')`
 * The public data-source catalog (#2188) is mounted under the same
 * `/agent/v1` prefix without a key. A `use('*')` here would be registered as
 * `/agent/v1/*` on the app and swallow those paths; per-route middleware
 * covers exactly the routes in this file.
 *
 * Order on every route: the per-IP limit first (a well-formed unknown key
 * costs a lookup and has no per-key quota), then `requireApiKey('read')`
 * (60 / min / key), then `read:notes` where the data is the user's own
 * writing — stacked `requireApiKey` authenticates and counts once.
 *
 * Descriptions are in English: they're the contract the hoko-agent-kit
 * client, Skill and MCP tool descriptions quote.
 */

/**
 * 180 / min / IP on every request (agentIpRateLimit says why /mcp counts
 * failed credential checks only instead)
 */
const ipLimit = agentIpRateLimit();
const readKey = requireApiKey('read');
const notesKey = requireApiKey('read:notes');

const security = [{ hokoApiKey: [] }];

const authErrors = {
  400: validationErrorResponse,
  401: {
    description:
      'invalid_api_key (missing / malformed / unknown key, or a Privy token), ' +
      'api_key_expired, api_key_revoked',
    content: { 'application/json': { schema: apiKeyAuthError } },
  },
  429: {
    description:
      'rate_limited: 60 requests / min per key across all /agent/v1 routes ' +
      '(and a per-IP cap); wait `Retry-After` seconds',
    content: {
      'application/json': {
        schema: z.object({ error: z.literal('rate_limited') }),
      },
    },
  },
};
const notesErrors = {
  ...authErrors,
  403: {
    description:
      'insufficient_scope: the key lacks `read:notes` (notes and playbooks ' +
      'are the user’s own writing; granted only when the key is created)',
    content: { 'application/json': { schema: apiKeyScopeError } },
  },
};

const RECORD_FIELDS =
  'Every record carries `exchange`, `marketType`, `symbol` (Hoko unified ' +
  'format, the value `symbol` filters take), `rawSymbol` (the exchange’s own ' +
  'instrument id for its public API; omitted when there is no mapping), ' +
  '`accountId` and `accountName`. ';
const PAGING =
  'Cursor-paginated: pass `nextCursor` back as `cursor`; no `nextCursor` = ' +
  'last page. `limit` default 50, max 200. ';
const SIMULATED =
  '`simulated` is per row (demo-trading accounts); aggregate statistics ' +
  'count live accounts only. ';

const meRoute = createRoute({
  method: 'get',
  path: '/me',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'This key and the bound accounts',
  responses: {
    200: {
      description:
        'The key making the request (name, prefix, scopes, expiry — never ' +
        'the key itself), the deployment (`live` = real trading, `paper` = ' +
        'the paper-trading deployment; keys of one never work on the other), ' +
        'and every bound exchange account with its id and display name. ' +
        '`unbound` accounts still appear in history lists.',
      content: { 'application/json': { schema: agentMeResult } },
    },
    ...authErrors,
  },
});

const positionsRoute = createRoute({
  method: 'get',
  path: '/positions',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'Open positions (perps and options)',
  request: { query: agentPositionsQuery },
  responses: {
    200: {
      description:
        'Open positions across exchanges and market types, with derived ' +
        'risk (notional, margin, effective leverage, distance to ' +
        'liquidation) and portfolio totals. Not paginated. From local ' +
        'snapshots refreshed about every 20s (`syncedAt` per account; ' +
        'omitted = first sync pending). USD fields omitted = cannot be ' +
        'converted, never 0. `error` set (e.g. no_exchange_account) = ' +
        '`positions` empty. With `exchange`, rows and totals cover that ' +
        'exchange only and `equityUsd` / `grossLeverage` are omitted (equity ' +
        `is account-wide). ${SIMULATED}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentPositionsResult } },
    },
    ...authErrors,
  },
});

const historyRoute = createRoute({
  method: 'get',
  path: '/positions/history',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'Closed positions (trade review)',
  request: { query: agentPositionHistoryQuery },
  responses: {
    200: {
      description:
        'One row per fully closed position (perps and options together), ' +
        'last close first, close orders nested in `closes`. `fromTs` / ' +
        '`toTs` filter by last close time (ms, [from, to)). ' +
        '`realizedPnlUsd` = closing PnL + fees + funding. Funding comes from ' +
        'the exchange’s position record, else the funding ledger, else ' +
        'unknown: then `fundingSource=unknown`, `fundingIncluded=false` and ' +
        'the PnL EXCLUDES funding — never treat unknown funding as 0. ' +
        '`pnlBasis=unknown` (an unattributable close) omits the PnL. `stats` ' +
        '(first page only, i.e. no `cursor`) spans the whole filtered range ' +
        'of live positions: win rate / averages use attributable positions ' +
        'only (`attributed`), `unattributed` and `fundingUnknown` count the ' +
        'rest. Coin-margined options also give `realizedPnlCcy` / `pnlCcy` / ' +
        `\`pnlUsdRate\`. ${PAGING}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentPositionHistoryResult } },
    },
    ...authErrors,
  },
});

const ordersRoute = createRoute({
  method: 'get',
  path: '/orders',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'Open orders',
  request: { query: agentOrdersQuery },
  responses: {
    200: {
      description:
        'Resting orders (perps and options) of active accounts, newest ' +
        'first. `orderId` is the exchange’s id (empty with ' +
        '`hasExchangeId=false` before the exchange acknowledged it); ' +
        '`localOrderId` is Hoko’s. Exchange-side plan / trigger orders and ' +
        'Hoko-monitored TP/SL legs are not in this list. `error` set = ' +
        `\`orders\` empty. ${PAGING}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentOrdersResult } },
    },
    ...authErrors,
  },
});

const orderHistoryRoute = createRoute({
  method: 'get',
  path: '/orders/history',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'Order history',
  request: { query: agentOrderHistoryQuery },
  responses: {
    200: {
      description:
        'Terminal orders (filled / canceled / rejected / expired; perps and ' +
        'options), newest first, across all accounts including unbound ones. ' +
        'Hoko keeps them beyond the exchanges’ own 7-day window. `origin`: ' +
        '`user` = placed in Hoko, `engine` = placed by Hoko’s engine (TP/SL, ' +
        'triggers), `exchange` = generated by the exchange (a triggered ' +
        'TP/SL or plan order). `fromTs` / `toTs` filter by creation time. ' +
        '`includeConditionals=true` merges terminated conditional orders ' +
        `into the same page as \`conditionals\`. ${PAGING}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentOrderHistoryResult } },
    },
    ...authErrors,
  },
});

const fillsRoute = createRoute({
  method: 'get',
  path: '/fills',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'Fill history',
  request: { query: agentFillsQuery },
  responses: {
    200: {
      description:
        'Fills (perps and options), newest first. `attribution` decides ' +
        'which fills count and therefore the DENOMINATOR of any statistic ' +
        'built on them: `hoko` (default) = only fills of orders placed ' +
        'through Hoko; `all` = also fills of orders the user placed ' +
        'elsewhere (exchange app / API, `source=external`). Choose it ' +
        'explicitly; the response echoes the one applied. `realizedPnl` is ' +
        'the exchange’s own figure on closing fills (its basis, not Hoko’s ' +
        'review). `fromTs` / `toTs` filter by fill time. ' +
        `${PAGING}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentFillsResult } },
    },
    ...authErrors,
  },
});

const settlementsRoute = createRoute({
  method: 'get',
  path: '/option-settlements',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'Option expiry settlements',
  request: { query: agentOptionSettlementsQuery },
  responses: {
    200: {
      description:
        'Option delivery / exercise records at expiry, as booked by the ' +
        'exchange (`pnl` signed, in `pnlCurrency`; coin-margined options ' +
        'book in the coin), newest first, across all accounts. Positions ' +
        'that expired are also closed in `/positions/history` ' +
        '(`closeKind=settlement`). `fromTs` / `toTs` filter by settlement ' +
        `time. ${PAGING}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentOptionSettlementsResult } },
    },
    ...authErrors,
  },
});

const fundingRoute = createRoute({
  method: 'get',
  path: '/funding-payments',
  middleware: [ipLimit, readKey] as const,
  security,
  summary: 'Perp funding payments',
  request: { query: agentFundingPaymentsQuery },
  responses: {
    200: {
      description:
        'Perp funding settlements as booked by the exchange (`amount` ' +
        'signed: negative = paid, positive = received), newest first, ' +
        'across all accounts. Bills carry no position side. Synced from a ' +
        '7-day exchange window at most hourly: a period with no rows may be ' +
        'a gap in coverage, not zero funding — per-position funding and ' +
        'whether it is known are in `/positions/history`. `currency` empty = ' +
        'the exchange did not say. `fromTs` / `toTs` filter by settlement ' +
        `time. ${PAGING}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentFundingPaymentsResult } },
    },
    ...authErrors,
  },
});

const notesRoute = createRoute({
  method: 'get',
  path: '/trade-notes',
  middleware: [ipLimit, readKey, notesKey] as const,
  security,
  summary: 'Trade notes (needs read:notes)',
  request: { query: agentTradeNotesQuery },
  responses: {
    200: {
      description:
        'The user’s trade-reason notes, newest written first, each with ' +
        'what it is written on: `anchor=order` (`orderId` = an order’s ' +
        '`localOrderId`), `plan` (a perp plan order, `planRequestId`), or ' +
        '`position` (`anchorLotId` = the `id` of the `/positions/history` ' +
        'row). `text` is plain text, `doc` the rich text as written. ' +
        'Filters match the anchor’s instrument; `fromTs` / `toTs` filter by ' +
        `the note’s creation time. ${PAGING}${RECORD_FIELDS}`,
      content: { 'application/json': { schema: agentTradeNotesResult } },
    },
    ...notesErrors,
  },
});

const playbooksRoute = createRoute({
  method: 'get',
  path: '/trade-playbooks',
  middleware: [ipLimit, readKey, notesKey] as const,
  security,
  summary: 'Trade playbooks (needs read:notes)',
  responses: {
    200: {
      description:
        'The user’s trade playbooks (own rules / checklists), newest edit ' +
        'first, without bodies; read one with `/trade-playbooks/{id}`.',
      content: { 'application/json': { schema: tradePlaybookList } },
    },
    ...notesErrors,
  },
});

const playbookRoute = createRoute({
  method: 'get',
  path: '/trade-playbooks/{id}',
  middleware: [ipLimit, readKey, notesKey] as const,
  security,
  summary: 'One trade playbook (needs read:notes)',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description:
        'One playbook: `text` (plain text, tasks prefixed ☑ / ☐) and `body` ' +
        '(rich text as written).',
      content: { 'application/json': { schema: agentTradePlaybook } },
    },
    404: {
      description: 'not_found: no such playbook of this user',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('not_found') }),
        },
      },
    },
    ...notesErrors,
  },
});

export const agentRoutes = new OpenAPIHono<ApiKeyEnv>({
  defaultHook: validationDefaultHook(),
})
  .openapi(meRoute, async (c) => {
    const me = await agentMeForApiKey(c.get('userId'), c.get('apiKeyId'));
    // Authenticated a moment ago; gone only if the user row went with it
    if (!me) return c.json({ error: 'invalid_api_key' as const }, 401);
    return c.json(me, 200);
  })
  .openapi(positionsRoute, async (c) =>
    c.json(await agentPositions(c.get('userId'), c.req.valid('query')), 200),
  )
  .openapi(historyRoute, async (c) =>
    c.json(
      await agentPositionHistory(c.get('userId'), c.req.valid('query')),
      200,
    ),
  )
  .openapi(ordersRoute, async (c) =>
    c.json(await agentOpenOrders(c.get('userId'), c.req.valid('query')), 200),
  )
  .openapi(orderHistoryRoute, async (c) =>
    c.json(await agentOrderHistory(c.get('userId'), c.req.valid('query')), 200),
  )
  .openapi(fillsRoute, async (c) =>
    c.json(await agentFills(c.get('userId'), c.req.valid('query')), 200),
  )
  .openapi(settlementsRoute, async (c) =>
    c.json(
      await agentOptionSettlements(c.get('userId'), c.req.valid('query')),
      200,
    ),
  )
  .openapi(fundingRoute, async (c) =>
    c.json(
      await agentFundingPayments(c.get('userId'), c.req.valid('query')),
      200,
    ),
  )
  .openapi(notesRoute, async (c) =>
    c.json(await agentTradeNotes(c.get('userId'), c.req.valid('query')), 200),
  )
  .openapi(playbooksRoute, async (c) =>
    c.json(await agentTradePlaybooks(c.get('userId')), 200),
  )
  .openapi(playbookRoute, async (c) => {
    const p = await agentTradePlaybookById(
      c.get('userId'),
      c.req.valid('param').id,
    );
    if (!p) return c.json({ error: 'not_found' as const }, 404);
    return c.json(p, 200);
  });

agentRoutes.openAPIRegistry.registerComponent('securitySchemes', 'hokoApiKey', {
  type: 'http',
  scheme: 'bearer',
  description:
    'Hoko API Key (`hk_…`, read-only), created in Hoko settings. Accepted ' +
    'only on /agent/v1; Privy login tokens are not.',
});
