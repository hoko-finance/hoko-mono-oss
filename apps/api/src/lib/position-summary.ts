import { schema } from '@hoko/db';
import { portfolioRisk } from '@hoko/position-risk';
import type {
  ExchangeId,
  PortfolioPositionRow,
  PortfolioRiskView,
  PositionLedgerView,
  PositionsSummaryResult,
} from '@hoko/schemas';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from './db';
import { amountString, decimalString, QTY_DP } from './decimal';
import { listLocalPositions, syncAllIfStale } from './portfolio-positions';

const { positionLots } = schema;

/**
 * Service layer for `GET /positions/summary`.
 *
 * Risk metrics are **computed once on the server** rather than sending raw
 * snapshots for the frontend to compute on its own: the same liquidation
 * distance check is already used in engine's alerts (`@hoko/position-risk`);
 * a third implementation would diverge sooner or later — and divergence shows
 * up as "the positions flagged red on the page aren't the ones in the push",
 * with no error at all.
 */

/**
 * Amount display definition: USD, two decimals (same as
 * portfolioSummary.totalUsd). `amountString`, not `decimalString`: a
 * sub-cent positive amount (+0.003 USD unrealized) is a value to show as 0,
 * not an error that 500s the whole summary
 */
const usd = (n: number) => amountString(n, 2);

/**
 * Quantity: an accumulated value, stringified at quantity-class precision
 * (same as lot ledger persistence, #399)
 */
const qty = (n: number) => decimalString(n, QTY_DP);

/**
 * Lot ledger composition per account, gathered into one table by
 * `(accountId, symbol, side)`.
 *
 * One query rather than per position: `/positions` is a cross-account,
 * cross-product view; per-row queries would make a user with 50 positions
 * cost 50 round trips.
 */
async function loadLedgers(
  accountIds: string[],
): Promise<Map<string, PositionLedgerView>> {
  const out = new Map<string, PositionLedgerView>();
  if (accountIds.length === 0) return out;
  const rows = await db
    .select()
    .from(positionLots)
    .where(
      and(
        inArray(positionLots.exchangeAccountId, accountIds),
        gt(sql`${positionLots.remainingQty}::numeric`, 0),
      ),
    )
    .orderBy(positionLots.openedAt, positionLots.id);

  for (const r of rows) {
    const key = `${r.exchangeAccountId}:${r.symbol}:${r.side}`;
    const slot = out.get(key) ?? { knownQty: '0', foreignQty: '0', lots: [] };
    const remaining = Number(r.remainingQty) || 0;
    if (r.source === 'genesis') {
      slot.foreignQty = qty(Number(slot.foreignQty) + remaining);
    } else {
      slot.knownQty = qty(Number(slot.knownQty) + remaining);
    }
    slot.lots.push({
      id: r.id,
      source: r.source,
      remainingQty: r.remainingQty,
      ...(r.entryPrice !== null ? { entryPrice: r.entryPrice } : {}),
      openedAt: r.openedAt.getTime(),
      ...(r.orderId !== null ? { localOrderId: r.orderId } : {}),
      ...(r.templateId !== null ? { templateId: r.templateId } : {}),
    });
    out.set(key, slot);
  }
  return out;
}

function toRiskView(
  risk: ReturnType<typeof portfolioRisk>['rows'][number],
): PortfolioPositionRow['risk'] {
  return {
    ...(risk.notionalUsd !== undefined
      ? { notionalUsd: usd(risk.notionalUsd) }
      : {}),
    ...(risk.marginUsedUsd !== undefined
      ? { marginUsedUsd: usd(risk.marginUsedUsd) }
      : {}),
    ...(risk.effectiveLeverage !== undefined
      ? { effectiveLeverage: risk.effectiveLeverage }
      : {}),
    ...(risk.liquidationDistancePct !== undefined
      ? { liquidationDistancePct: risk.liquidationDistancePct }
      : {}),
    ...(risk.liquidationBucketPct !== undefined
      ? { liquidationBucketPct: risk.liquidationBucketPct }
      : {}),
    ...(risk.liquidationBufferUsedPct !== undefined
      ? { liquidationBufferUsedPct: risk.liquidationBufferUsedPct }
      : {}),
    ...(risk.unrealizedPnlUsd !== undefined
      ? { unrealizedPnlUsd: usd(risk.unrealizedPnlUsd) }
      : {}),
    usdMeasurable: risk.usdMeasurable,
  };
}

function toTotalsView(t: ReturnType<typeof portfolioRisk>): PortfolioRiskView {
  return {
    unrealizedPnlUsd: usd(t.unrealizedPnlUsd),
    countedPositions: t.countedPositions,
    uncountedPositions: t.uncountedPositions,
    simulatedPositions: t.simulatedPositions,
    notionalUsd: usd(t.notionalUsd),
    notionalUncounted: t.notionalUncounted,
    marginUsedUsd: usd(t.marginUsedUsd),
    ...(t.grossLeverage !== undefined
      ? { grossLeverage: t.grossLeverage }
      : {}),
    concentration: t.concentration.map((c) => ({
      asset: c.asset,
      notionalUsd: usd(c.notionalUsd),
      sharePct: c.sharePct,
      positions: c.positions,
    })),
    ...(t.topAssetSharePct !== undefined
      ? { topAssetSharePct: t.topAssetSharePct }
      : {}),
  };
}

export interface PositionsSummaryOpts {
  /**
   * Total account equity (USD): the gross-leverage denominator, undefined
   * when unavailable
   */
  equityUsd?: number;
  /**
   * Only this exchange's accounts (the agent API's filter, #2183). Applied
   * before the totals, so they describe the rows returned. Don't pass
   * `equityUsd` along with it: equity is the all-accounts total, and gross
   * leverage over a one-exchange numerator would read as that exchange's
   */
  exchange?: ExchangeId;
}

export async function getPositionsSummary(
  userId: string,
  opts: PositionsSummaryOpts,
): Promise<PositionsSummaryResult> {
  const all = await listLocalPositions(userId);
  // Stale / never synced data triggers a background round; the read request
  // itself doesn't wait for it
  syncAllIfStale(userId);
  const local = opts.exchange
    ? {
        ...all,
        rows: all.rows.filter((r) => r.exchange === opts.exchange),
        accounts: all.accounts.filter((a) => a.exchange === opts.exchange),
      }
    : all;

  if (local.error) {
    return {
      positions: [],
      totals: toTotalsView(portfolioRisk([])),
      accounts: [],
      error: local.error,
    };
  }

  const totals = portfolioRisk(
    local.rows.map((r) => ({ position: r.position, simulated: r.simulated })),
    ...(opts.equityUsd !== undefined ? [{ equityUsd: opts.equityUsd }] : []),
  );
  const ledgers = await loadLedgers(local.accounts.map((a) => a.accountId));

  /**
   * The ledger dimension is (account, symbol, side), without marginMode; for
   * cross and isolated rows of the same contract and side (`perp_positions`'s
   * unique key includes margin_mode, so this is a legal state) the lookup
   * returns **the same cross-mode union** — attached to either row, knownQty
   * would exceed that row's quantity. When both modes coexist, hiding batch
   * details for those rows is more honest than showing a wrong breakdown.
   */
  const ledgerKeyCounts = new Map<string, number>();
  for (const r of local.rows) {
    const k = `${r.accountId}:${r.position.ref.symbol}:${r.position.side}`;
    ledgerKeyCounts.set(k, (ledgerKeyCounts.get(k) ?? 0) + 1);
  }

  const positions: PortfolioPositionRow[] = local.rows.map((r, i) => {
    const ledgerKey = `${r.accountId}:${r.position.ref.symbol}:${r.position.side}`;
    const ledger =
      (ledgerKeyCounts.get(ledgerKey) ?? 0) > 1
        ? undefined
        : ledgers.get(ledgerKey);
    return {
      // Stable row key: the snapshot row id changes every sync, so keying by it
      // would remount the whole list every 20 seconds. marginMode must be
      // included: same-side dual-mode is two rows, and a three-part key would
      // collide React keys
      key: `${ledgerKey}${r.position.marginMode ? `:${r.position.marginMode}` : ''}`,
      accountId: r.accountId,
      exchange: r.exchange,
      simulated: r.simulated,
      ...(r.syncedAt !== undefined ? { syncedAt: r.syncedAt } : {}),
      position: r.position,
      risk: toRiskView(
        totals.rows[i] as ReturnType<typeof portfolioRisk>['rows'][number],
      ),
      // When the ledger hasn't started, **omit** it rather than an all-zero
      // object: 0 means "not a single batch = the whole position is of unknown
      // origin", completely different from "the ledger is still being built"
      ...(ledger ? { ledger } : {}),
      // Pass the three states through as is. What actually swallows an empty
      // array is **the reading layer** (`?? undefined` vs `?.length`, see
      // portfolio-positions) — here `[]` is itself truthy, so a truthiness
      // check wouldn't be wrong either; `!== undefined` just spells out that
      // "only absent is absent"
      ...(r.perpTpsl !== undefined ? { perpTpsl: r.perpTpsl } : {}),
      ...(r.platformTpsl?.length ? { platformTpsl: r.platformTpsl } : {}),
    };
  });

  return {
    positions,
    totals: toTotalsView(totals),
    ...(opts.equityUsd !== undefined ? { equityUsd: usd(opts.equityUsd) } : {}),
    accounts: local.accounts,
  };
}

/**
 * Total account equity (USD): the latest `equity_snapshots` row, omitted if
 * unavailable.
 *
 * **Deliberately not fetching equity live from exchanges here**: `/positions`
 * is meant to be "a cross-product view answered with one SQL query"; hanging
 * N private requests with 8-second timeouts on it for one denominator (gross
 * leverage) would add back exactly the serial chain Phase 0 just removed.
 *
 * ⚠️ This row is the equity at **the day's first fully successful** moment;
 * the day-rollover task writes it and never rewrites it
 * (`writeDailySnapshot`'s `onConflictDoNothing`) — while the numerator
 * (notional exposure) is the position snapshot refetched every 20 seconds, so
 * the two can differ by up to 24 hours. So it's only a **fallback**: the page
 * builds a live denominator from the already-polling `usePortfolio()`,
 * falling back to this value only when that can't be built, and labels the
 * card as using the snapshot (see web's `lib/positions.ts` →
 * `grossLeverage`). Before changing the definition here, check that side;
 * both sides' "live only, exclude on fetch failure" must move in lockstep.
 */
export async function latestEquityUsd(
  userId: string,
): Promise<number | undefined> {
  const [row] = await db
    .select({ equityUsd: schema.equitySnapshots.equityUsd })
    .from(schema.equitySnapshots)
    .where(
      and(
        eq(schema.equitySnapshots.userId, userId),
        // Incomplete rows (some account failed to fetch) aren't fit as a
        // denominator: understated equity inflates leverage across the board.
        // New writes already reject incomplete rounds at the source; this only
        // guards legacy rows
        sql`${schema.equitySnapshots.incompleteAccounts}::numeric = 0`,
      ),
    )
    .orderBy(sql`${schema.equitySnapshots.day} desc`)
    .limit(1);
  const n = Number(row?.equityUsd ?? '');
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
