/**
 * Process-level install: routes both "error logs already written" and
 * "exceptions nobody caught" to PostHog.
 *
 * Why hijack console instead of changing call sites: the server has 210
 * existing error logs (api 122 / engine 88), all shaped
 * `console.error('[module] …')`. Changing them one by one only covers the ones
 * touched, and every new `console.error` written later is dark again;
 * wrapping never misses one, and stdout behavior doesn't change by a single
 * character (printed as before first, then a copy is forked off).
 */
import { inspect } from 'node:util';
import {
  captureError,
  setTelemetryProcessProperties,
  setTelemetryService,
} from './capture';
import { shutdownTelemetryClient, telemetryClient } from './client';
import { type TelemetryService, telemetryConfig } from './config';
import { hasRegisteredSecrets, scrubSecrets } from './redact';
import { isReportingSuppressed } from './reported';

let installed = false;
let stdoutScrubbed = false;

/**
 * Synchronous reentrancy lock. posthog-node itself logs via console, and a
 * hook that triggers another report from there is a feedback loop; letting
 * `[PostHog]` / `[telemetry]` prefixes through only stops the known prefixes,
 * while this lock stops every other "console output arising on the reporting
 * path".
 */
let inHook = false;

export interface InstallOptions {
  service: TelemetryService;
  /**
   * Whether to take over uncaughtException / unhandledRejection (pass false
   * for jobs, whose process we don't own)
   */
  processHandlers?: boolean;
  /**
   * Stamped on every event this process sends (e.g. `{ paper: true }` on
   * the paper deployment, #1899). Omitted = none, as before
   */
  properties?: Record<string, unknown>;
}

/** Extracts `perp-order` from `[perp-order] xxx`; undefined if no prefix */
function parseSource(message: string): string | undefined {
  const m = /^\[([a-z0-9:_-]{1,40})\]/i.exec(message.trimStart());
  return m?.[1];
}

function formatArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack || `${arg.name}: ${arg.message}`;
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'object') {
    try {
      return JSON.stringify(arg);
    } catch {
      return '[unserializable]';
    }
  }
  return String(arg);
}

/**
 * Synthesizes an Error to carry "a console.error without an Error object".
 *
 * The stack is captured inside the hook, so the top frames belong to this
 * file; trimming them leaves the real `console.error` call site on top —
 * PostHog groups errors by stack, and untrimmed, every console error would be
 * grouped as one "error in install.ts".
 */
function syntheticError(message: string): Error {
  const err = new Error(message);
  err.name = 'ConsoleError';
  if (err.stack) {
    const lines = err.stack.split('\n');
    err.stack = lines
      .filter((line, i) => i === 0 || !line.includes('packages/telemetry/src/'))
      .join('\n');
  }
  return err;
}

function captureConsole(level: 'error' | 'warning', args: unknown[]): void {
  const message = args.map(formatArg).join(' ');
  if (!message) return;
  // Don't report the reporting pipeline's own logs (see the inHook comment)
  if (message.includes('[PostHog]') || message.includes('[telemetry]')) return;

  const first = args.find((a): a is Error => a instanceof Error);
  const textArgs = args.filter((a) => !(a instanceof Error));
  const text = textArgs.map(formatArg).join(' ');
  captureError(first ?? syntheticError(message), {
    level,
    source: parseSource(text || message),
    console_message: text || message,
    via: 'console',
  });
}

/**
 * Under Bun use `Bun.inspect` — the same formatter console actually prints
 * with, so "does this line contain credentials" matches what really gets
 * printed; other runtimes (the hosted edition's scheduled tasks run on Node)
 * fall back to `util.inspect`.
 */
const inspectArg: (v: unknown) => string =
  typeof Bun !== 'undefined' ? (v) => Bun.inspect(v) : (v) => inspect(v);

/**
 * Exact-value scrubbing of console arguments (see scrubSecrets in redact.ts):
 * registered credential material must not appear even on stdout — logs go to
 * journald, get collected, get pasted into tickets; "it's only the local log"
 * is no excuse for writing plaintext secrets there.
 *
 * Object / Error arguments are scrubbed too (#678): previously only string
 * arguments were, reasoning that "credentials inside an object means someone
 * printed the whole credentials" — but the uncaught handler and engine's
 * startup-failure logs both print the whole thing via
 * `console.error(…, err)`, Bun expands every enumerable field along the cause
 * chain, and that's how Deribit's client_secret reached stdout via a fetch
 * error's `path` (#676). Approach: format once the way console would, and
 * **only if it contains credentials** substitute the scrubbed string;
 * otherwise hand back the original — with no credentials the output doesn't
 * change by a single byte (colors, %o and other format placeholders work as
 * before). With an empty registry the whole thing is skipped, no formatting
 * at all.
 */
export function scrubConsoleArgs(args: unknown[]): unknown[] {
  if (!hasRegisteredSecrets()) return args;
  return args.map((a) => {
    if (typeof a === 'string') return scrubSecrets(a);
    if (a === null || (typeof a !== 'object' && typeof a !== 'function')) {
      return a;
    }
    let text: string;
    try {
      text = inspectArg(a);
    } catch {
      return a;
    }
    const scrubbed = scrubSecrets(text);
    return scrubbed === text ? a : scrubbed;
  });
}

/**
 * stdout scrubbing layer: installed **regardless of whether reporting is
 * enabled** (#678). It used to live inside the reporting hook, so without
 * `POSTHOG_PROJECT_TOKEN` or with `TELEMETRY_DISABLED=1` the layer didn't
 * exist at all, and it only hooked error / warn — credentials printed by
 * `console.log` were never scrubbed.
 */
function hookStdoutScrub(): void {
  if (stdoutScrubbed) return;
  stdoutScrubbed = true;
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]): void => {
      original(...scrubConsoleArgs(args));
    };
  }
}

/**
 * Reporting layer: wraps the scrubbing layer, hooks only error / warn, and is
 * installed only when reporting is enabled
 */
function hookConsole(): void {
  const original = { error: console.error, warn: console.warn };

  const wrap =
    (level: 'error' | 'warning', fn: (...a: unknown[]) => void) =>
    (...args: unknown[]): void => {
      // Original behavior runs **first** and unconditionally: reporting is an
      // add-on and must never cost a log line if it misbehaves.
      // fn is the scrubbing layer (hookStdoutScrub), so what reaches stdout is
      // already scrubbed; the reported copy is redacted separately by
      // before_send before the event goes out (client.ts)
      fn(...args);
      // Log only during withoutReporting: the caller declared this line a
      // restatement of an already-reported fact
      if (inHook || isReportingSuppressed()) return;
      inHook = true;
      try {
        captureConsole(level, args);
      } catch {
        // Ignore: throwing here would also crash the caller's error-handling
        // path
      } finally {
        inHook = false;
      }
    };

  console.error = wrap('error', original.error.bind(console));
  console.warn = wrap('warning', original.warn.bind(console));
}

/**
 * Takes over process-level exceptions.
 *
 * ⚠️ Semantics preserved: registering an `uncaughtException` listener
 * **cancels Bun's default crash-and-exit**. Reporting without exiting would
 * leave the process "serving" with inconsistent internal state — far more
 * dangerous than crashing for the trading path. So the default is restored
 * explicitly here: log → flush → `exit(1)`. The only change is one extra
 * chance to "send this error out" before crashing.
 */
function hookProcess(service: TelemetryService): void {
  const fatal = (kind: string) => (err: unknown) => {
    captureError(err, {
      level: 'error',
      source: service,
      via: kind,
      fatal: true,
    });
    console.error(`[${service}] ${kind}:`, err);
    // Flush is capped at 2s: the process is already unusable, it can't hang
    // indefinitely for one event
    void shutdownTelemetryClient(2_000).finally(() => process.exit(1));
  };

  process.on('uncaughtException', fatal('uncaughtException'));
  process.on('unhandledRejection', fatal('unhandledRejection'));
}

/**
 * Installs error reporting. **Must be the first thing in the entry file** —
 * errors thrown before it are caught by nobody.
 *
 * Two layers installed separately (#678):
 * - stdout credential scrubbing and process-level exception takeover are
 *   **always installed**: machines without reporting still log and still
 *   crash, and credentials must not hit stdout in plaintext just because
 *   "PostHog isn't on". An uncaught exception left to Bun's default printer
 *   doesn't go through console, so the scrubbing layer can't intercept it;
 *   once taken over it prints via console.error, with exit semantics
 *   unchanged (see hookProcess);
 * - reporting (console fork + PostHog client) is installed only when
 *   `POSTHOG_PROJECT_TOKEN` is set.
 */
export function installErrorTelemetry(options: InstallOptions): void {
  if (installed) return;
  installed = true;
  setTelemetryService(options.service);
  if (options.properties) setTelemetryProcessProperties(options.properties);

  hookStdoutScrub();
  if (options.processHandlers !== false) hookProcess(options.service);

  const cfg = telemetryConfig();
  if (!cfg.enabled) return;
  // Create the client early so config errors (mistyped host, etc.) surface at
  // startup rather than at the first error
  telemetryClient();

  hookConsole();
  console.log(
    `[telemetry] error reporting → ${cfg.apiHost} (service=${options.service}, env=${cfg.environment})`,
  );
}

/**
 * Call on shutdown: sends queued events. See shutdownTelemetryClient in
 * client.ts
 */
export async function flushErrorTelemetry(timeoutMs = 3_000): Promise<void> {
  await shutdownTelemetryClient(timeoutMs);
}
