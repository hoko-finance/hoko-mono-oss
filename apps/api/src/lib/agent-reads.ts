import {
  PublicInstrumentError,
  publicDataCatalogs,
  publicDataExchanges,
  publicDataProvider,
} from '@hoko/exchange-adapters';
import {
  type AgentFillsQuery,
  type AgentFundingPaymentsQuery,
  type AgentOptionSettlementsQuery,
  type AgentOrderHistoryQuery,
  type AgentOrdersQuery,
  type AgentPositionHistoryQuery,
  type AgentPositionsQuery,
  type AgentTradeNotesQuery,
  tradePlaybookPlainText,
} from '@hoko/schemas';
import {
  listActivityFills,
  listActivityOpenOrders,
  listActivityOrderHistory,
} from './activity';
import {
  accountNameIn,
  accountsOfLots,
  loadAgentAccounts,
  recordContext,
} from './agent-records';
import { getApiKeyView } from './api-keys';
import { env } from './env';
import { listFundingPayments } from './funding-payments';
import { listLocalOptionSettlements } from './option-settlements';
import { listPositionHistory } from './position-history';
import { getPositionsSummary, latestEquityUsd } from './position-summary';
import { listTradeNotes } from './trade-notes';
import { getTradePlaybook, listTradePlaybooks } from './trade-playbooks';

/**
 * The bodies of the read-only agent surfaces, one function per read: the
 * `/agent/v1` REST routes (routes/agent.ts, routes/agent-data-sources.ts)
 * and the remote MCP tools (lib/mcp-tools.ts, #2200) both return exactly
 * these. Two front ends over one function each, so "the MCP tool returns the
 * same JSON as the REST endpoint" holds by construction rather than by two
 * copies kept in step — tests/mcp.test.ts compares them anyway.
 *
 * Each takes the owner's platform user id and an already-validated query
 * (the `/agent/v1` zod schemas; the MCP tools parse their arguments through
 * the same schemas), calls the same data-layer function as the web's route
 * for the same data, and adds the flat record identity (agent-records.ts).
 */

export const agentDeployment = (): 'paper' | 'live' =>
  env.HOKO_PAPER ? 'paper' : 'live';

/**
 * `/me` for a Hoko API Key: the key making the request and the bound
 * accounts. undefined = the key row is gone (authenticated a moment ago; only
 * if the user row went with it)
 */
export async function agentMeForApiKey(userId: string, apiKeyId: string) {
  const [key, accounts] = await Promise.all([
    getApiKeyView(userId, apiKeyId),
    loadAgentAccounts(userId),
  ]);
  if (!key) return undefined;
  return {
    key: {
      id: key.id,
      name: key.name,
      prefix: key.prefix,
      scopes: key.scopes,
      createdAt: key.createdAt,
      expiresAt: key.expiresAt,
    },
    deployment: agentDeployment(),
    accounts: [...accounts.values()],
  };
}

/** The bound accounts alone (the part of `/me` that isn't about the key) */
export async function agentAccountList(userId: string) {
  return [...(await loadAgentAccounts(userId)).values()];
}

export async function agentPositions(userId: string, q: AgentPositionsQuery) {
  const { exchange } = q;
  // Same call as GET /positions/summary; equity only without a filter
  // (it's the all-accounts total, see PositionsSummaryOpts.exchange)
  const equityUsd = exchange ? undefined : await latestEquityUsd(userId);
  const [r, accounts] = await Promise.all([
    getPositionsSummary(userId, {
      ...(equityUsd !== undefined ? { equityUsd } : {}),
      ...(exchange ? { exchange } : {}),
    }),
    loadAgentAccounts(userId),
  ]);
  return {
    ...r,
    positions: r.positions.map((p) => ({
      ...p,
      ...recordContext(accounts, p.position.ref, p.accountId),
    })),
    accounts: r.accounts.map((a) => ({
      ...a,
      accountName: accountNameIn(accounts, a.accountId, a.exchange),
    })),
  };
}

export async function agentPositionHistory(
  userId: string,
  q: AgentPositionHistoryQuery,
) {
  const r = await listPositionHistory(userId, q);
  const [accounts, lotAccounts] = await Promise.all([
    loadAgentAccounts(userId),
    accountsOfLots(
      userId,
      r.rows.map((row) => row.id),
    ),
  ]);
  return {
    ...r,
    rows: r.rows.flatMap((row) => {
      const accountId = lotAccounts.get(row.id);
      // The row's id is its first lot, read in the same request; a lot
      // reclaimed in between leaves the row out rather than unnamed
      if (!accountId) return [];
      return [
        {
          ...row,
          ...recordContext(
            accounts,
            {
              exchange: row.exchange,
              marketType: row.marketType,
              symbol: row.symbol,
            },
            accountId,
          ),
        },
      ];
    }),
  };
}

export async function agentOpenOrders(userId: string, q: AgentOrdersQuery) {
  const [r, accounts] = await Promise.all([
    listActivityOpenOrders(userId, q),
    loadAgentAccounts(userId),
  ]);
  return {
    ...r,
    orders: r.orders.map((o) => ({
      ...o,
      ...recordContext(accounts, o.ref, o.accountId),
    })),
  };
}

export async function agentOrderHistory(
  userId: string,
  q: AgentOrderHistoryQuery,
) {
  const [{ conditionals, ...r }, accounts] = await Promise.all([
    listActivityOrderHistory(userId, q),
    loadAgentAccounts(userId),
  ]);
  return {
    ...r,
    orders: r.orders.map((o) => ({
      ...o,
      ...recordContext(accounts, o.ref, o.accountId),
    })),
    ...(conditionals
      ? {
          conditionals: conditionals.map((v) => ({
            ...v,
            ...recordContext(
              accounts,
              {
                exchange: v.exchange,
                marketType: v.marketType,
                symbol: v.symbol,
              },
              v.accountId,
            ),
          })),
        }
      : {}),
  };
}

export async function agentFills(userId: string, q: AgentFillsQuery) {
  const [r, accounts] = await Promise.all([
    listActivityFills(userId, q),
    loadAgentAccounts(userId),
  ]);
  return {
    ...r,
    fills: r.fills.map((f) => ({
      ...f,
      ...recordContext(accounts, f.ref, f.accountId),
    })),
  };
}

export async function agentOptionSettlements(
  userId: string,
  q: AgentOptionSettlementsQuery,
) {
  const [r, accounts] = await Promise.all([
    listLocalOptionSettlements(userId, q),
    loadAgentAccounts(userId),
  ]);
  return {
    ...r,
    settlements: r.settlements.map((s) => ({
      ...s,
      ...recordContext(
        accounts,
        { exchange: s.exchange, marketType: 'option', symbol: s.symbol },
        s.accountId,
      ),
    })),
  };
}

export async function agentFundingPayments(
  userId: string,
  q: AgentFundingPaymentsQuery,
) {
  const [r, accounts] = await Promise.all([
    listFundingPayments(userId, q),
    loadAgentAccounts(userId),
  ]);
  return {
    ...r,
    payments: r.payments.map((p) => ({
      ...p,
      ...recordContext(
        accounts,
        { exchange: p.exchange, marketType: 'perp', symbol: p.symbol },
        p.accountId,
      ),
    })),
  };
}

export async function agentTradeNotes(userId: string, q: AgentTradeNotesQuery) {
  const [r, accounts] = await Promise.all([
    listTradeNotes(userId, q),
    loadAgentAccounts(userId),
  ]);
  return {
    ...r,
    notes: r.notes.map((n) => ({
      ...n,
      ...recordContext(
        accounts,
        {
          exchange: n.exchange,
          marketType: n.marketType,
          symbol: n.symbol,
        },
        n.accountId,
      ),
    })),
  };
}

export async function agentTradePlaybooks(userId: string) {
  return { playbooks: await listTradePlaybooks(userId) };
}

/** undefined = no such playbook of this user */
export async function agentTradePlaybookById(userId: string, id: string) {
  const p = await getTradePlaybook(userId, id);
  return p ? { ...p, text: tradePlaybookPlainText(p.body) } : undefined;
}

// —— Public market-data directory (#2188): no user, no exchange call ——

export function unknownExchangeError(exchange: string) {
  return {
    error: 'unknown_exchange' as const,
    message: `no public-data catalog for exchange ${JSON.stringify(exchange)}`,
    supported: publicDataExchanges(),
  };
}

export function agentDataSourceCatalogs() {
  return { exchanges: publicDataCatalogs() };
}

export function agentDataSourceCatalog(exchange: string) {
  const provider = publicDataProvider(exchange);
  return provider
    ? { ok: true as const, catalog: provider.catalog }
    : { ok: false as const, error: unknownExchangeError(exchange) };
}

export function agentResolveInstrument(
  exchange: string,
  symbol: string,
  now: number,
) {
  const provider = publicDataProvider(exchange);
  if (!provider) {
    return {
      ok: false as const,
      status: 404 as const,
      error: unknownExchangeError(exchange),
    };
  }
  try {
    return { ok: true as const, resolved: provider.resolve(symbol, now) };
  } catch (err) {
    // Only the typed rejection is the caller's fault; anything else is a bug
    // in a resolver and propagates (a 500 / a protocol error)
    if (!(err instanceof PublicInstrumentError)) throw err;
    return {
      ok: false as const,
      status: 422 as const,
      error: { error: err.code, message: err.message },
    };
  }
}
