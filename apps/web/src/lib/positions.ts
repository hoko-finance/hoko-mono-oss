import type {
  PortfolioPositionRow,
  PositionCloseRow,
  PositionHistoryRow,
  PositionHistoryStats,
} from '@hoko/schemas';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { joinSep, t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import { type HistoryRange, rangeKey, rangeQuery } from '@/lib/history-range';
import { usePageSize } from '@/stores/ui';

/**
 * Frontend data layer of the position management page (`/positions`).
 *
 * Covers only **positions and review**; orders / order history / fill
 * history / conditional orders live in `lib/activity.ts`, the fetching layer
 * shared by three pages (position management, perp, options), filtered by
 * `marketType`.
 *
 * Why this one isn't merged into it: positions and review are read sources
 * **unique to this page** (derived risk from `/positions/summary`, lot
 * aggregation from `position_lot_closes`); the two trade pages never read
 * them.
 *
 * Risk metrics always come from the server-computed `risk` field; **the
 * frontend doesn't compute them again**: the same liquidation-distance
 * criterion is already used in the engine's alerts (`@hoko/position-risk`),
 * and a third implementation diverging shows up as "the positions flagged red
 * on the page aren't the ones pushed", without any error.
 */

/**
 * Unrealized PnL of positions moves with the market, so refresh more often
 * than total assets. A different queryKey from the workbench's `usePositions`
 * (`/exchange-accounts/positions`): that one is the old flattened contract,
 * this one carries derived risk and lot composition; the shapes differ, and
 * sharing would overwrite each other's cache.
 */
const SUMMARY_QUERY = {
  staleTime: 10_000,
  refetchInterval: 20_000,
  retry: false,
} as const;

/**
 * The review list **doesn't poll**: close aggregation is an append-only
 * ledger and rows never change once written. Polling it would only refetch
 * the first five pages together when the user reaches page five (same rule as
 * the perp history tab).
 */
const HISTORY_QUERY = {
  staleTime: 30_000,
  retry: false,
} as const;

export function usePositionsSummary() {
  return useQuery({
    queryKey: ['positions-summary'],
    queryFn: async ({ signal }) => {
      const res = await api.positions.summary.$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('exchange-failed-load-positions'));
      return res.json();
    },
    ...SUMMARY_QUERY,
  });
}

export interface PositionHistoryFilter {
  marketType?: 'perp' | 'option' | 'spot';
  symbol?: string;
  /** By last close time; the first page's stats follow it */
  range?: HistoryRange;
}

export function usePositionHistory(filter: PositionHistoryFilter = {}) {
  // Page size is a global setting (see lib/page-size.ts), not passed by the
  // caller: three pages read the same data, and passing it separately would
  // split one query into several caches
  const limit = usePageSize();
  const rk = filter.range ? rangeKey(filter.range) : undefined;
  return useInfiniteQuery({
    // Filters go into the queryKey: changing filters means a different list,
    // and a shared cache would show the previous filter's results on page one.
    // **Same for page size**: the cursor counts rows, so continuing from the
    // old cursor after changing the size leaves the rows in between forever
    // unreachable
    queryKey: [
      'positions-history',
      filter.marketType ?? '',
      filter.symbol ?? '',
      limit,
      // Only when set: the summary card reads the unranged list under the
      // same key as the review tab's "全部" (All)
      ...(rk ? [rk] : []),
    ],
    queryFn: async ({ signal, pageParam }) => {
      const res = await api.positions.history.$get(
        {
          query: {
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(filter.marketType ? { marketType: filter.marketType } : {}),
            ...(filter.symbol ? { symbol: filter.symbol } : {}),
            ...(filter.range ? rangeQuery(filter.range) : {}),
            limit: String(limit),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('positions-failed-load-closed-trades'));
      return res.json();
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    ...HISTORY_QUERY,
  });
}

/**
 * Criteria for the three-state empty state (**must be distinguishable**,
 * otherwise "not synced yet" gets shown as "没有持仓" (no positions) — the
 * latter is an assertion, and if wrong users think their position was
 * closed).
 *
 * - `loading`     — request in flight;
 * - `failed`      — request failed, no data at all;
 * - `syncing`     — some account has never synced successfully (`syncedAt`
 *                   absent);
 * - `unbound`     — no active account at all;
 * - `empty`       — synced successfully and really no positions;
 * - `ready`       — there are rows to show.
 */
export type PositionsState =
  | 'loading'
  | 'failed'
  | 'syncing'
  | 'unbound'
  | 'empty'
  | 'ready';

export function positionsState(args: {
  isPending: boolean;
  isError: boolean;
  data:
    | {
        positions: unknown[];
        accounts: { syncedAt?: number }[];
        error?: string;
      }
    | undefined;
}): PositionsState {
  if (args.isPending) return 'loading';
  if (args.isError || !args.data) return 'failed';
  if (args.data.error === 'no_exchange_account') return 'unbound';
  if (args.data.positions.length > 0) return 'ready';
  // With rows, no more "同步中" (syncing): the data is in, even if some account
  // hasn't synced yet. Only when there's **not a single row** do "not synced
  // yet" and "really no positions" need telling apart
  if (args.data.accounts.some((a) => a.syncedAt === undefined)) {
    return 'syncing';
  }
  return 'empty';
}

// The two sorts are **pure criteria**, in their own module so root tests/ can
// lock them down (same as grossLeverage). "按风险" (By risk) sorts by margin
// buffer consumption descending, same source as riskTone's coloring — it once
// sorted by liquidation distance ascending, giving the opposite conclusion to
// the coloring on the same table; see the comment in position-sort.ts
export {
  type PositionSort,
  sortByLiquidationRisk,
  sortByPnlImpact,
  sortPositions,
} from './position-sort';

/**
 * The "另有 …" (Plus …) line under the unrealized PnL total (assets page
 * summary card and the dashboard's unrealized PnL figure).
 *
 * The two kinds of exclusion are **independent** and can happen together:
 * - `uncountedPositions` — live, but the exchange gave no USD conversion
 *   (coin-margined options);
 * - `simulatedPositions` — demo trading, filtered out by environment (stats
 *   count live only).
 * It was first written as a three-way choice, which reported only one kind
 * when both happened, leaving users staring at a total short of their own
 * mental math with no explanation. Returning undefined = truly nothing was
 * excluded.
 */
export function excludedNote(
  totals:
    | { uncountedPositions: number; simulatedPositions: number }
    | undefined,
): string | undefined {
  if (!totals) return undefined;
  const parts = [
    totals.uncountedPositions > 0
      ? t('positions-uncountedpositions-not-converted-usd', {
          uncountedPositions: totals.uncountedPositions,
        })
      : null,
    totals.simulatedPositions > 0
      ? t('positions-simulatedpositions-demo', {
          simulatedPositions: totals.simulatedPositions,
        })
      : null,
  ].filter((v): v is string => v !== null);
  return parts.length
    ? t('positions-v0-not-included', { v0: parts.join(joinSep()) })
    : undefined;
}

/**
 * Criterion for the "另有 N 笔无法归因" (N more unattributable) copy in review
 * stats (the whole row isn't rendered at 0)
 */
export function unattributedNote(
  stats: PositionHistoryStats | undefined,
): string | null {
  if (!stats || stats.unattributed === 0) return null;
  return t('positions-unattributed-more-positions-not-in-win-rate', {
    unattributed: stats.unattributed,
  });
}

// Total-leverage denominator composition is a **pure criterion**, in its own
// module so root tests/ can lock it down (they can't resolve the `@/` alias,
// and this file's react-query / api dependencies can't go there)
export { grossLeverage, type LeverageBasis } from './portfolio-leverage';

export type {
  PortfolioPositionRow,
  PositionCloseRow,
  PositionHistoryRow,
  PositionHistoryStats,
};
