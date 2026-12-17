import {
  onlineManager,
  type QueryClient,
  useQueryClient,
} from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { marketWs } from '@/hooks/use-market-ws';
import { t } from '@/i18n';
import { createNetworkPresence } from '@/lib/network-presence';
import { watchNativeNetwork } from '@/platform';

/**
 * Back online in the iOS / Android apps (#2340): bring the screen back to
 * life without the user pulling to refresh (there is no pull-to-refresh,
 * and no reload button in an app).
 *
 * - The socket skips the rest of its backoff (which grew towards 30s while
 *   every attempt failed offline) and reconnects now.
 * - Queries: `onlineManager.setOnline(true)` (done by the caller as the
 *   status arrives) already refetches the stale ones — react-query's own
 *   reconnect path. Queries that failed offline but whose last good data is
 *   still "fresh" are skipped by that path and would sit on their error
 *   until the next poll, so those are refetched here.
 */
export function recoverAfterReconnect(
  queryClient: QueryClient,
  ws: Pick<typeof marketWs, 'reconnectNow'> = marketWs,
): void {
  ws.reconnectNow();
  void queryClient.refetchQueries({
    type: 'active',
    predicate: (q) => q.state.status === 'error',
  });
}

/**
 * The offline banner of the iOS / Android apps (#2340); renders nothing in a
 * browser or the desktop app (`watchNativeNetwork` is null there — a
 * browser has the per-section load errors, whose top bar already names an
 * offline device as the likely cause).
 *
 * Driven by the device's own connection state, for presentation and
 * recovery only: no request is held back while it shows (apps/web
 * AGENTS.md, Issue #330). When to show / recover is `lib/network-presence`.
 *
 * The same reading also feeds react-query's `onlineManager`, which in an app
 * otherwise follows WebKit's `online` / `offline` events: it is what
 * `PageLoadAlert` reads to explain failures, and its offline → online edge
 * is react-query's refetch-on-reconnect.
 */
export function NativeOfflineBanner({
  graceMs,
}: {
  /** Tests only: the grace before the banner shows */
  graceMs?: number;
} = {}) {
  const queryClient = useQueryClient();
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    const presence = createNetworkPresence({
      onRecover: () => recoverAfterReconnect(queryClient),
      ...(graceMs === undefined ? {} : { graceMs }),
      schedule: (fn, ms) => setTimeout(fn, ms),
      cancel: (h) => clearTimeout(h),
    });
    const off = presence.subscribe(() => setOffline(presence.offline()));
    const stop = watchNativeNetwork((connected) => {
      onlineManager.setOnline(connected);
      presence.update(connected);
    });
    return () => {
      stop?.();
      off();
      presence.dispose();
    };
  }, [queryClient, graceMs]);

  if (!offline) return null;
  return (
    <div
      role='status'
      className='fixed inset-x-0 top-0 z-100 flex items-center justify-center gap-2 border-warning/40 border-b bg-card px-4 pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2 font-medium text-[13px] text-warning shadow-md'
    >
      <WifiOff size={15} className='shrink-0' />
      <span>{t('shell-offline-reconnect-automatically')}</span>
    </div>
  );
}
