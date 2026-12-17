import { schema } from '@hoko/db';
import type {
  AccountPositions,
  ExchangeId,
  PortfolioPositionRow,
  Position,
  PositionTpslLeg,
} from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import { findActiveAccounts } from './activity-meta';
import { db } from './db';
import { syncAllOptionActivity } from './option-activity';
import {
  planLegsFor,
  planTpslByPosition,
  platformTpslByPosition,
  syncAllPerpActivity,
} from './perp-activity';

const { exchangeAccounts, optionPositions, perpPositions } = schema;

/**
 * The **single read source** for cross-product positions (Phase 0:
 * consolidating read sources).
 *
 * ## Why this had to come first
 * Before this, "what the user holds now" had four definitions:
 * 1. `GET /perps/positions`         reads the local `perp_positions` snapshot;
 * 2. `GET /options/positions`       reads the local `option_positions`
 *    snapshot;
 * 3. `GET /exchange-accounts/positions` **hits exchanges live per account**;
 * 4. engine's liquidation alerts   read `perp_positions`.
 *
 * So positions on the workbench and on the trading page never came from the
 * same source: one a live value from seconds ago, the other the latest sync
 * snapshot; numbers didn't match and row counts might not either. Stacking a
 * `/positions` page on top would just become a fifth definition.
 *
 * This file folds 3 into 1+2: everything reads local snapshots, the same
 * source as the perp/option panels and engine's liquidation alerts. **No new
 * position table** — the two snapshots already mirror exchange facts;
 * position management is a read view + derived metrics + attribution ledger
 * on top of them.
 *
 * ## Three things fixed along the way
 * - **Bitget / Deribit have positions right away**: the old live path called
 *   `getPositions()` per exchange, while the sync path had long covered both
 *   (the TODO entry "Bitget getPositions 仍抛 TODO" (Bitget getPositions still
 *   throws TODO) is outdated).
 * - **No more per-account 8s serial timeouts**: reading local tables is one
 *   SQL query, no longer slowing linearly with bound accounts, and no more
 *   "one exchange timing out drags the whole page to 24 seconds".
 * - **"Never synced" and "no positions" are distinguishable**: absent
 *   `syncedAt` = this account has never synced successfully; the UI must show
 *   "首次同步中" (First sync in progress) and **not** "暂无持仓" (No positions)
 *   — the latter is an assertion, and if wrong the user would think the
 *   position was closed.
 *
 * ## No pagination
 * Positions are naturally bounded (same as the `/perps/positions` endpoint
 * description). And both snapshots are rebuilt wholesale per account by
 * `delete + insert` every sync: row ids change every round and `synced_at` is
 * identical within an account, so structurally there's no stable sort key for
 * a cursor. Sorting/filtering on the frontend over the full set returned at
 * once is the right answer. What needs pagination is the review list, and
 * that's a new append-only table (`position_lot_closes`, sort key
 * `(closed_at, id)` immutable).
 */

/** One local position row: unified Position + which account it came from */
export interface LocalPositionRow {
  accountId: string;
  exchange: ExchangeId;
  simulated: boolean;
  /**
   * When this account last synced successfully (ms); **absent if never
   * synced**
   */
  syncedAt?: number;
  position: Position;
  /**
   * Protection legs resting on the exchange right now (`perp_positions.tpsl`).
   * Three states, see `portfolioPositionRow.perpTpsl`: empty array = really
   * none, absent = not read. The option snapshot has no such column, so option
   * rows are always absent.
   */
  perpTpsl?: PositionTpslLeg[];
  /**
   * Protection legs monitored on the platform side (engine conditional
   * orders); contract in portfolioPositionRow.platformTpsl
   */
  platformTpsl?: PortfolioPositionRow['platformTpsl'];
}

export interface LocalPositionsResult {
  rows: LocalPositionRow[];
  /**
   * Per-account metadata (the UI must distinguish "no positions" from "this
   * account hasn't synced yet")
   */
  accounts: {
    accountId: string;
    exchange: ExchangeId;
    simulated: boolean;
    syncedAt?: number;
    /**
     * This account's position count (0 with syncedAt set = really no
     * positions)
     */
    positions: number;
  }[];
  /** Not a single active account */
  error?: 'no_exchange_account';
}

type AccountRow = typeof exchangeAccounts.$inferSelect;

/**
 * "How fresh is this account's position data".
 *
 * Takes the **earlier of the two pipelines**, and is absent altogether if
 * either has never synced: this value vouches for all positions under the
 * account (perps + options), and taking the later one would pass stale data
 * off as fresh. Same definition as `accountsMeta`'s `syncedAt`, just narrowed
 * from "across accounts" to "single account".
 */
function accountSyncedAt(a: AccountRow): number | undefined {
  const ts = [a.perpsSyncedAt?.getTime(), a.optionsSyncedAt?.getTime()].filter(
    (t): t is number => t !== undefined,
  );
  // Neither synced → absent (never synced). If only one has synced, use that
  // one: an account bound only to Deribit (no perps) will never get a
  // perpsSyncedAt
  return ts.length ? Math.min(...ts) : undefined;
}

/**
 * Read local position snapshots (perps ∪ options) for all active accounts.
 *
 * **Only active accounts' snapshots are read**, for exactly the same reason
 * as `listLocalPerpPositions`: unbinding only sets the account status without
 * deleting snapshot rows, and unbound accounts no longer enter any sync —
 * reading everything by userId would leave unbound accounts' positions on the
 * panel forever.
 */
export async function listLocalPositions(
  userId: string,
): Promise<LocalPositionsResult> {
  const accounts = await findActiveAccounts(userId);
  if (accounts.length === 0) {
    return { rows: [], accounts: [], error: 'no_exchange_account' };
  }
  const ids = accounts.map((a) => a.id);
  /**
   * Both snapshot tables are **explicitly ordered**: each sync rebuilds them
   * wholesale per account via delete + insert, and without ORDER BY rows come
   * back in heap order, so every sync round reshuffles the rows on this page
   * — while users act by clicking on row positions (reasoning and values same
   * as the comment in listLocalPerpPositions, another read of the same
   * snapshot).
   */
  const [perps, options] = await Promise.all([
    db.query.perpPositions.findMany({
      where: and(
        eq(perpPositions.userId, userId),
        inArray(perpPositions.exchangeAccountId, ids),
      ),
      orderBy: (t, { asc }) => [
        asc(t.symbol),
        asc(t.side),
        asc(t.marginMode),
        asc(t.exchangeAccountId),
      ],
    }),
    db.query.optionPositions.findMany({
      where: inArray(optionPositions.exchangeAccountId, ids),
      orderBy: (t, { asc }) => [asc(t.symbol), asc(t.exchangeAccountId)],
    }),
  ]);

  const byId = new Map(accounts.map((a) => [a.id, a]));
  const rows: LocalPositionRow[] = [];
  /**
   * Protection legs are extracted before merging: only `perp_positions` has
   * this column, and once merged into one array the type is the union of both
   * tables, so it can't be read. Uses `?? undefined` rather than a truthiness
   * check — **an empty array is "read, and really no protection"**, exactly
   * the case that most needs showing, and a truthiness check would wrongly
   * downgrade it to "not read".
   */
  const merged = [
    ...perps.map((r) => ({ row: r, perpTpsl: r.tpsl ?? undefined })),
    ...options.map((r) => ({ row: r, perpTpsl: undefined })),
  ];
  // Platform-side protection legs (engine conditional orders): invisible to
  // exchange read-back, listed separately from perpTpsl
  const platformOf = perps.length
    ? await platformTpslByPosition(userId, ids)
    : undefined;
  // Protection legs carried by plan orders (audit M1): listed separately for
  // the same reason as platformTpsl — without this, a position row re-attached
  // natively would still report "未设止盈止损" (No TP/SL set), inviting a
  // second full set of stop-losses
  const planOf = perps.length
    ? await planTpslByPosition(userId, ids)
    : undefined;
  for (const { row: r, perpTpsl } of merged) {
    const account = byId.get(r.exchangeAccountId);
    // The query already filters by these ids, so not finding one is an
    // impossible branch; if it happens, drop the whole row rather than default
    // to simulated=false — that would show a demo position as live
    if (!account) continue;
    const syncedAt = accountSyncedAt(account);
    const pos = r.data as Position;
    const posKey = `${r.exchangeAccountId}:${pos.ref.symbol}:${pos.side}`;
    const platformTpsl =
      pos.ref.marketType === 'perp' ? platformOf?.get(posKey) : undefined;
    const planTpsl =
      pos.ref.marketType === 'perp'
        ? planLegsFor(planOf?.get(posKey), pos)
        : [];
    rows.push({
      accountId: account.id,
      exchange: account.exchange,
      // Snapshots are rebuilt wholesale per account every round, so rows can
      // only come from the account's **current** environment; the current
      // value is accurate
      simulated: account.simulated,
      ...(syncedAt !== undefined ? { syncedAt } : {}),
      position: pos,
      ...(perpTpsl !== undefined ? { perpTpsl } : {}),
      ...(platformTpsl?.length ? { platformTpsl } : {}),
      ...(planTpsl.length ? { planTpsl } : {}),
    });
  }

  return {
    rows,
    accounts: accounts.map((a) => {
      const syncedAt = accountSyncedAt(a);
      return {
        accountId: a.id,
        exchange: a.exchange,
        simulated: a.simulated,
        ...(syncedAt !== undefined ? { syncedAt } : {}),
        positions: rows.filter((r) => r.accountId === a.id).length,
      };
    }),
  };
}

/**
 * Output shape of `GET /exchange-accounts/positions` (grouped by account,
 * contract unchanged).
 *
 * Grouping is **more valuable, not less** after reading locally: it used to
 * distinguish "really no positions" from "an account couldn't be fetched";
 * now it also distinguishes "this account hasn't synced yet". The three states
 * are three entirely different texts in the UI; flattened, they'd all be an
 * empty list.
 */
export function toAccountPositions(
  result: LocalPositionsResult,
): AccountPositions[] {
  return result.accounts.map((a) => ({
    accountId: a.accountId,
    exchange: a.exchange,
    simulated: a.simulated,
    positions: result.rows
      .filter((r) => r.accountId === a.accountId)
      .map((r) => r.position),
    // Snapshot freshness is sent with the row: when a key goes invalid later,
    // the snapshot just keeps getting staler without erroring by itself; the
    // frontend can only judge "how old is this data" from it
    ...(a.syncedAt !== undefined ? { syncedAt: a.syncedAt } : {}),
    // Never synced = data hasn't arrived yet, not "no positions". Reuses the
    // existing equityErrorCode value set (`unavailable` = transient, may
    // resolve itself next poll) to avoid extending the contract; the frontend
    // shows "首次同步中" (First sync in progress) rather than the empty state
    ...(a.syncedAt === undefined ? { error: 'unavailable' as const } : {}),
  }));
}

/**
 * Start a background sync round when data is stale or never synced; the read
 * request itself doesn't wait for it.
 *
 * Same thing as `syncIfStale` in the two sync pipelines, except here it fires
 * for both product types: `/positions` is a cross-product view, and only
 * refreshing perps would leave option rows stuck at whenever the options page
 * was last opened. Each pipeline has its own Redis cooldown window and
 * in-process dedupe, so repeated calls won't exhaust upstream.
 */
export function syncAllIfStale(
  userId: string,
  /**
   * Which pipelines to refresh. Cross-product reads (position management page)
   * need both; single-product reads refresh only their own — hitting the
   * options private REST while the user browses perp history wastes upstream
   * quota.
   */
  scope: 'perp' | 'option' | 'both' = 'both',
  staleAfterMs = 20_000,
): void {
  const warn = (e: unknown) =>
    console.warn(
      `[positions] background sync failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  void (async () => {
    const accounts = await findActiveAccounts(userId);
    const now = Date.now();
    const perpStale = accounts.some(
      (a) =>
        a.perpsSyncedAt === null ||
        now - (a.perpsSyncedAt?.getTime() ?? 0) >= staleAfterMs,
    );
    const optionStale = accounts.some(
      (a) =>
        a.optionsSyncedAt === null ||
        now - (a.optionsSyncedAt?.getTime() ?? 0) >= staleAfterMs,
    );
    if (perpStale && scope !== 'option') {
      await syncAllPerpActivity(userId).catch(warn);
    }
    if (optionStale && scope !== 'perp') {
      await syncAllOptionActivity(userId).catch(warn);
    }
  })().catch(warn);
}
