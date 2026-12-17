/**
 * posthog-node singleton.
 *
 * Created lazily: at module load the host may not have loaded the root `.env`
 * into `process.env` yet (see config.ts), and without a token no client
 * should be created at all.
 */
import { PostHog } from 'posthog-node';
import { telemetryConfig } from './config';
import { scrubMeta, scrubTokens } from './redact';

/**
 * Redaction for stack frames: scrubs only source text and **leaves**
 * filename / function / lineno untouched.
 *
 * Why it's separate: `scrubMeta`'s rules are disastrous for stacks —
 * - `filename` is an absolute path, and TOKEN_RE's character class includes
 *   `/`, so the whole path looks exactly like a "24+ char token" and
 *   `/Users/…/perp-order.ts` gets masked wholesale to `***.ts`. Errors can't
 *   be traced to a file and PostHog's grouping collapses into one blob;
 * - `pre_context`/`post_context` (source around the failing line) is nested at
 *   properties→$exception_list→[0]→stacktrace→frames→[i]→pre_context→[j],
 *   depth 7, beyond scrubMeta's 6-level limit, so the whole thing is replaced
 *   with `[depth-limit]`.
 *
 * Source text still goes through scrubTokens: a secret hard-coded in source
 * is a smell, but if it does happen it must not ride out on an error report.
 */
function scrubFrame(frame: unknown): unknown {
  if (!frame || typeof frame !== 'object') return frame;
  const out = { ...(frame as Record<string, unknown>) };
  if (typeof out.context_line === 'string') {
    out.context_line = scrubTokens(out.context_line);
  }
  for (const key of ['pre_context', 'post_context'] as const) {
    const lines = out[key];
    if (Array.isArray(lines)) {
      out[key] = lines.map((l) => (typeof l === 'string' ? scrubTokens(l) : l));
    }
  }
  return out;
}

function scrubException(exception: unknown): unknown {
  if (!exception || typeof exception !== 'object') return exception;
  const out = { ...(exception as Record<string, unknown>) };
  // value = the exception message, the likeliest place to echo key material
  if (typeof out.value === 'string') out.value = scrubTokens(out.value);
  const stack = out.stacktrace as { frames?: unknown } | undefined;
  if (stack && Array.isArray(stack.frames)) {
    out.stacktrace = { ...stack, frames: stack.frames.map(scrubFrame) };
  }
  return out;
}

/**
 * All other properties go through scrubMeta as before (sensitive key names
 * masked wholesale + long tokens masked). Exported only for tests
 */
export function scrubEventProperties(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const { $exception_list: exceptions, ...rest } = properties;
  const out = scrubMeta(rest) as Record<string, unknown>;
  // Non-exception events (plain tracking such as trackBlocker) lack this key;
  // don't invent one for them
  if (exceptions !== undefined) {
    out.$exception_list = Array.isArray(exceptions)
      ? exceptions.map(scrubException)
      : exceptions;
  }
  return out;
}

let client: PostHog | null = null;
let created = false;

export function telemetryClient(): PostHog | null {
  if (created) return client;
  created = true;
  const cfg = telemetryConfig();
  if (!cfg.enabled) return null;
  /**
   * Never create a real client in a test process.
   *
   * This gate duplicates config.ts's `NODE_ENV !== 'test'` check, for a
   * reason: that result is a **process-level cache**, computed once per
   * process. A single test that modifies `process.env` and then asks for the
   * config (exactly what the "switch" block of telemetry.test.ts does) can pin
   * the cache to `enabled: true`, after which the rest of the `bun test` run
   * sends real requests to PostHog — stray in-flight requests that land in
   * other tests' stubs on `globalThis.fetch` and get counted as that path's
   * own calls (that's how two Deribit tests started flaking together on CI on
   * 2026-09-20). Reading `NODE_ENV` here reads the present, so no amount of
   * cache dirt gets past it.
   */
  if ((process.env.NODE_ENV ?? '').trim() === 'test') return null;

  client = new PostHog(cfg.projectToken, {
    host: cfg.apiHost,
    // Error reports are low-frequency; sending every 20 events or 10s is
    // enough. Deliberately not 1: one HTTP request per error during an
    // incident adds fuel to a service that's already smoking.
    flushAt: 20,
    flushInterval: 10_000,
    // Queue cap: when the network is down events queue in memory; no cap
    // means extra memory pressure on a process that's already crashing
    maxQueueSize: 1_000,
    // Server side needs no person-profile remote-config polling
    enableLocalEvaluation: false,
    // We take over process-level exceptions ourselves in install.ts (to
    // control flush and exit ordering) instead of the SDK's autocapture,
    // otherwise the same uncaught exception would be reported twice
    enableExceptionAutocapture: false,
    /**
     * Last line of redaction. Redaction at call sites stays as is; this is
     * the fallback: every outgoing event's properties go through scrubMeta
     * (sensitive key names masked wholesale + long token-shaped strings
     * masked). This repo handles exchange API Key/Secret/Passphrase, and error
     * messages echoing key material are not rare — one leak hands the user's
     * trading permission to a third-party analytics platform.
     */
    before_send: (event) => {
      if (!event) return null;
      if (event.properties) {
        event.properties = scrubEventProperties(event.properties);
      }
      return event;
    },
  });

  // The SDK's internal network errors arrive via this event instead of
  // throwing. Log only, never report again — a "report failed" triggering
  // another report is a feedback loop
  client.on('error', (err: unknown) => {
    console.warn(
      `[telemetry] posthog client error: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  return client;
}

/**
 * Flushes queued events and closes the client. Must be called before process
 * exit, or unflushed events die with the process
 */
export async function shutdownTelemetryClient(
  timeoutMs = 3_000,
): Promise<void> {
  if (!client) return;
  const c = client;
  client = null;
  try {
    await c.shutdown(timeoutMs);
  } catch {
    // A report failure on the shutdown path isn't worth yet another error:
    // it's already been logged
  }
}

/** Test-only */
export function resetTelemetryClient(): void {
  client = null;
  created = false;
}
