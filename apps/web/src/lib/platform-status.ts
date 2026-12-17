import { useQuery } from '@tanstack/react-query';
import { api, queryInit } from '@/lib/api';
import { type MonitorIndicator, monitorIndicator } from '@/lib/monitor-status';

/**
 * GET /platform/status for the desktop status bar (#1856).
 *
 * 30s polling: engine's liveness key lives 30s and the api caches 5s, so a
 * dead monitor turns red within about a minute. Faster gains little (the
 * key's TTL bounds it) and multiplies requests by every open tab.
 * Background tabs don't poll (`refetchIntervalInBackground: false`, the
 * default spelled out); refetch on focus catches up when the user returns.
 * `networkMode` stays the site-wide 'always' (providers.tsx): a failed poll
 * must surface as `isError` → "unknown", not freeze an old "ok".
 */
const POLL_MS = 30_000;

export const PLATFORM_STATUS_KEY = ['platform-status'] as const;

export function usePlatformStatus() {
  return useQuery({
    queryKey: PLATFORM_STATUS_KEY,
    queryFn: async ({ signal }) => {
      // Short timeout: the endpoint answers from a cache or gives up on Redis
      // within 1.5s; a request hanging longer is the api being unreachable
      const res = await api.platform.status.$get(
        undefined,
        queryInit(signal, 5_000),
      );
      if (!res.ok) throw new Error(`platform status: http ${res.status}`);
      return res.json();
    },
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
    // One retry, not three: the next poll is 30s away anyway, and showing
    // "unknown" sooner is more honest than a long spinner on a status dot
    retry: 1,
  });
}

/** The status bar indicator: tone, words and tooltip, ready to render */
export function useMonitorIndicator(): MonitorIndicator {
  const q = usePlatformStatus();
  return monitorIndicator({ data: q.data, isError: q.isError });
}
