import { AsyncLocalStorage } from 'node:async_hooks';
import { schema } from '@hoko/db';
import { setTelemetryContextProvider } from '@hoko/telemetry';
import { eq } from 'drizzle-orm';
import { db } from './db';
import { withTimeout } from './util';

const { exchangeAccounts, users } = schema;

/**
 * engine's reporting context: exceptions reported inside a per-account unit of
 * work carry account_id and the user's Privy DID (Issue #411; #418 extended
 * coverage from conditional-order execution to the other per-account units).
 *
 * Why: engine has no requests, so every exception used to be filed under
 * `service:engine` and PostHog couldn't show who was affected; and since the
 * fingerprint has no account, while one account is permanently broken another
 * account's first occurrence of the same error got swallowed by the shared
 * dedupe window — account_id is the key that lets telemetry wave through "a
 * new account's first report". Same basis as api's middleware/trace.ts (keys
 * userId / account_id).
 *
 * Always **nest** (each unit does its own `store.run` with a fresh object);
 * never mutate the store in place: one scan pass handles several accounts
 * concurrently (monitor execution, chase ticks and private WS pumps all
 * interleave), and in-place mutation would file account A's exception under
 * B — worse than no identity, because it is wrong.
 */
type EngineContext = { userId?: string; account_id?: string };

const store = new AsyncLocalStorage<EngineContext>();

/** Call once at process start (see src/index.ts) */
export function installEngineTelemetryContext(): void {
  setTelemetryContextProvider(() => store.getStore());
}

/**
 * Snapshot of the current reporting context (undefined outside any context);
 * for tests
 */
export function currentEngineTelemetryContext():
  | Readonly<EngineContext>
  | undefined {
  const cur = store.getStore();
  return cur ? { ...cur } : undefined;
}

/**
 * Cap on the identity lookup. Identity is only extra reporting info: when the
 * DB is slow, better this unit goes without a DID than make chase amends and
 * stop-loss execution wait along with it.
 */
const LOOKUP_TIMEOUT_MS = 2_000;

type IdentityLookup = {
  /** users.id → Privy DID */
  privyDid: (userId: string) => Promise<string | undefined>;
  /** exchange_accounts.id → users.id */
  accountOwner: (accountId: string) => Promise<string | undefined>;
};

const dbLookup: IdentityLookup = {
  async privyDid(userId) {
    const row = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { privyDid: true },
    });
    return row?.privyDid;
  },
  async accountOwner(accountId) {
    const row = await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, accountId),
      columns: { userId: true },
    });
    return row?.userId;
  },
};

let lookup = dbLookup;

// Neither mapping ever changes (an account row always belongs to one user;
// switching accounts creates a new row), so an in-process cache is enough.
// Only hits are cached: not-found / failed lookups aren't, so the next call
// retries
const didCache = new Map<string, string>();
const ownerCache = new Map<string, string>();

/** Tests swap out the DB lookup (undefined restores it) and clear caches */
export function setIdentityLookupForTest(
  next: IdentityLookup | undefined,
): void {
  lookup = next ?? dbLookup;
  didCache.clear();
  ownerCache.clear();
}

async function cachedLookup(
  cache: Map<string, string>,
  key: string,
  load: (key: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const hit = cache.get(key);
  if (hit) return hit;
  // A failed / timed-out lookup just means one less identity (see
  // inAccountContext)
  const value = await withTimeout(load(key), LOOKUP_TIMEOUT_MS).catch(
    () => undefined,
  );
  if (value) cache.set(key, value);
  return value;
}

/**
 * users.id → Privy DID, cached. Also names the per-user WS channel the
 * account events go out on (lib/account-events.ts, #2060): the hub keys
 * `acct:*` by DID
 */
export const privyDidOf = (userId: string) =>
  cachedLookup(didCache, userId, (k) => lookup.privyDid(k));

/**
 * Run fn in this account's reporting context. A failed DID lookup just means
 * one less identity; fn runs anyway — extra reporting info must never block
 * the business.
 *
 * The identity is replaced wholesale, never inheriting the outer userId: if
 * the outer context belongs to another account, inheriting it on a failed DID
 * lookup would file the exception under someone else.
 */
export async function inAccountContext<T>(
  account: { id: string; userId: string },
  fn: () => Promise<T>,
): Promise<T> {
  const userId = await privyDidOf(account.userId);
  return store.run(
    { account_id: account.id, ...(userId ? { userId } : {}) },
    fn,
  );
}

/**
 * Same as inAccountContext, but with only exchange_accounts.id at hand (the
 * propagation worker's lock callback only carries accountId). Account → user
 * is cached too; if the user can't be found it still runs with account_id —
 * the first-report pass keys on the account, not the DID.
 */
export async function inAccountIdContext<T>(
  accountId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const owner = await cachedLookup(ownerCache, accountId, (k) =>
    lookup.accountOwner(k),
  );
  const userId = owner ? await privyDidOf(owner) : undefined;
  return store.run(
    { account_id: accountId, ...(userId ? { userId } : {}) },
    fn,
  );
}

/**
 * For units that know the user but not yet a specific account (a template
 * propagation run belongs to one user and spans their accounts). Nest
 * inAccountIdContext per account inside it.
 */
export async function inUserContext<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const did = await privyDidOf(userId);
  return store.run(did ? { userId: did } : {}, fn);
}
