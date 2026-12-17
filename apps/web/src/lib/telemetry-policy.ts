/**
 * Criteria for "what doesn't count as a fault" — the filtering rules for
 * frontend error reporting.
 *
 * A separate file rather than buried in providers.tsx: this rule decides what
 * is visible in PostHog, and quietly loosening (or tightening) it has no
 * symptom at all; you only find out when investigating a production issue
 * that a whole class of errors has zero entries, or is drowned in hundreds of
 * noise entries. It's here so tests can pin it down (see
 * tests/web-telemetry-policy.test.ts).
 */
import { sessionUnusable } from './auth';

/**
 * The HTTP status code with which the server explicitly says "this one was
 * rejected".
 *
 * 422 is the repo's order path's uniform code for **deterministic business
 * rejections**: insufficient balance, below minimum order size, inverse
 * contracts unsupported, Key lacks trade permission… These are normal outcomes
 * of user actions, not faults. They're already shown to the user as Chinese
 * copy; also sending them to Error tracking only drowns real faults — after a
 * few hundred "余额不足" (insufficient balance) a day, nobody looks at that
 * list seriously anymore.
 *
 * The criterion is `status` rather than an error-code allowlist: codes keep
 * being added (one per new reject reason), so an allowlist eventually misses
 * some; while "422 = deterministic rejection, 5xx = upstream/server fault" is
 * a boundary the order path fixed long ago (see isDeterministicPerpReject in
 * lib/perp-orders.ts). The 502 half is still reported — that's "the exchange
 * is in trouble".
 */
export const BUSINESS_REJECT_STATUS = 422;

/**
 * Whether this failure is "expected", i.e. should **not** go to Error
 * tracking.
 *
 * Three kinds:
 * - Session expired (401) — AuthGate sends the user back to the login page;
 *   a state transition, not an error;
 * - AbortError — cancellation triggered by switching pages / component
 *   unmount;
 * - Server 422 business rejections — see above.
 */
export function isExpectedFailure(error: unknown): boolean {
  // A deleted account (#2333) fails every authenticated request the same way
  if (sessionUnusable()) return true;
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof Error && error.name === 'AuthTokenUnavailableError') {
    return true;
  }
  // Duck typing rather than instanceof: several error classes carry status
  // (PerpRequestError / OrderError…), and importing each one would only make
  // this grow along with them
  const status = (error as { status?: unknown } | null)?.status;
  return status === BUSINESS_REJECT_STATUS;
}

/**
 * Get the trace id from an error object, used as the reported event's
 * `trace_id`.
 *
 * Duck typing, same as `isExpectedFailure`: several error classes carry a
 * traceId (PerpRequestError / OrderError…), and importing each one would only
 * make this grow along with them.
 *
 * The frontend event and the server one carry the same id, so searching by
 * `trace_id` in PostHog gives the full chain — before, there were only
 * service / distinct_id / timestamp; with one user clicking 50 times a day,
 * which frontend error matched which server exception simply couldn't be
 * matched under concurrency.
 */
export function traceIdOf(error: unknown): string | undefined {
  const id = (error as { traceId?: unknown } | null)?.traceId;
  return typeof id === 'string' && id ? id : undefined;
}

/**
 * Get the business event name prefix from mutationKey.
 *
 * Tracking goes through mutationKey rather than writing three track calls in
 * each of the 30+ mutations: the submitted/succeeded/failed moments are all
 * emitted by MutationCache (see providers.tsx), and each mutation only
 * declares its name. Written piecemeal, missing one `_failed` has no symptom
 * at all — that funnel step's drop-off rate is forever understated, and
 * nobody can tell.
 *
 * Convention: the key's first segment is `[object]`, event name =
 * `${object}_submitted|succeeded|failed`. Mutations without a mutationKey
 * (notification read, terms consent, etc.) produce no business events.
 */
export function mutationEventName(
  mutationKey: readonly unknown[] | undefined,
): string | undefined {
  const head = mutationKey?.[0];
  return typeof head === 'string' && head ? head : undefined;
}

/**
 * Error code attached to failure events. Business reject reasons
 * (insufficient balance, minimum order size) **still go into the funnel** —
 * "how many orders were blocked by balance" is exactly what the funnel must
 * answer; they just shouldn't go to Error tracking (see isExpectedFailure).
 * Two separate things; don't mix them.
 */
export function errorCodeOf(error: unknown): string | undefined {
  const e = error as { code?: unknown; name?: unknown } | null;
  if (typeof e?.code === 'string' && e.code) return e.code;
  return typeof e?.name === 'string' ? e.name : undefined;
}

/**
 * HTTP status code on the error object, used as the reported event's
 * `status` (#861).
 *
 * Duck typing, same as isExpectedFailure / traceIdOf. Why carry it separately:
 * the event's message is user-facing copy ("同步失败" (Sync failed)), and the
 * same sentence can hide a gateway 502, a reverse-proxy timeout 504, or a rate
 * limit 429 — in production one account once reported 300+ "同步失败" in a day
 * with zero server-side 5xx, and which kind it was couldn't be determined,
 * because the status code was only on the Response and never got into the
 * event.
 */
export function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Reporting outlet injected by the caller — so the decision logic below
 * needn't import posthog-js and stays testable
 */
export interface TelemetryEmitters {
  track: (event: string, props?: Record<string, unknown>) => void;
  capture: (error: unknown, props: Record<string, unknown>) => void;
}

/**
 * react-query mutation lifecycle → business events + error reports.
 *
 * A standalone function rather than written inside providers.tsx's
 * MutationCache: breakage here is **silent** — one missing `*_failed` and that
 * funnel step's drop-off rate is forever understated; wrongly blocking
 * business events behind `isExpectedFailure` zeroes out "how many were
 * blocked by insufficient balance". Neither raises an error, and nobody
 * notices. Emitters are injected so tests can use fakes (see
 * tests/web-mutation-telemetry.test.ts) without dragging posthog-js into the
 * test environment.
 */
export function mutationTelemetry(emit: TelemetryEmitters) {
  return {
    onMutate: (mutationKey: readonly unknown[] | undefined): void => {
      const name = mutationEventName(mutationKey);
      if (name) emit.track(`${name}_submitted`);
    },
    onSuccess: (mutationKey: readonly unknown[] | undefined): void => {
      const name = mutationEventName(mutationKey);
      if (name) emit.track(`${name}_succeeded`);
    },
    onError: (
      error: unknown,
      mutationKey: readonly unknown[] | undefined,
    ): void => {
      const name = mutationEventName(mutationKey);
      // Business events fire for **all** failures: insufficient balance is a
      // failure too, and the funnel needs it
      if (name) {
        emit.track(`${name}_failed`, {
          error_code: errorCodeOf(error),
          trace_id: traceIdOf(error),
        });
      }
      // Error reports only for real faults: 422 business rejections don't go
      // to Error tracking (two separate things; don't mix them)
      if (isExpectedFailure(error)) return;
      emit.capture(error, {
        source: 'react-query',
        kind: 'mutation',
        trace_id: traceIdOf(error),
        status: httpStatusOf(error),
        error_code: errorCodeOf(error),
        mutation_key: JSON.stringify(mutationKey ?? []),
      });
    },
  };
}

/**
 * Report throttling for query failures: the same "endpoint + reject reason" is
 * reported only once per window; after the window rolls over, one catch-up
 * report goes out carrying how many were suppressed meanwhile.
 *
 * ## Why it's needed (#334)
 *
 * After #330 switched site-wide `networkMode` to `'always'`, polling **no
 * longer stops** while offline, and every failed request logs a `$exception`
 * via `queryCache.onError`, while `isExpectedFailure` doesn't recognize
 * network-layer failures (`TypeError: Failed to fetch`). The contract page
 * has six or seven polling queries at once, the market one on a 2s cycle, so
 * a ten-minute tunnel ride can pile up hundreds of events with the same root
 * cause; posthog-js queues them into localStorage while offline and flushes
 * them all at once when back online.
 *
 * This path **wasn't introduced by #330** — with wifi connected but not
 * working, captive portals and the like, `navigator.onLine` was true anyway,
 * so queries kept sending, failing and reporting — #330 only folded the
 * "misreported offline" case in as well, amplifying it.
 *
 * ## Why not "report each key only once"
 *
 * That would suppress **real faults** too: a backend-wide 500 is also "the
 * same query_key failing over and over", and that's exactly when the **trend**
 * must be visible in PostHog (when it started, how long it lasted, how many
 * endpoints were involved). So it samples per window rather than
 * deduplicating: at least one entry per window keeps the trend; `suppressed`
 * carries the suppressed count so the magnitude isn't lost either.
 *
 * ## Why no timer for the catch-up report
 *
 * "Emit a summary as soon as the window ends" requires a timer, which may fire
 * after the page is already gone and needs cleanup. Instead it's **lazy**: the
 * next real failure after the window carries `suppressed` along. The cost is
 * that the count of the last partial window after recovery is lost —
 * irrelevant to the question "is it happening, roughly how much".
 *
 * The clock is injected for testability (don't sleep 60 seconds in a test).
 */
export function queryErrorThrottle(opts: {
  windowMs: number;
  now?: () => number;
}) {
  const now = opts.now ?? (() => Date.now());
  /** key → this window's start and the count suppressed during it */
  const windows = new Map<string, { openedAt: number; suppressed: number }>();
  return {
    /**
     * Whether to report this one. Returns `null` = suppress; otherwise the
     * extra fields to merge into the event properties.
     *
     * `key` is built by the caller (endpoint + reject reason) — **don't build
     * variable parameters into it**, otherwise each symbol gets its own window
     * and the throttling does nothing.
     */
    admit(key: string): { suppressed: number } | null {
      const at = now();
      const w = windows.get(key);
      if (w !== undefined && at - w.openedAt < opts.windowMs) {
        w.suppressed += 1;
        return null;
      }
      windows.set(key, { openedAt: at, suppressed: 0 });
      return { suppressed: w?.suppressed ?? 0 };
    },
  };
}
