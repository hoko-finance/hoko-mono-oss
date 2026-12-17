import {
  type ApiKeyScope,
  agentFillsQuery,
  agentFundingPaymentsQuery,
  agentOptionSettlementsQuery,
  agentOrderHistoryQuery,
  agentOrdersQuery,
  agentPositionHistoryQuery,
  agentPositionsQuery,
  agentTradeNotesQuery,
} from '@hoko/schemas';
import { captureError } from '@hoko/telemetry';
import {
  type AuthInfo,
  type CallToolResult,
  McpServer,
  type ScopeChallengeHandler,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  agentAccountList,
  agentDataSourceCatalog,
  agentDataSourceCatalogs,
  agentDeployment,
  agentFills,
  agentFundingPayments,
  agentMeForApiKey,
  agentOpenOrders,
  agentOptionSettlements,
  agentOrderHistory,
  agentPositionHistory,
  agentPositions,
  agentResolveInstrument,
  agentTradeNotes,
  agentTradePlaybookById,
  agentTradePlaybooks,
} from './agent-reads';
import type { AgentPrincipal } from './agent-token';
import { getGrantView } from './oauth/tokens';
import { mcpResourceUrl, protectedResourceMetadataUrl } from './public-urls';

/**
 * The tools of the remote MCP endpoint `/mcp` (#2200, #2187): the same 13
 * tools, names and arguments as hoko-agent-kit's stdio server
 * (`src/mcp/server.ts` there), so a model that learned one sees the other
 * unchanged — only the transport and the credential differ.
 *
 * Where the stdio server calls `/agent/v1` over HTTP, these call the
 * functions that build `/agent/v1`'s bodies (`agent-reads.ts`) in process:
 * a tool result is the JSON the matching REST endpoint returns for the same
 * user, not a second query that could drift from it.
 *
 * Rules shared with the stdio server, so a model sees one behaviour:
 * - one call = one page; `nextCursor` is passed through, never followed;
 * - strict argument schemas — each tool takes exactly its endpoint's
 *   filters, and after mapping they go through that endpoint's own query
 *   schema (an argument REST would 400 on is an `invalid_argument` here);
 * - failures are tool results (`isError: true`, `{"error": {code, message,
 *   hint?}}`), so the model can relay what to do instead of a bare failure.
 *
 * All tools are `readOnlyHint: true`: ChatGPT treats a tool without it as a
 * write and asks for confirmation on every call, and it's true — nothing
 * reachable from here writes (the reads take a platform user id; no Privy
 * route can run on an agent credential, see middleware/api-key.ts).
 */

const SERVER_INSTRUCTIONS = [
  "Read-only access to the user's Hoko trading records (crypto perpetuals",
  'and options across OKX, Bitget, Deribit, …) through a read-only Hoko',
  'connection. Start with get_me (live vs paper deployment, permissions,',
  "bound accounts). Lists are paged: pass a response's nextCursor back as",
  '"cursor" to continue; no nextCursor means last page. Narrow by',
  'from/to/symbol instead of paging through everything. Unknown funding is',
  'not zero; fill statistics must state their attribution; trade notes and',
  'playbooks are private — read them only when the user asks. Amounts are',
  'decimal strings, timestamps epoch ms (UTC). Every record carries',
  'exchange, marketType, symbol (Hoko unified), rawSymbol (exchange-native,',
  'for its public API) and accountId / accountName.',
].join(' ');

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  // The public-data tools point at exchanges' APIs, and every record is
  // about external venues: the same value as the stdio server
  openWorldHint: true,
} as const;

const PAGED =
  ' Paged: pass nextCursor back as cursor; no nextCursor = last page.';

const SETTINGS_PATH = 'Hoko → 设置 (Settings) → Hoko API Key';

// —— Principal ↔ AuthInfo ——

/** Where the verified principal rides on the SDK's AuthInfo */
const PRINCIPAL_KEY = 'hokoPrincipal';

/**
 * The SDK's AuthInfo for a verified principal. The SDK's handler only
 * passes it through (to the server factory and the scope-challenge check);
 * it never verifies anything itself.
 *
 * `token` is left empty: nothing downstream needs the credential, and a
 * plaintext key on an object the SDK may log or serialize on an error path
 * is one more place it could leak from (#2182: keys never reach logs).
 */
export function authInfoFor(principal: AgentPrincipal): AuthInfo {
  return {
    token: '',
    clientId: principal.apiKeyId ?? principal.grantId ?? principal.kind,
    scopes: [...principal.scopes],
    // AuthInfo counts seconds; the principal epoch ms
    ...(principal.expiresAt !== undefined
      ? { expiresAt: Math.floor(principal.expiresAt / 1000) }
      : {}),
    resource: new URL(mcpResourceUrl()),
    // Scope challenges advertise the same document as the 401
    resourceMetadataUrl: protectedResourceMetadataUrl(),
    extra: { [PRINCIPAL_KEY]: principal },
  };
}

export function principalOf(
  authInfo: AuthInfo | undefined,
): AgentPrincipal | undefined {
  const p = authInfo?.extra?.[PRINCIPAL_KEY];
  return p && typeof p === 'object' ? (p as AgentPrincipal) : undefined;
}

// —— Scope ——

/** `read:notes` implies `read` (normalizeApiKeyScopes); list both anyway */
const NOTES_SCOPES = ['read', 'read:notes'] as const;

function hasScope(p: AgentPrincipal, scope: ApiKeyScope): boolean {
  return p.scopes.includes(scope);
}

/**
 * The notes tools' scope check at the HTTP layer: 403 `insufficient_scope`
 * with `scope="read read:notes"` (all the scopes the call needs, at once)
 * and the PRM URL — the MCP step-up challenge, on which an OAuth client
 * re-authorizes asking for the extra scope.
 *
 * **OAuth connections only.** An `hk_` key's scopes are fixed when it is
 * created; no client can step one up. A 403 there would surface as an opaque
 * transport error (Claude Code with a static header doesn't fall back to
 * OAuth at all), whereas the tool's own `insufficient_scope` result reaches
 * the model with a hint the user can act on — so keys get that instead.
 */
const notesScopeChallenge: ScopeChallengeHandler = ({ authInfo }) => {
  const p = principalOf(authInfo);
  if (p?.kind !== 'oauth' || hasScope(p, 'read:notes')) return undefined;
  return {
    scopes: NOTES_SCOPES,
    errorDescription: 'Trade notes and playbooks need the read:notes scope',
  };
};

// —— Arguments ——

const exchange = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, 'lowercase exchange id, e.g. okx')
  .describe(
    'Exchange id: okx, bitget, deribit, binance, bybit, hyperliquid ' +
      '(omit = all exchanges)',
  );

const page = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Rows per page (server default 50, max 200)'),
  cursor: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Opaque cursor: a previous response's nextCursor, as is"),
  exchange: exchange.optional(),
};

const marketType = z
  .enum(['perp', 'option', 'spot'])
  .optional()
  .describe('Only one market type (omit = perps and options)');

const symbol = z
  .string()
  .min(1)
  .max(64)
  .optional()
  .describe(
    'Only one instrument, as a Hoko unified symbol: BTC-USDT-PERP ' +
      '(perpetual), BTC-27MAR26-70000-C (option)',
  );

const TIME_HELP =
  'Relative (30d, 12h, 2w = that long ago), ISO date / date-time ' +
  '(2026-11-01 = UTC midnight, 2026-11-01T08:00:00+08:00) or epoch ms.';

// A number is accepted too: models often send epoch ms unquoted
const time = z.union([z.string().min(1).max(40), z.number().int().min(0)]);

const range = (what: string) => ({
  from: time.optional().describe(`${what} from, inclusive. ${TIME_HELP}`),
  to: time.optional().describe(`${what} to, exclusive. ${TIME_HELP}`),
});

type ListArgs = {
  limit?: number | undefined;
  cursor?: string | undefined;
  exchange?: string | undefined;
  marketType?: 'perp' | 'option' | 'spot' | undefined;
  symbol?: string | undefined;
};
type RangeArgs = {
  from?: string | number | undefined;
  to?: string | number | undefined;
};

/** A tool argument the schema can't reject on its own (time, from ≥ to) */
class ArgumentError extends Error {}

const TIME_UNIT_MS: Record<string, number> = {
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * `from` / `to` → epoch ms. The same spellings as hoko-agent-kit's
 * `parseTime` (`src/client/time.ts`): a model moving between the stdio and
 * the remote server must not find `30d` accepted by one and refused by the
 * other.
 */
export function parseAgentTime(value: string, nowMs: number): number {
  const v = value.trim();
  const rel = /^(\d+)([hdw])$/.exec(v);
  if (rel) {
    const [, n, unit] = rel;
    return nowMs - Number(n) * (TIME_UNIT_MS[unit as string] as number);
  }
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    // Seconds until the year 5138; anything longer is milliseconds
    return v.length <= 11 ? n * 1000 : n;
  }
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) {
    throw new ArgumentError(
      `Cannot parse time ${JSON.stringify(value)}; use e.g. 30d, 2026-11-01, ` +
        '2026-11-01T08:00:00+08:00 or epoch milliseconds',
    );
  }
  return ms;
}

function toRange(
  args: RangeArgs,
  now: number,
): { fromTs?: number; toTs?: number } {
  const q: { fromTs?: number; toTs?: number } = {};
  if (args.from !== undefined)
    q.fromTs = parseAgentTime(String(args.from), now);
  if (args.to !== undefined) q.toTs = parseAgentTime(String(args.to), now);
  if (q.fromTs !== undefined && q.toTs !== undefined && q.fromTs >= q.toTs) {
    throw new ArgumentError('"from" must be earlier than "to"');
  }
  return q;
}

/** Only the keys that were given: absent ≠ empty for the API */
function list(args: ListArgs): Record<string, unknown> {
  const q: Record<string, unknown> = {};
  if (args.limit !== undefined) q.limit = args.limit;
  if (args.cursor !== undefined) q.cursor = args.cursor;
  if (args.exchange !== undefined) q.exchange = args.exchange;
  if (args.marketType !== undefined) q.marketType = args.marketType;
  if (args.symbol !== undefined) q.symbol = args.symbol;
  return q;
}

/**
 * Validate the mapped query with the REST endpoint's own schema: the two
 * surfaces accept exactly the same values (an exchange id the adapters
 * don't know, `spot` on a list that has none …)
 */
function query<T>(schema: z.ZodType<T>, raw: Record<string, unknown>): T {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  throw new ArgumentError(
    r.error.issues
      .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
      .join('; '),
  );
}

// —— Results ——

type ToolErrorBody = { code: string; message: string; hint?: string };

class ToolError extends Error {
  constructor(readonly body: ToolErrorBody) {
    super(body.message);
  }
}

function ok(body: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(body) }] };
}

function fail(body: ToolErrorBody): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: body }) }],
  };
}

/** Runs one read and shapes its result / expected failure for the model */
async function respond(
  tool: string,
  read: () => unknown,
): Promise<CallToolResult> {
  try {
    return ok(await read());
  } catch (err) {
    if (err instanceof ToolError) return fail(err.body);
    if (err instanceof ArgumentError) {
      return fail({ code: 'invalid_argument', message: err.message });
    }
    // Anything else is a bug or an outage on our side. Rethrown, the SDK
    // would put the error's own message into the tool result — a database
    // error's text in front of a third-party model. Reported here (the
    // equivalent of app.onError's 5xx), generic outward
    captureError(err, { source: 'mcp', path: '/mcp', tool });
    console.error(
      `[mcp] tool ${tool} failed:`,
      err instanceof Error ? err.stack : err,
    );
    return fail({
      code: 'internal_error',
      message: 'Hoko could not complete this request.',
      hint: 'Try again in a moment.',
    });
  }
}

function requireNotes(p: AgentPrincipal): void {
  if (hasScope(p, 'read:notes')) return;
  throw new ToolError({
    code: 'insufficient_scope',
    message: 'This Hoko connection does not have permission for this data.',
    hint:
      p.kind === 'api_key'
        ? 'Trade notes and trade playbooks need the notes permission ' +
          '(read:notes), which is off by default and can only be chosen ' +
          `when a key is created. Create a new key in ${SETTINGS_PATH} ` +
          'with the trade notes permission ticked, then use it in this ' +
          'connection.'
        : 'Trade notes and trade playbooks need the notes permission ' +
          '(read:notes). Reconnect Hoko and allow reading trade notes.',
  });
}

// —— Server ——

export function createHokoMcpServer(
  principal: AgentPrincipal,
  options: { now?: () => number } = {},
): McpServer {
  const now = options.now ?? Date.now;
  const { userId } = principal;

  const server = new McpServer(
    { name: 'hoko', version: '1.0.0' },
    { instructions: SERVER_INSTRUCTIONS },
  );

  // —— Account ——

  server.registerTool(
    'get_me',
    {
      title: 'This connection, deployment and bound accounts',
      description:
        'The credential making the request — a Hoko API Key (name, prefix, ' +
        'scopes — read, read:notes — and expiry; never the key itself) or ' +
        'an OAuth connection (`grant`: scopes and expiry) — the deployment ' +
        '("live" = real trading, "paper" = the paper-trading deployment; ' +
        'credentials of one never work on the other), and every bound ' +
        'exchange account (accountId, accountName, exchange, simulated, ' +
        'status). "unbound" accounts still appear in history lists. Call ' +
        'first.',
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
    },
    () =>
      respond('get_me', async () => {
        if (principal.kind === 'api_key' && principal.apiKeyId) {
          const me = await agentMeForApiKey(userId, principal.apiKeyId);
          if (!me) {
            throw new ToolError({
              code: 'invalid_api_key',
              message: 'The Hoko API Key was not accepted.',
            });
          }
          return me;
        }
        // An OAuth connection has no key row to show; its grant is the
        // equivalent (which app, since when, with which scopes — #2201)
        const grant = principal.grantId
          ? await getGrantView(userId, principal.grantId)
          : undefined;
        return {
          grant: {
            ...(principal.grantId ? { id: principal.grantId } : {}),
            ...(grant
              ? {
                  client: grant.client,
                  createdAt: grant.createdAt,
                }
              : {}),
            scopes: principal.scopes,
            expiresAt: principal.expiresAt ?? null,
          },
          deployment: agentDeployment(),
          accounts: await agentAccountList(userId),
        };
      }),
  );

  server.registerTool(
    'get_account_summary',
    {
      title: 'Open positions and portfolio totals',
      description:
        'Open positions (perps and options) with derived risk — notional, ' +
        'margin, effective leverage, distance to liquidation, unrealised ' +
        'PnL — and portfolio totals. Not paginated. From snapshots refreshed ' +
        'about every 20 s (syncedAt per account). USD fields omitted = ' +
        'cannot be converted, never 0. With `exchange`, rows and totals ' +
        'cover that exchange only and equityUsd / grossLeverage are ' +
        'omitted. Unrealised PnL is separate: never add it to realised ' +
        'results from list_closed_positions.',
      inputSchema: z.strictObject({ exchange: exchange.optional() }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('get_account_summary', () =>
        agentPositions(
          userId,
          query(
            agentPositionsQuery,
            args.exchange !== undefined ? { exchange: args.exchange } : {},
          ),
        ),
      ),
  );

  // —— History ——

  server.registerTool(
    'list_closed_positions',
    {
      title: 'Closed positions (trade review)',
      description:
        'One row per fully closed position (perps and options), last close ' +
        'first, close orders nested in `closes` — the unit of a trade ' +
        'review. realizedPnlUsd = closing PnL + fees + funding. If ' +
        'fundingIncluded is false (fundingSource "unknown") the PnL EXCLUDES ' +
        'funding: unknown, never 0. pnlBasis "unknown" omits the PnL: ' +
        'exclude those rows from win rate and averages and say how many. ' +
        '`stats` (first page only) spans the whole filtered range of live ' +
        '(non-simulated) positions. Report perps and options separately. ' +
        'Rows may carry `notes` (private: use only if the user asked).' +
        PAGED,
      inputSchema: z.strictObject({
        ...page,
        marketType,
        symbol,
        ...range('Last close time'),
      }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('list_closed_positions', () =>
        agentPositionHistory(
          userId,
          query(agentPositionHistoryQuery, {
            ...list(args),
            ...toRange(args, now()),
          }),
        ),
      ),
  );

  server.registerTool(
    'list_open_orders',
    {
      title: 'Open orders',
      description:
        'Resting orders (perps and options) of active accounts, newest ' +
        "first. orderId is the exchange's id (empty while hasExchangeId is " +
        "false), localOrderId is Hoko's. Exchange-side plan / trigger " +
        'orders and Hoko-monitored TP/SL legs are not in this list.' +
        PAGED,
      inputSchema: z.strictObject({ ...page, marketType, symbol }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('list_open_orders', () =>
        agentOpenOrders(userId, query(agentOrdersQuery, list(args))),
      ),
  );

  server.registerTool(
    'list_order_history',
    {
      title: 'Order history',
      description:
        'Terminal orders (filled / canceled / rejected / expired), newest ' +
        'first, across all accounts including unbound ones; kept beyond the ' +
        "exchanges' own 7-day window. origin: user = placed in Hoko, engine " +
        "= placed by Hoko's engine (TP/SL, triggers), exchange = generated " +
        'by the exchange. includeConditionals adds terminated conditional ' +
        'orders as `conditionals` on the same page.' +
        PAGED,
      inputSchema: z.strictObject({
        ...page,
        marketType,
        symbol,
        ...range('Creation time'),
        includeConditionals: z
          .boolean()
          .optional()
          .describe('Also return terminated conditional orders'),
      }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('list_order_history', () =>
        agentOrderHistory(
          userId,
          query(agentOrderHistoryQuery, {
            ...list(args),
            ...toRange(args, now()),
            // The REST query takes it as a query-string boolean
            ...(args.includeConditionals
              ? { includeConditionals: 'true' }
              : {}),
          }),
        ),
      ),
  );

  server.registerTool(
    'list_fills',
    {
      title: 'Fills (executions)',
      description:
        'Fills (perps and options), newest first: price, quantity, fee (in ' +
        'feeCurrency), maker/taker, source. `attribution` is required and ' +
        'decides which fills count — the DENOMINATOR of any statistic built ' +
        'on them: "hoko" = only fills of orders placed through Hoko; "all" ' +
        '= also orders placed elsewhere (exchange app / API, source ' +
        '"external"). State which one you used; the response echoes it. ' +
        "realizedPnl on closing fills is the exchange's own figure, not " +
        "Hoko's review basis." +
        PAGED,
      inputSchema: z.strictObject({
        ...page,
        marketType,
        symbol,
        ...range('Fill time'),
        attribution: z
          .enum(['hoko', 'all'])
          .describe(
            '"hoko" = orders placed through Hoko only; "all" = also other ' +
              'clients',
          ),
      }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('list_fills', () =>
        agentFills(
          userId,
          query(agentFillsQuery, {
            ...list(args),
            ...toRange(args, now()),
            attribution: args.attribution,
          }),
        ),
      ),
  );

  server.registerTool(
    'list_option_settlements',
    {
      title: 'Option expiry settlements',
      description:
        'Option delivery / exercise records at expiry as booked by the ' +
        'exchange (pnl signed, in pnlCurrency; coin-margined options book ' +
        'in the coin), newest first. Expired positions are also closed in ' +
        'list_closed_positions (closeKind "settlement"). No symbol or ' +
        'market-type filter.' +
        PAGED,
      inputSchema: z.strictObject({ ...page, ...range('Settlement time') }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('list_option_settlements', () =>
        agentOptionSettlements(
          userId,
          query(agentOptionSettlementsQuery, {
            ...list(args),
            ...toRange(args, now()),
          }),
        ),
      ),
  );

  server.registerTool(
    'list_funding_payments',
    {
      title: 'Perp funding payments',
      description:
        'Perp funding settlements as booked by the exchange (amount signed: ' +
        'negative = paid, positive = received), newest first; no position ' +
        'side. Synced from a 7-day exchange window: a period with no rows ' +
        'may be a gap in coverage, NOT zero funding — per-position funding ' +
        'and whether it is known are in list_closed_positions. currency "" ' +
        '= the exchange did not say (the amount is still real).' +
        PAGED,
      inputSchema: z.strictObject({
        ...page,
        symbol,
        ...range('Settlement time'),
      }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('list_funding_payments', () =>
        agentFundingPayments(
          userId,
          query(agentFundingPaymentsQuery, {
            ...list(args),
            ...toRange(args, now()),
          }),
        ),
      ),
  );

  // —— The user's own writing (read:notes) ——

  const PRIVATE =
    ' Private writing: call only when the user asks for it to be used, and ' +
    'quote only what the answer needs. Needs the trade-notes permission ' +
    '(read:notes); without it the result is an insufficient_scope error ' +
    'whose hint says how to get one.';

  server.registerTool(
    'list_trade_notes',
    {
      title: 'Trade notes (private)',
      description:
        "The user's trade-reason notes, newest written first, each with what " +
        'it is written on: anchor "order" (orderId = an order\'s ' +
        'localOrderId), "plan" (planRequestId) or "position" (anchorLotId = ' +
        'the id of the list_closed_positions row). `text` is plain text, ' +
        "`doc` the rich text. Filters match the anchor's instrument." +
        PRIVATE +
        PAGED,
      inputSchema: z.strictObject({
        ...page,
        marketType,
        symbol,
        ...range('Note creation time'),
      }),
      annotations: READ_ONLY,
      scopeChallenge: notesScopeChallenge,
    },
    (args) =>
      respond('list_trade_notes', () => {
        requireNotes(principal);
        return agentTradeNotes(
          userId,
          query(agentTradeNotesQuery, {
            ...list(args),
            ...toRange(args, now()),
          }),
        );
      }),
  );

  server.registerTool(
    'list_trade_playbooks',
    {
      title: 'Trade playbooks (private)',
      description:
        "The user's trade playbooks (own rules / checklists): id, title, " +
        'updatedAt, newest edit first, without bodies. Read one with ' +
        'get_trade_playbook. Playbooks are not linked to positions; ' +
        'grouping trades by playbook needs the user to say which applies.' +
        PRIVATE,
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY,
      scopeChallenge: notesScopeChallenge,
    },
    () =>
      respond('list_trade_playbooks', () => {
        requireNotes(principal);
        return agentTradePlaybooks(userId);
      }),
  );

  server.registerTool(
    'get_trade_playbook',
    {
      title: 'One trade playbook (private)',
      description:
        'One playbook in full: `text` (plain text, tasks prefixed ☑ / ☐) ' +
        'and `body` (rich text as written).' +
        PRIVATE,
      inputSchema: z.strictObject({
        id: z.uuid().describe('Playbook id from list_trade_playbooks'),
      }),
      annotations: READ_ONLY,
      scopeChallenge: notesScopeChallenge,
    },
    (args) =>
      respond('get_trade_playbook', async () => {
        requireNotes(principal);
        const p = await agentTradePlaybookById(userId, args.id);
        if (!p) {
          throw new ToolError({
            code: 'not_found',
            message: 'No such trade playbook.',
            hint: 'List the ids with list_trade_playbooks.',
          });
        }
        return p;
      }),
  );

  // —— Public market-data directory ——

  server.registerTool(
    'list_data_sources',
    {
      title: "Exchanges' public market-data endpoints",
      description:
        "Catalog of an exchange's public market-data API, for data Hoko " +
        'does not store (candles, funding-rate history, open interest, mark ' +
        '/ index price, option chain, IV / greeks, delivery history …): ' +
        'base URLs, endpoints per category with parameters and key response ' +
        'fields, pagination, rate limits and symbol rules. Each of the 13 ' +
        'categories is either provided (rest[] endpoints, ws[] channels) or ' +
        'not (with the reason). Pass `exchange`: the catalog of every ' +
        'exchange together is large (~70 KB). Then call the exchange ' +
        'directly; never send a Hoko credential to an exchange.',
      inputSchema: z.strictObject({ exchange: exchange.optional() }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('list_data_sources', () => {
        if (args.exchange === undefined) return agentDataSourceCatalogs();
        const r = agentDataSourceCatalog(args.exchange);
        if (!r.ok) throw new ToolError(unknownExchange(r.error.supported));
        return r.catalog;
      }),
  );

  server.registerTool(
    'resolve_instrument',
    {
      title: 'Resolve a Hoko symbol on an exchange',
      description:
        "Hoko unified symbol → the exchange's own instrument id " +
        '(nativeId, nativeParams) plus ready-to-call public URLs (links[]: ' +
        'category, endpointId, url, adjustableParams such as the time ' +
        'window). Does not check that the instrument exists. Records already ' +
        'carry rawSymbol; use this for the URLs.',
      inputSchema: z.strictObject({
        exchange,
        symbol: z
          .string()
          .min(1)
          .max(64)
          .describe('Hoko unified symbol, e.g. BTC-USDT-PERP'),
      }),
      annotations: READ_ONLY,
    },
    (args) =>
      respond('resolve_instrument', () => {
        const r = agentResolveInstrument(args.exchange, args.symbol, now());
        if (r.ok) return r.resolved;
        if (r.status === 404) {
          throw new ToolError(unknownExchange(r.error.supported));
        }
        throw new ToolError({ code: r.error.error, message: r.error.message });
      }),
  );

  return server;
}

function unknownExchange(supported: readonly string[]): ToolErrorBody {
  return {
    code: 'unknown_exchange',
    message: 'Hoko has no public-data catalog for that exchange.',
    hint: `Supported exchanges: ${supported.join(', ')}.`,
  };
}
