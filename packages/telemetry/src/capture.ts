/**
 * Explicit reporting entry point. The console hook (install.ts) also funnels
 * here, so redaction, throttling and property definitions exist only once.
 */
import { telemetryClient } from './client';
import { type TelemetryService, telemetryConfig } from './config';
import { scrubTokens } from './redact';
import { markErrorReported } from './reported';
import { fingerprintMessage, shouldSend } from './throttle';

export interface ErrorContext {
  /**
   * Module identifier, matching the `[xxx]` prefix in logs; PostHog groups by
   * it
   */
  source?: string;
  /** error = someone needs to look; warning = noted, action optional */
  level?: 'error' | 'warning';
  /**
   * Privy DID. Included when logged in, so frontend and backend can stitch
   * one person's incident together
   */
  userId?: string;
  /**
   * Exchange account (exchange_accounts.id). Not part of the fingerprint; it
   * only decides "an account's first occurrence of this error is always
   * reported" (see shouldSend in throttle.ts). Usually injected by the host
   * via the context provider; call sites needn't pass it
   */
  account_id?: string;
  /**
   * Other structured context (redacted), e.g. method / path / task / symbol
   */
  [key: string]: unknown;
}

/**
 * Which host this process is. Written by installErrorTelemetry; falls back to
 * 'api' when not installed
 */
let service: TelemetryService = 'api';

/**
 * Ambient context provider: asked "which request is being handled right now"
 * on every report.
 *
 * Why a callback rather than an extra captureError parameter: this module's
 * main entry point is the console hook, and `console.error` is called from
 * deep inside perp-order.ts, where **no request context is available** —
 * passing it would mean adding a parameter to each of 210 log sites, i.e.
 * back to "fix every call site". The host attaches the trace id to the
 * current async context with AsyncLocalStorage, and this just reads it; call
 * sites don't change at all.
 *
 * This package doesn't care how the host implements it (api uses ALS, engine
 * may later set it per work item); it only knows this callback.
 */
type ContextProvider = () => Record<string, unknown> | undefined;

let contextProvider: ContextProvider | undefined;

export function setTelemetryContextProvider(fn: ContextProvider): void {
  contextProvider = fn;
}

export function setTelemetryService(next: TelemetryService): void {
  service = next;
}

/**
 * Properties stamped on every event of this process (installErrorTelemetry's
 * `properties`), e.g. `paper: true` on the paper deployment (#1899). Spread
 * **under** the call's own properties and the fixed ones (service,
 * environment): a process-wide tag must never overwrite what a call site
 * says about its own event.
 */
let processProperties: Record<string, unknown> = {};

export function setTelemetryProcessProperties(
  next: Record<string, unknown>,
): void {
  processProperties = { ...next };
}

export function currentTelemetryService(): TelemetryService {
  return service;
}

function describe(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name || 'Error', message: error.message };
  }
  if (typeof error === 'string') return { name: 'Error', message: error };
  try {
    return { name: 'Error', message: JSON.stringify(error) ?? String(error) };
  } catch {
    return { name: 'Error', message: String(error) };
  }
}

/**
 * Reports an error. **Never throws**: a failing reporting pipeline must never
 * break business logic in turn, especially since most of its call sites are
 * already on error-handling paths.
 */
export function captureError(error: unknown, ctx: ErrorContext = {}): void {
  // Mark as reported before checking the switch and throttle: one suppressed
  // by the throttle also counts as "reported" (its count accrues into the
  // next event's suppressed_since_last), so the catch site shouldn't
  // re-report it under another fingerprint
  markErrorReported(error);
  try {
    const client = telemetryClient();
    if (!client) return;

    // Fetch ambient context (trace_id etc.) first; an explicitly passed ctx
    // overrides it — the call site knows better than the ambient what it
    // means
    let ambient: Record<string, unknown> | undefined;
    try {
      ambient = contextProvider?.();
    } catch {
      // Failing to get context must never stop this error from being sent —
      // that's what actually needs looking at
    }

    const { level = 'error', source, userId, ...rest } = { ...ambient, ...ctx };
    const { name, message } = describe(error);
    const fingerprint = [
      service,
      level,
      source ?? '-',
      name,
      fingerprintMessage(message),
    ].join('|');

    const accountId =
      typeof rest.account_id === 'string' ? rest.account_id : undefined;
    const decision = shouldSend(fingerprint, Date.now(), accountId);
    if (!decision.send) return;

    const cfg = telemetryConfig();
    client.captureException(error, userId ?? `service:${service}`, {
      ...processProperties,
      ...rest,
      service,
      environment: cfg.environment,
      source: source ?? 'unknown',
      $exception_level: level,
      // Message also stored separately (redacted): PostHog groups by stack,
      // and having the sentence readable in the list saves opening each one
      error_message: scrubTokens(message),
      // Amount erased by the throttle (see throttle.ts). Included even when 0
      // so the dashboard can tell "not suppressed" from "field not deployed
      // yet"
      suppressed_since_last: decision.suppressed,
      // Silence period for this fingerprint after this send (exponential
      // backoff, see throttle.ts): lets the dashboard tell "this is
      // persistently spamming" from a one-off
      dedupe_window_ms: decision.windowMs,
      // This is an account's first occurrence of this error within the last
      // hour (bypassed the shared dedupe window): lets the dashboard count
      // "how many accounts newly broke in this period" rather than seeing one
      // ever-growing count
      ...(decision.firstForSubject ? { first_for_account: true } : {}),
      global_dropped_last_window: decision.globalDropped,
      // Without a login, distinct_id is a fake identity like `service:api`
      // that shouldn't get a person profile — otherwise PostHog's user count
      // gains a few "people" named "service"
      ...(userId ? {} : { $process_person_profile: false }),
    });
  } catch {
    // As above: a failed report is treated as if it never happened
  }
}

/**
 * Server-side business events (throughput, latency, success rate).
 *
 * Unlike `captureError`: **no throttling and no fingerprint dedupe**. Those
 * layers are for errors — when one error floods, keeping one is enough to
 * diagnose; but once metrics are sampled, counts stop being counts: "800
 * processed this minute" turns into "120 processed this minute", worse than
 * nothing. Callers are responsible for not emitting one event per iteration
 * of a hot loop (see engine's lib/metrics.ts: hot paths aggregate in-process
 * and send one heartbeat per minute).
 *
 * distinct_id is `service:<host>`: this is background-process ops data with
 * no user dimension, and shouldn't get a person profile.
 */
export function trackEvent(
  event: string,
  properties: Record<string, unknown> = {},
): void {
  try {
    const client = telemetryClient();
    if (!client) return;
    const cfg = telemetryConfig();
    // Include ambient context (api's trace_id) too, so business events and
    // error events from one request can be stitched by the same trace_id.
    // When there's no context (engine heartbeats, scheduled tasks) it's just
    // omitted, without affecting the event itself
    let ambient: Record<string, unknown> | undefined;
    try {
      ambient = contextProvider?.();
    } catch {
      // Same as captureError: failing to get context must never stop the
      // event from being sent
    }
    client.capture({
      distinctId: `service:${service}`,
      event,
      properties: {
        ...processProperties,
        ...ambient,
        ...properties,
        service,
        environment: cfg.environment,
        $process_person_profile: false,
      },
    });
  } catch {
    // A tracking failure must never break business logic
  }
}
