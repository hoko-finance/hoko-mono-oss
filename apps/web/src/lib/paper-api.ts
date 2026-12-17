import type { PaperAppType } from '@hoko/api';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { hc } from 'hono/client';
import { useMemo } from 'react';
import { apiFetch, queryInit } from '@/lib/api';
import { apiBaseUrl } from '@/lib/api-origin';
import { resolveTimeZone } from '@/lib/display-time';
import { useDisplayTimeZoneChoice } from '@/stores/display-prefs';

/**
 * `/paper/*` on the paper api (#1899): mounted only with `HOKO_PAPER=1`, so
 * these are called only on the paper host (lib/paper-mode.ts). The routes
 * sit outside the main `AppType` chain (like the hosted ones), so they get
 * their own client typed by `PaperAppType`, on the same apiFetch — auth,
 * trace id and the 401 retry stay defined once.
 */
export const paperApi = hc<PaperAppType>(apiBaseUrl(), { fetch: apiFetch });

/** Thrown by ensure on a 409: the account cap left no room for the rows */
export class PaperAccountLimitError extends Error {
  constructor() {
    super('account_limit');
  }
}

export const PAPER_ENSURE_KEY = ['paper-ensure'] as const;
export const PAPER_STATUS_KEY = ['paper-status'] as const;

/**
 * `POST /paper/ensure` as a query, not a mutation: it's idempotent and the
 * app needs its *result* (accounts exist) before anything account-level
 * mounts — a query gives the gate pending / error / retry for free, and
 * `staleTime: Infinity` keeps it to one call per page load. Until the first
 * call a new user has no account rows, and every account read would answer
 * `no_exchange_account` (#1909).
 */
export function usePaperEnsure() {
  return useQuery({
    queryKey: PAPER_ENSURE_KEY,
    queryFn: async ({ signal }) => {
      const res = await paperApi.paper.ensure.$post(
        undefined,
        queryInit(signal, 15_000),
      );
      // Widened: the typed client knows only the declared 200 / 409, but a
      // proxy or a crash answers with anything
      const status: number = res.status;
      if (status === 409) throw new PaperAccountLimitError();
      if (!res.ok) throw new Error(`paper_ensure_${status}`);
      return res.json();
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: (count, err) =>
      !(err instanceof PaperAccountLimitError) && count < 2,
  });
}

/** `GET /paper/status`: wallet balance / equity / available / epoch */
export function usePaperStatus() {
  return useQuery({
    queryKey: PAPER_STATUS_KEY,
    queryFn: async ({ signal }) => {
      const res = await paperApi.paper.status.$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok) throw new Error(`paper_status_${res.status}`);
      return res.json();
    },
    // Equity moves with the marks; the banner is a glance, not a ticker
    refetchInterval: 15_000,
  });
}

export type PaperStatus = NonNullable<
  ReturnType<typeof usePaperStatus>['data']
>;

/**
 * `POST /paper/reset`. No retry, no timeout (trading-mutation convention:
 * a reset half-abandoned client side still runs server side). On success
 * every query except ensure is invalidated: the reset rewrote balances,
 * positions, orders, fills and the review history across both paper
 * accounts, and listing the keys one by one would miss the next panel that
 * reads account data under a new key.
 */
export function usePaperReset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await paperApi.paper.reset.$post();
      if (!res.ok) throw new Error(`paper_reset_${res.status}`);
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.setQueryData(PAPER_STATUS_KEY, data.status);
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] !== PAPER_ENSURE_KEY[0],
      });
    },
  });
}

export const PAPER_ANALYTICS_KEY = 'paper-analytics';

/**
 * `GET /paper/analytics?epoch=` (#1902): one round's analysis plus the list
 * of rounds. `epoch` undefined = the current round (the server's default),
 * keyed apart from an explicit number so the default view follows a reset
 * (the reset invalidates every key but ensure) instead of pinning the round
 * that was current when the page loaded.
 */
export function usePaperAnalytics(epoch: number | undefined) {
  // The daily drawdown cuts days in the display zone (#1877), so the zone
  // is part of the key: changing it in settings refetches instead of
  // showing a "worst day" cut at the old midnight
  const tz = resolveTimeZone(useDisplayTimeZoneChoice());
  return useQuery({
    queryKey: [PAPER_ANALYTICS_KEY, epoch ?? 'current', tz] as const,
    queryFn: async ({ signal }) => {
      const res = await paperApi.paper.analytics.$get(
        {
          query: epoch === undefined ? { tz } : { epoch: String(epoch), tz },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(`paper_analytics_${res.status}`);
      return res.json();
    },
    // A past round never changes; the current one moves with fills and
    // marks, but this is a review page, not a ticker
    staleTime: epoch === undefined ? 30_000 : Number.POSITIVE_INFINITY,
    // Switching rounds keeps the last one on screen until the next arrives
    // (the round selector lives in the response's epoch list)
    placeholderData: keepPreviousData,
  });
}

export type PaperAnalyticsResponse = NonNullable<
  ReturnType<typeof usePaperAnalytics>['data']
>;

const NO_BOUNDARIES: readonly number[] = [];

/**
 * When each past round ended (= the next reset), for the review tab: a
 * position whose life spans one of these was voided by that reset, not
 * closed by a trade (#1909 / #1902). Shares the analytics query of the
 * current round, so the review and analysis tabs fetch it once.
 */
export function usePaperResetBoundaries(): readonly number[] {
  const q = usePaperAnalytics(undefined);
  const epochs = q.data?.epochs;
  return useMemo(
    () =>
      epochs
        ? epochs.flatMap((e) => (e.endedAt === null ? [] : [e.endedAt]))
        : NO_BOUNDARIES,
    [epochs],
  );
}

/** The live host's stand-in: no resets, no fetch. */
export function useNoResetBoundaries(): readonly number[] {
  return NO_BOUNDARIES;
}
