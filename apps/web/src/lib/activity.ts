import type {
  ActivityFill,
  ActivityOrder,
  FillAttribution,
  MarketType,
} from '@hoko/schemas';
import {
  type QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import { type HistoryRange, rangeKey, rangeQuery } from '@/lib/history-range';
import { usePageSize } from '@/stores/ui';

/**
 * The **single frontend data layer** for the cross-product activity feed
 * (orders / order history / fill history / conditional orders).
 *
 * The position management page's four tabs, the perp trading page's bottom
 * panel and the option trading page's bottom panel all go through here,
 * differing only in `marketType`: absent = all, `'perp'` / `'option'` =
 * that product only.
 *
 * Why not three sets of hooks: before the rework `/perps/open-orders` and
 * `/options/open-orders` were two queries on the same table, so **the
 * option half never had order history or fill history** — not missing
 * data, just nobody writing it a second time. With one data layer reused in
 * three places, "the same order showing different statuses on two pages"
 * becomes structurally impossible.
 */

/**
 * In-flight lists follow market data and matching: 10s polling (same as the
 * panels before the rework)
 */
const LIVE_QUERY = {
  staleTime: 5_000,
  refetchInterval: 10_000,
  retry: false,
} as const;

/**
 * History lists **don't poll**: terminal rows never change again. Polling
 * would only refetch the first five pages together once the user reaches
 * page five.
 */
const HISTORY_QUERY = {
  staleTime: 30_000,
  retry: false,
} as const;

/**
 * Product goes in the queryKey: a different product is a different list,
 * and a shared cache would show the previous result on page one. `extra`
 * gathers the other dimensions where "changing it means a different list"
 * (attribution basis, page size).
 */
function keyOf(
  name: string,
  marketType?: MarketType,
  ...extra: (string | number | undefined)[]
) {
  return [
    'activity',
    name,
    marketType ?? 'all',
    ...extra.filter((v) => v !== undefined),
  ];
}

/**
 * In-flight orders. **Deliberately ignores the "page size" setting** and
 * always uses the server's default page (50).
 *
 * Three reasons, any one sufficient:
 * - in-flight orders are naturally bounded (exchanges cap resting orders
 *   per account), so they should fit on one screen anyway;
 * - this query also feeds the **resting-order dashed lines** on the
 *   candlestick chart (usePerpOpenOrders) and the option panel's
 *   fetch-everything (useOptionOpenOrders). With page one cut to 10, the
 *   current contract's orders might not be on page one at all — the dashed
 *   line would vanish from the chart with no hint anywhere on the page;
 * - the count on the tab badge is computed from fetched rows, so a smaller
 *   first page makes it systematically undercount.
 */
export function useActivityOpenOrders(marketType?: MarketType) {
  const q = useInfiniteQuery({
    queryKey: keyOf('open-orders', marketType),
    queryFn: async ({ signal, pageParam }) => {
      const res = await api.positions.orders.$get(
        {
          query: {
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(marketType ? { marketType } : {}),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('order-failed-load-orders'));
      return res.json();
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    ...LIVE_QUERY,
  });
  useRefetchPositionsWhenOrdersLeave(q.data?.pages);
  return q;
}

/**
 * Each product's "current positions" queryKey (same source as MARKET_KEYS in
 * lib/activity-sync)
 */
const POSITIONS_KEY_OF: Record<MarketType, string | undefined> = {
  perp: 'perp-positions',
  option: 'option-positions',
  spot: undefined,
};

/**
 * When the in-flight list **loses a row**, immediately refetch that
 * product's current positions.
 *
 * When a limit order fills, the server's single reconciliation round turns
 * the order row terminal and updates the position snapshot, both persisted
 * at the same moment; but the frontend has two independent polls (orders
 * 10s, positions 3s/10s) with random phase — the orders tick arrives first,
 * the positions tick may take up to another period, and the user sees a
 * screen of "order gone, position not there yet". A row leaving the
 * in-flight list (fill / cancel / reject) is exactly the signal "positions
 * may have changed"; using it to bring the positions tick forward is far
 * cheaper than speeding up position polling overall.
 *
 * Invalidate only, don't await: after invalidation react-query refetches
 * immediately (when there are observers), and the server's read endpoint
 * adds its own fast-path round. The product is decided by the **departing
 * row's** `ref.marketType`, so an option fill under the "全部" (All) tab
 * doesn't hit perp positions. Exported only for tests.
 */
export function useRefetchPositionsWhenOrdersLeave(
  pages:
    | readonly {
        orders: readonly Pick<ActivityOrder, 'clientOrderId' | 'ref'>[];
      }[]
    | undefined,
): void {
  const queryClient = useQueryClient();
  // Previous tick's clientOrderId → product; the first tick (including the
  // first after a queryKey change) only records, doesn't compare
  const seen = useRef<Map<string, MarketType> | undefined>(undefined);
  useEffect(() => {
    if (!pages) {
      seen.current = undefined;
      return;
    }
    const now = new Map<string, MarketType>();
    for (const page of pages) {
      for (const o of page.orders) now.set(o.clientOrderId, o.ref.marketType);
    }
    const prev = seen.current;
    seen.current = now;
    if (!prev) return;
    const markets = new Set<string>();
    for (const [id, market] of prev) {
      if (now.has(id)) continue;
      const key = POSITIONS_KEY_OF[market];
      if (key) markets.add(key);
    }
    for (const key of markets) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  }, [pages, queryClient]);
}

/**
 * Order history. `includeConditionals` merges **terminated conditional
 * orders** (plan orders rejected on trigger, ones not triggered before
 * contract expiry, ones the user cancelled) into the same timeline —
 * without it these rows are nowhere to be found in the UI: the managed list
 * filters out terminal statuses, and order history only queries orders.
 *
 * In the queryKey: on and off are two different lists.
 */
export function useActivityOrderHistory(
  marketType?: MarketType,
  opts?: {
    includeConditionals?: boolean;
    /** By creation time (the list's sort key) */
    range?: HistoryRange;
  },
) {
  const limit = usePageSize();
  const withCond = opts?.includeConditionals === true;
  const range = opts?.range ?? {};
  return useInfiniteQuery({
    queryKey: keyOf(
      'order-history',
      marketType,
      limit,
      withCond ? 'c' : undefined,
      rangeKey(range),
    ),
    queryFn: async ({ signal, pageParam }) => {
      const res = await api.positions.orders.history.$get(
        {
          query: {
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(marketType ? { marketType } : {}),
            ...(limit ? { limit: String(limit) } : {}),
            ...(withCond ? { includeConditionals: 'true' } : {}),
            ...rangeQuery(range),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('order-failed-load-order-history'));
      return res.json();
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    ...HISTORY_QUERY,
  });
}

/**
 * Fill history. `attribution` is **an attribution basis the user explicitly
 * chooses**, not an internal detail: `'hoko'` (default) shows only orders
 * placed through this platform, `'all'` adds orders the user placed in the
 * exchange app. It goes in the queryKey — the two bases are two lists, and
 * it determines the denominator of the page's stats.
 */
export function useActivityFills(
  marketType?: MarketType,
  attribution: FillAttribution = 'hoko',
  /** By fill time */
  range: HistoryRange = {},
) {
  const limit = usePageSize();
  return useInfiniteQuery({
    queryKey: keyOf('fills', marketType, attribution, limit, rangeKey(range)),
    queryFn: async ({ signal, pageParam }) => {
      const res = await api.positions.fills.$get(
        {
          query: {
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(marketType ? { marketType } : {}),
            attribution,
            ...(limit ? { limit: String(limit) } : {}),
            ...rangeQuery(range),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('order-failed-load-trade-history'));
      return res.json();
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    ...HISTORY_QUERY,
  });
}

/**
 * Conditional orders: **not paginated** (the server's two arrays are each
 * bounded; reasoning in lib/activity.ts). Output stays as two arrays, merged
 * only at render time in the frontend — the two sides have different cancel
 * entry points.
 */
export function useActivityTriggerOrders(
  marketType?: MarketType,
  opts?: { includeTerminated?: boolean },
) {
  const withTerminated = opts?.includeTerminated === true;
  return useQuery({
    queryKey: keyOf(
      'trigger-orders',
      marketType,
      withTerminated ? 'terminated' : undefined,
    ),
    queryFn: async ({ signal }) => {
      const res = await api.positions['trigger-orders'].$get(
        {
          query: {
            ...(marketType ? { marketType } : {}),
            ...(withTerminated ? { includeTerminated: 'true' } : {}),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('order-failed-load-conditional-orders'));
      return res.json();
    },
    ...LIVE_QUERY,
  });
}

/**
 * Conditional order query for the option side.
 *
 * The panel and **dialogs opened from the panel** must use the same variant:
 * `includeTerminated` is in the queryKey (on and off are two datasets), and
 * if each side wrote its own, opening a dialog would mean two 10s polls on
 * `/positions/trigger-orders` running independently. Consolidated into one
 * function, the variant can't diverge at call sites.
 */
export function useOptionTriggerOrders() {
  return useActivityTriggerOrders('option', { includeTerminated: true });
}

/**
 * Invalidates all activity feed caches after a successful order / cancel /
 * amend / close.
 *
 * Invalidates by the `['activity']` prefix wholesale rather than key by
 * key: one cancel changes both in-flight orders (one row fewer) and order
 * history (one row more), and missing either shows the user a
 * self-contradicting page. Same for the product dimension — an order
 * cancelled on the perp page should also vanish from "全部" (All) on the
 * position management page.
 */
export function invalidateActivity(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ['activity'] });
}

export type { ActivityFill, ActivityOrder, FillAttribution };
