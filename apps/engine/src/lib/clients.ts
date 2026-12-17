import type { schema } from '@hoko/db';
import {
  type AdapterConfig,
  type ExchangeCredentials,
  getAdapter,
  type MarketEnv,
  marketEnvFor,
  type PrivateTradingClient,
  type PublicMarketClient,
  publicEnvConfig,
} from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import { decryptCredentials } from './crypto';
import { env } from './env';

/**
 * engine's entry point for exchange clients.
 * Public clients: one global singleton per (exchange × market env) — the WS
 * connection pool hangs off the instance and must be reused; demo trading and
 * live are two isolated market-data feeds, so env is keyed separately (the
 * check and endpoint overrides are unified in the adapters' core/market-env,
 * shared with api lib/market.ts). Private clients: created per account row on
 * demand and closed after use (triggers are infrequent, not worth a long-lived
 * per-user connection; private data stays on REST, see TODO settled
 * decision ②).
 */

export { type MarketEnv, marketEnvFor };

const publicClients = new Map<string, PublicMarketClient>();

export function getPublicClient(
  exchange: ExchangeId,
  marketEnv: MarketEnv = 'live',
): PublicMarketClient {
  const key = `${exchange}:${marketEnv}`;
  let client = publicClients.get(key);
  if (!client) {
    client = getAdapter(exchange).createPublicClient(
      publicEnvConfig(exchange, marketEnv),
    );
    publicClients.set(key, client);
  }
  return client;
}

export async function closePublicClients(): Promise<void> {
  await Promise.allSettled([...publicClients.values()].map((c) => c.close()));
  publicClients.clear();
}

/**
 * Broker attribution config (same basis as api optionAdapterConfig):
 * OKX uses a clOrdId prefix + tag, Bitget the X-CHANNEL-API-CODE header.
 */
export function brokerConfigFor(
  exchange: ExchangeId,
): AdapterConfig | undefined {
  const code =
    exchange === 'okx'
      ? env.BROKER_CODE_OKX
      : exchange === 'bitget'
        ? env.BROKER_CODE_BITGET
        : '';
  return code ? { broker: { code } } : undefined;
}

export type AccountRow = typeof schema.exchangeAccounts.$inferSelect;

/**
 * Account-row ownership re-check (#683): the account that `exchangeAccountId`
 * on an order / conditional-order row points to must belong to that row's
 * user; otherwise it is not used to decrypt and execute.
 *
 * Always true on sane data — api always takes `exchangeAccountId` from account
 * rows filtered by user. But engine is the party that uses this id to decrypt
 * **someone else's key** and actually place orders, so correctness shouldn't
 * rest entirely on another process's write invariant: a bad migration, a
 * manual data fix, or a future write path that forgets the filter all end in
 * "A's conditional order fills on B's account". On mismatch, treat it as not
 * found and log one error (once per row). Callers **only skip, never
 * finalize**: with suspect data, don't take destructive actions such as
 * cancelling on the user's behalf; leave it for a human.
 */
const ownerMismatchWarned = new Set<string>();

export function ownedAccount(
  account: AccountRow | undefined,
  row: { id: string; userId: string },
): AccountRow | undefined {
  if (!account || account.userId === row.userId) return account;
  if (!ownerMismatchWarned.has(row.id)) {
    ownerMismatchWarned.add(row.id);
    console.error(
      `[engine] account owner mismatch row=${row.id} account=${account.id}：账户不属于该行用户，拒绝用它执行（#683）`,
    );
  }
  return undefined;
}

/**
 * Create a private trading client for an account row (credentials decrypted
 * with KMS / the master key; plaintext lives only briefly in memory).
 * The caller must close it in a finally.
 */
export function privateClientFor(account: AccountRow): PrivateTradingClient {
  const credentials = decryptCredentials<ExchangeCredentials>(account);
  return getAdapter(account.exchange).createPrivateClient(
    credentials,
    brokerConfigFor(account.exchange),
  );
}
