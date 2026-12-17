import { schema } from '@hoko/db';
import { rawSymbolOf } from '@hoko/exchange-adapters';
import type {
  AgentAccount,
  ExchangeId,
  InstrumentRef,
  MarketType,
} from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from './db';

const { exchangeAccounts, positionLots } = schema;

/**
 * The enrichment layer of the agent API (#2183): every `/agent/v1` record
 * gets the same flat identity (`agentRecordContext` in @hoko/schemas) on
 * top of the row the web reads. Kept out of the data layer so the web
 * endpoints' shapes don't move: the routes call the same list functions the
 * panels do, then pass the rows through here.
 *
 * ## No credentials, by construction
 * The account read selects five named columns. `exchange_accounts` also
 * holds the sealed credentials and the DEK; a `select()` here would put them
 * one spread away from a response. tests/agent-api.test.ts scans every
 * response for those column names.
 */

/** A user's accounts, keyed by id, unbound ones included */
export type AgentAccounts = ReadonlyMap<string, AgentAccount>;

/**
 * The account's display name — same rule as the web's account picker
 * (`tradeAccountLabel`: label first), minus the masked exchange key, which
 * the agent API doesn't hand out: `<exchange> <first 6 of id>` instead
 */
export function accountNameOf(a: {
  id: string;
  exchange: ExchangeId;
  label: string | null;
}): string {
  return a.label?.trim() || `${a.exchange} ${a.id.slice(0, 6)}`;
}

/**
 * Every account of the user's, unbound ones included: the history lists
 * span them (unbinding keeps history visible), and their rows must still
 * name an account
 */
export async function loadAgentAccounts(
  userId: string,
): Promise<AgentAccounts> {
  const rows = await db
    .select({
      id: exchangeAccounts.id,
      exchange: exchangeAccounts.exchange,
      label: exchangeAccounts.label,
      simulated: exchangeAccounts.simulated,
      status: exchangeAccounts.status,
    })
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.userId, userId))
    .orderBy(exchangeAccounts.createdAt, exchangeAccounts.id);
  return new Map(
    rows.map((r) => [
      r.id,
      {
        accountId: r.id,
        accountName: accountNameOf(r),
        exchange: r.exchange,
        simulated: r.simulated,
        status: r.status,
      },
    ]),
  );
}

/** The flat fields one record gets */
export function recordContext(
  accounts: AgentAccounts,
  ref: InstrumentRef,
  accountId: string,
): {
  exchange: ExchangeId;
  marketType: MarketType;
  symbol: string;
  rawSymbol?: string;
  accountId: string;
  accountName: string;
} {
  const rawSymbol = rawSymbolOf(ref);
  return {
    exchange: ref.exchange,
    marketType: ref.marketType,
    symbol: ref.symbol,
    ...(rawSymbol !== undefined ? { rawSymbol } : {}),
    accountId,
    accountName: accountNameIn(accounts, accountId, ref.exchange),
  };
}

/**
 * The name of one of the user's accounts. An account row a record points at
 * always exists (FKs); the fallback only keeps the field total should that
 * ever not hold
 */
export function accountNameIn(
  accounts: AgentAccounts,
  accountId: string,
  exchange: ExchangeId,
): string {
  return (
    accounts.get(accountId)?.accountName ??
    accountNameOf({ id: accountId, exchange, label: null })
  );
}

/**
 * Account of each review row (`/positions/history`), by the position's first
 * lot (the row's `id`). The review row doesn't carry its account — the web
 * never needed it — and adding it there would move the web's shape; one
 * primary-key lookup per page instead
 */
export async function accountsOfLots(
  userId: string,
  lotIds: readonly string[],
): Promise<Map<string, string>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: positionLots.id,
      accountId: positionLots.exchangeAccountId,
    })
    .from(positionLots)
    .where(
      and(
        inArray(positionLots.id, [...lotIds]),
        eq(positionLots.userId, userId),
      ),
    );
  return new Map(rows.map((r) => [r.id, r.accountId]));
}
