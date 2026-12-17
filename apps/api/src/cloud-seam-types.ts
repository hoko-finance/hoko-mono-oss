import type {
  ApiKeyCheckResult,
  BindExchangeAccountRequest,
  ExchangeId,
} from '@hoko/schemas';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { BindValues } from './lib/account-row-write';
import type { db } from './lib/db';

/**
 * Export shapes of api's two edition seams (#899, epic #891).
 *
 * Same convention as the whole repo: `x.ts` is the hosted implementation and
 * `x.oss.ts` in the same directory the open-source one; `oss:export` overwrites
 * the former with the latter. This file lives on the open-source path, not in
 * `cloud/`: both implementations must export against it, and the open-source
 * edition can't import from `cloud/` (the whole directory is stripped on
 * export). The shape is defined only here; `cloud/seams.test.ts` assigns all
 * four modules to these interfaces and compares export names, so any side
 * adding, removing or reshaping something goes red immediately.
 *
 * Why two seams rather than one: the one mounting routes imports the hosted
 * routes, which import `middleware/auth.ts`, while auth.ts itself calls
 * hooks. One combined file would form the cycle auth.ts → seam → routes →
 * auth.ts (Biome noImportCycles). So the route-mounting one is used only by
 * app.ts, and the other hooks are a separate file that touches no routes.
 *
 * Only the contract is written here (what callers can rely on). What each
 * hosted hook actually does is in cloud-hooks.ts; every open-source hook is
 * the "do nothing" value (return as is / empty object / null), so callers
 * needn't know which edition they run in.
 */

type Db = typeof db;
type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** `cloud-routes.ts` / `cloud-routes.oss.ts` */
export interface CloudRoutesSeam {
  /**
   * Mounts hosted-only routes on the app. Deliberately mounted outside the
   * `AppType` main chain: the open-source frontend's types shouldn't contain
   * endpoints that don't exist on the open-source api (the hosted frontend
   * uses the types from `@hoko/api/cloud` instead).
   */
  registerCloudRoutes: (app: OpenAPIHono) => void;
}

/**
 * Extra refusal reasons the hosted edition enforces when binding an exchange
 * account (the error codes themselves are in the bind route's response
 * schema)
 */
export type CloudBindRefusal = 'master_account_taken';

export interface CloudBindGuardArgs {
  userId: string;
  exchange: ExchangeId;
  simulated: boolean;
  /** This binding's check result (already through `enrichBindCheck`) */
  check: ApiKeyCheckResult;
}

/** `cloud-hooks.ts` / `cloud-hooks.oss.ts` */
export interface CloudHooks {
  /**
   * The full insert values when creating a user (lib/users.ts). The
   * open-source edition has only privyDid; the extra columns of the hosted
   * users table (#898's seam `users-cloud-columns`) are filled in by it.
   *
   * Constrained only to `{ privyDid }` here, and **both implementations use
   * `satisfies` rather than a type annotation**: in the private repo both are
   * compiled against the hosted schema, and the open-source one can't supply
   * the hosted required columns; typing it as "the current schema's full
   * insert type" would break the open-source compile, while annotating with
   * this wide type would erase the hosted extra columns from the type, and
   * the call site's insert would report missing columns in the hosted
   * edition. satisfies keeps each one's inferred narrow type; whichever
   * survives the export, the call site checks the table shape against it.
   */
  newUserValues: (privyDid: string) => { privyDid: string };
  /**
   * Enrichment of the credential check result (shared by the check and bind
   * routes). The open-source edition returns it as is
   */
  enrichBindCheck: (
    req: BindExchangeAccountRequest,
    check: ApiKeyCheckResult,
  ) => Promise<ApiKeyCheckResult>;
  /**
   * The asset refresh's re-check (raw adapter `verifyCredentials`) before it
   * is written back as last_check / broker_affiliation. Without it the first
   * refresh after binding undid `enrichBindCheck` (#1380 review). Synchronous
   * and network-free on purpose: the refresh runs on every dashboard poll.
   * `storedAffiliation` is the row's broker_affiliation column. The
   * open-source edition returns the check as is
   */
  enrichRefreshedCheck: (
    exchange: ExchangeId,
    check: ApiKeyCheckResult,
    storedAffiliation: ApiKeyCheckResult['brokerAffiliation'] | null,
  ) => ApiKeyCheckResult;
  /**
   * Extra columns to persist when writing a binding. **Bind** basis: write
   * null when unavailable — this is a new Key, and values on the old row no
   * longer belong to it.
   */
  boundAccountValues: (check: ApiKeyCheckResult) => Partial<BindValues>;
  /**
   * Extra columns filled when asset refresh writes back last_check.
   * **Refresh** basis: don't overwrite when unavailable — a transiently
   * missing field shouldn't erase a known value.
   */
  refreshedAccountValues: (check: ApiKeyCheckResult) => Partial<BindValues>;
  /**
   * Fail-fast before binding (outside the transaction, so a refused request
   * doesn't touch the old account first). null = allow
   */
  bindRefusal: (
    q: Db,
    args: CloudBindGuardArgs,
  ) => Promise<CloudBindRefusal | null>;
  /**
   * Locked recheck inside the bind transaction, before any write (concurrent
   * binds would both pass the precheck). null = allow.
   * Called before the user-level bind lock; lock order is the same as before
   * the #899 consolidation.
   */
  bindRefusalLocked: (
    tx: DbTx,
    args: CloudBindGuardArgs,
  ) => Promise<CloudBindRefusal | null>;
  /**
   * Inside the bind transaction, after the new row is written: clears in
   * place whatever commercial-side records this binding made redundant.
   * Returns the number cleared (for the audit log only). Hosted: revokes the
   * same user's fee share claim on the same exchange account (same uid)
   * (#905) — the account is now bound on cloud and its orders are attributed
   * to the cloud account, so keeping the claim would hang the same account
   * twice; live only (demo uids generate no fee share). Open-source: always
   * 0.
   */
  onAccountBoundLocked: (
    tx: DbTx,
    args: {
      userId: string;
      exchange: ExchangeId;
      simulated: boolean;
      accountRef: string | null;
      now: Date;
    },
  ) => Promise<number>;
  /**
   * Whether this edition offers in-app account deletion (#2333). Hosted:
   * yes (the api still refuses on the paper host, under local auth and the
   * dev bypass, see lib/account-deletion.ts). Open-source: no — the
   * decision of 2026-12-16 scoped it to the hosted live terminal.
   */
  accountDeletionOffered: boolean;
  /**
   * Edition extra for the deletion dialog, passed through the preview's
   * opaque `edition` field (the hosted edition: unpaid ledger amounts and
   * what happens to them). Open-source: null
   */
  accountDeletionPreview: (q: Db, userId: string) => Promise<unknown | null>;
  /**
   * Inside the deletion transaction, after the open-source scrub: the
   * edition's own tables (hosted: retire the invite code, revoke
   * read-only account claims, forfeit unpaid inviter shares). Must be
   * idempotent — the follow-up sweep calls it again. Open-source: no-op
   */
  onAccountDeletion: (
    tx: DbTx,
    args: { userId: string; now: Date },
  ) => Promise<void>;
  /**
   * Side-channel collection on a key action (binding). Callers don't wait
   * for the result; failures don't affect the main flow
   */
  collectUserSignals: (c: Context, userId: string) => Promise<void>;
  /**
   * Same as above; called by the auth middleware on every authenticated
   * request (the implementation throttles itself)
   */
  collectDailyUserSignals: (c: Context, privyDid: string) => Promise<void>;
}

/**
 * `edition-schedulers.ts` / `edition-schedulers.oss.ts` (#903):
 * edition-specific resident scheduled tasks.
 *
 * The hosted edition's daily tasks are triggered by jobs calling internal
 * endpoints on schedule, so api starts nothing; the public edition has no
 * jobs, so the api process runs them itself on the same schedule
 * (lib/self-hosted-tasks.ts). index.ts calls each once at startup and
 * graceful shutdown without needing to know which edition it runs in.
 */
export interface EditionSchedulersSeam {
  startEditionSchedulers: () => void;
  /**
   * Stops the timer and waits for the in-flight round to finish; must be
   * awaited before closing the DB / Redis
   */
  stopEditionSchedulers: () => Promise<void>;
}

/**
 * `market-data-access.ts` / `market-data-access.oss.ts`: who may use the
 * user's own market-data source keys (`/market-data/*`, #2282). They serve
 * only the 「行情」 (Markets) page, so the api answers whoever the page opens
 * to: the hosted live terminal limits the page to an allowlist (and the web
 * hides the page and the settings card for everyone else), the public
 * edition opens it to everyone, and so does the paper deployment (its page
 * has no allowlist, #2317).
 */
export interface MarketDataAccessSeam {
  canUseMarketData: (privyDid: string) => Promise<boolean>;
}
