import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { type ComponentType, type ReactNode, useEffect, useState } from 'react';
import { syncActivityAfterMutation } from '@/lib/activity-sync';
import { syncMarketsFor } from '@/lib/post-mutation-sync';
import { isReloadingForStaleChunk } from '@/lib/preload-error-reload';
import { providePrivyTokenSource } from '@/lib/privy-token';
import { queryClientDefaults } from '@/lib/query-defaults';
import { resolvePrivyAppId } from '@/lib/runtime-config';
import { captureError, trackEvent } from '@/lib/telemetry';
import {
  errorCodeOf,
  httpStatusOf,
  isExpectedFailure,
  mutationTelemetry,
  queryErrorThrottle,
  traceIdOf,
} from '@/lib/telemetry-policy';
import { orderHaptic } from '@/lib/trade-haptics';
import { haptic } from '@/platform';

/**
 * The three mutation moments → funnel events + error reporting. The decision
 * logic lives in lib/telemetry-policy.ts (testable there); this only adapts
 * react-query's callback signatures.
 */
const mutationEvents = mutationTelemetry({
  track: trackEvent,
  capture: captureError,
});

/**
 * Throttling for query failure reports (#334). Window of 60s: the market
 * data query runs every 2s and fails every round while offline, so without
 * throttling that's 30 per minute per endpoint, and with six or seven
 * queries on the perps page a single tunnel trip yields hundreds; sampled
 * per minute it's 1 per endpoint per minute, cutting two orders of magnitude
 * while still showing real outages as trends in PostHog.
 *
 * **Only queries are throttled, never mutations**: a mutation failure only
 * happens once per user click, so they never come in floods; and one missing
 * `*_failed` leaves the funnel permanently low (see the comments on
 * mutationTelemetry).
 */
const queryErrors = queryErrorThrottle({ windowMs: 60_000 });

// Explicit type annotation: the MutationCache callback below references
// queryClient itself (to invalidate caches once sync settles), and without
// it TS flags it as "referenced in its own initializer" and can't infer the
// type
const queryClient: QueryClient = new QueryClient({
  /**
   * react-query **swallows failures into its own state** (components read
   * `isError` to decide how to render); they neither reach window nor
   * ErrorBoundary — posthog-js autocapture is completely blind to them. Yet
   * this is exactly what most needs to be seen: query failure = the user sees
   * empty data or an error state; mutation failure = an order / cancel /
   * amend didn't go through. The two Cache-level callbacks are the only
   * unified exit (per-query onError would miss some, across dozens of
   * places).
   */
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (isExpectedFailure(error)) return;
      // queryKey is a string array we define ourselves (endpoint name +
      // params), containing no credentials; it's the only clue to "which
      // endpoint broke"
      const queryKey = JSON.stringify(query.queryKey);
      /**
       * The throttle key takes only **the first queryKey segment + the
       * rejection reason**, not the whole queryKey: the rest are variable
       * params like exchange / symbol / expiry, and including them would give
       * each contract its own window, so while offline the endpoint would
       * still produce dozens per minute — as if not throttled at all.
       */
      const admitted = queryErrors.admit(
        `${String(query.queryKey[0])}|${errorCodeOf(error) ?? ''}`,
      );
      if (!admitted) return;
      captureError(error, {
        source: 'react-query',
        kind: 'query',
        trace_id: traceIdOf(error),
        status: httpStatusOf(error),
        query_key: queryKey,
        // How many same-cause reports were suppressed in the previous window
        // (0 = none), so the magnitude isn't lost
        suppressed: admitted.suppressed,
      });
    },
  }),
  /**
   * Business events (funnel) and error reporting share this one exit, but
   * **with different criteria**: `*_failed` fires for every failure
   * (insufficient balance is a failure too, and the funnel wants it);
   * `$exception` fires only for real faults (see isExpectedFailure).
   *
   * The three moments map to the funnel's three steps: initiated → success /
   * failure. Only mutations that declare a mutationKey emit events; ones
   * outside the funnel, like marking notifications read or terms consent,
   * needn't declare one.
   */
  mutationCache: new MutationCache({
    onMutate: (_vars, m) => mutationEvents.onMutate(m.options.mutationKey),
    onSuccess: (_d, _v, _c, m) => {
      mutationEvents.onSuccess(m.options.mutationKey);
      // Any successful trading action → push a reconciliation round with the
      // exchange, then refresh open orders / positions. At the Cache level
      // for the same reason as reporting: per-mutation code would miss some,
      // and a missed one raises no error — that table just takes half a
      // minute to converge (criteria in lib/post-mutation-sync.ts)
      syncActivityAfterMutation(
        queryClient,
        syncMarketsFor(m.options.mutationKey),
      );
      // Order accepted: a success tap in the iOS / Android apps, nothing
      // elsewhere (criteria in lib/trade-haptics.ts)
      const tap = orderHaptic(m.options.mutationKey, { ok: true });
      if (tap) haptic(tap);
    },
    onError: (error, _v, _c, m) => {
      mutationEvents.onError(error, m.options.mutationKey);
      const tap = orderHaptic(m.options.mutationKey, { ok: false, error });
      if (tap) haptic(tap);
    },
  }),
  defaultOptions: queryClientDefaults,
});
const privyAppId = resolvePrivyAppId();

type PrivyBridgeComponent = ComponentType<{ appId: string }>;

/**
 * Lazy loading of Privy (#1117, reasoning in privy-bridge.tsx). The import
 * starts **at module evaluation**, not when Providers renders, let alone when
 * the user clicks login: this module evaluates along with main.tsx, so the
 * bridge download runs in parallel with the entry chunk's execution and the
 * first frame, and signed-in users wait no longer for `ready` than with a
 * static import (the signed-out login page never waits for it anyway,
 * #1115).
 *
 * A load failure (old chunk 404 after a release, blocked by the network) is
 * logged once and yields null: `ready` never arrives, and AuthGate times out
 * into the same screen as "Privy service unreachable", with the timeout
 * explanation and a reload entry; token callers get null immediately instead
 * of hanging until their own capped timeouts.
 */
const privyBridge: Promise<PrivyBridgeComponent | null> = privyAppId
  ? import('./privy-bridge')
      // Reading `m.PrivyBridge` stays in the same catch chain: when the #1116
      // preloadError handler decides to reload it calls preventDefault, so
      // `import()` resolves with undefined and only the property access throws
      .then((m) => m.PrivyBridge)
      .catch((error: unknown) => {
        // The page is reloading for a stale chunk and about to go away: don't
        // report (same rule as ErrorBoundary)
        if (!isReloadingForStaleChunk()) {
          captureError(error, { source: 'privy-bridge-import' });
        }
        providePrivyTokenSource(null);
        return null;
      })
  : Promise.resolve(null);

function LazyPrivyBridge({ appId }: { appId: string }) {
  // Not React.lazy + Suspense: a failed lazy import throws into render, and
  // without a boundary to catch it the whole app tree unmounts; here a
  // failure just mounts nothing, degradation described above
  const [Bridge, setBridge] = useState<PrivyBridgeComponent | null>(null);
  useEffect(() => {
    let alive = true;
    void privyBridge.then((c) => {
      if (alive && c) setBridge(() => c);
    });
    return () => {
      alive = false;
    };
  }, []);
  return Bridge ? <Bridge appId={appId} /> : null;
}

export function Providers({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      {children}
      {/* Skip Privy when no Privy App ID is configured (an empty appId
          makes it throw internally, causing a blank screen) */}
      {privyAppId ? <LazyPrivyBridge appId={privyAppId} /> : null}
    </QueryClientProvider>
  );
}
