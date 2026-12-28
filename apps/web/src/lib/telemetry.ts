/**
 * The single outlet for frontend tracking and error reporting (PostHog).
 *
 * Config comes from the build-time constants `__POSTHOG_TOKEN__` /
 * `__POSTHOG_HOST__` (injected by name from the root `.env` via vite.config.ts
 * `define`; see the comment there). An empty token = the whole chain is a
 * no-op, so it runs fine locally without config.
 *
 * The frontend deliberately doesn't reuse the **reporting** part of the
 * server's `@hoko/telemetry`: posthog-js and posthog-node are two SDKs, and
 * the redaction boundaries differ — the server guards against echoing
 * secrets, the frontend against things that **should never leave the
 * browser** like account ids, balances and positions. Forcing them together
 * would be awkward on both ends.
 *
 * But the **value-level scrubbing rules** are shared
 * (`@hoko/telemetry/redact`): that subpath exports only a zero-dependency
 * pure module and doesn't drag posthog-node into the browser bundle. It moved
 * from "each side copies the regex" to sharing because the copies had already
 * drifted — the frontend copy never caught up with the server's snake_case
 * exemptions, and `trace_id` has to link the frontend and server events; if
 * either side misses an exemption layer, the linking fails all the same.
 *
 * Convention: event names in snake_case; properties hold only
 * **non-sensitive** structured fields. Don't pass API Keys, account ids or
 * balances — tracking leaves the user's browser, and these must not.
 */
import { isSafeProperty, scrubTokens } from '@hoko/telemetry/redact';
import posthog from 'posthog-js';

// `typeof` guards: Vite replaces the names at build time, `bun test` doesn't,
// and lib modules that report (direct-candles.ts) are imported by plain unit
// tests. Undefined = no token = the no-op chain above
const TOKEN = typeof __POSTHOG_TOKEN__ === 'undefined' ? '' : __POSTHOG_TOKEN__;
const HOST = typeof __POSTHOG_HOST__ === 'undefined' ? '' : __POSTHOG_HOST__;
const FLAG =
  typeof __TELEMETRY_DISABLED__ === 'undefined' ? '' : __TELEMETRY_DISABLED__;
const DISABLED = FLAG === '1' || FLAG.toLowerCase() === 'true';

let ready = false;

/**
 * PostHog protocol fields, always bypassed by redaction (`token` is the
 * project Key; deleting it kills the whole chain)
 */
const PROTOCOL_KEYS = new Set([
  'token',
  'distinct_id',
  'timestamp',
  'uuid',
  'event',
]);

/**
 * Sensitive key names (case-insensitive, substring match), same source as the
 * server @hoko/telemetry's scrubMeta. The one exception is the bare word
 * `token` — it collides with PostHog's protocol field, see the before_send
 * comment; the access/auth tokens that actually need guarding are covered by
 * the two more specific words below.
 *
 * **The key-name strategy differs between the two ends** (the server has no
 * PostHog protocol-field collision), so this one stays local; value-level
 * scrubbing instead reuses the server's directly, see the import above.
 */
const SENSITIVE_KEY_RE =
  /api_?key|secret|passphrase|password|credential|access_?token|auth_?token|signature|sign$|authorization|cookie|bearer|mnemonic|seed_?phrase/i;

/**
 * Scrub the messages and types in `$exception_list`.
 *
 * posthog-js puts exceptions in `$exception_list` (an array of
 * `{type, value, stacktrace}`). It's a `$`-prefixed protocol field, and
 * before_send skips all `$` keys to avoid protocol fields — so frontend
 * exception messages **never went through redaction at all**. The server
 * posthog-node side has long had `scrubException` doing the same; this part
 * of the frontend was always empty.
 *
 * Only `value` and `type` are touched; stack frames are left alone. The
 * server tripped over this once — `TOKEN_RE`'s character class includes `/`,
 * so absolute paths look exactly like "24+ char tokens", and running
 * redaction over the whole thing turned `filename` into `***.ts`, ruining the
 * stack.
 */
export function scrubExceptionList(properties: Record<string, unknown>): void {
  const list = properties.$exception_list;
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const e = item as { type?: unknown; value?: unknown };
    if (typeof e.value === 'string') e.value = scrubTokens(e.value);
    if (typeof e.type === 'string') e.type = scrubTokens(e.type);
  }
}

/**
 * Call once before rendering.
 *
 * With `capture_exceptions` on, posthog-js takes over `window.onerror` and
 * `unhandledrejection` itself, which covers the vast majority of "code threw
 * and nobody caught it". The two remaining gaps have their own outlets,
 * because their errors **never reach** window:
 * - Errors thrown during React render → components/error-boundary.tsx;
 * - react-query query/mutation failures (swallowed by react-query) →
 *   providers.tsx.
 */
export function initTelemetry(): void {
  if (ready || !TOKEN || DISABLED) return;
  posthog.init(TOKEN, {
    api_host: HOST,
    // Error reporting is the purpose of this integration. Autocapture of
    // clicks and session recording are off by default: this is a trading
    // terminal with balances, positions and order sizes all over the page;
    // recording it means sending the user's whole financial picture to a
    // third party screen by screen. Evaluate separately when doing product
    // analytics; don't switch it on as a ride-along with error reporting
    capture_exceptions: true,
    autocapture: false,
    disable_session_recording: true,
    /**
     * Web Vitals (LCP / CLS / INP / FCP).
     *
     * This is a trading terminal: one second slower on first paint, or a
     * hitch between click and feedback, and users see "the market isn't
     * moving" / "clicking does nothing", yet these experience problems
     * produce no errors and the reports stay quiet. `network_timing` is off —
     * it's meant to go with Session Replay, and we don't record.
     */
    capture_performance: { web_vitals: true, network_timing: false },
    /**
     * `'history_change'` rather than `true`.
     *
     * Official semantics: `true` = **only the initial pageview**;
     * `'history_change'` = initial + on path changes. This site is a
     * react-router SPA; with `true`, a user clicking from the workbench to
     * options to contracts adds not a single pageview in PostHog — everyone
     * appears to have visited only the landing page, and user path analysis
     * and pageview-based funnels fall apart.
     */
    capture_pageview: 'history_change',
    // No person profiles for logged-out users (created only after identify),
    // so one-off visitors don't inflate PostHog's user count
    person_profiles: 'identified_only',
    // Fallback redaction.
    //
    // ⚠️ Deliberately **not** using `property_denylist`: that list also
    // deletes PostHog's own protocol fields. Measured: listing `token` there
    // (meant to keep access tokens out) also wiped `properties.token` — i.e.
    // the **project Key** — and ingestion returned 400 `failed to hydrate
    // events from request`; all frontend reporting silently died. Instead
    // before_send picks for itself: it only touches our own business
    // properties, never `$`-prefixed ones or protocol fields like
    // token/distinct_id.
    before_send: (event) => {
      if (event?.properties) {
        for (const [k, v] of Object.entries(event.properties)) {
          if (k.startsWith('$') || PROTOCOL_KEYS.has(k)) continue;
          if (SENSITIVE_KEY_RE.test(k)) event.properties[k] = '***';
          // trace_id / error_type: once masked the field might as well not
          // exist, see redact.ts
          else if (isSafeProperty(k, v)) continue;
          else if (typeof v === 'string') {
            event.properties[k] = scrubTokens(v);
          }
        }
        // Skipping all `$`-prefixed properties (the line above) is to avoid
        // PostHog's protocol fields, but **exception messages are also under
        // `$`** (`$exception_list[].value`) — the most likely place to echo
        // key material (the server has long had scrubException, the frontend
        // never did). Filled in separately: only scrub messages and types,
        // leave stack frames as is (the server tripped over this once; running
        // redaction over the whole thing turns filename into `***.ts`, see the
        // comment in client.ts)
        scrubExceptionList(event.properties);
      }
      return event;
    },
  });

  /**
   * Site-wide super properties: attached to **every** subsequent event
   * (including the $exception auto-captured by posthog-js), aligned with the
   * server @hoko/telemetry's captureError — so PostHog's Error tracking can
   * uniformly filter by `service` down to a specific end.
   *
   * The built-in `$lib` isn't enough: it only tells posthog-js (browser) from
   * posthog-node (server); api / engine / jobs are the same value to it.
   *
   * `source` here is only a **default**: a source carried by the event itself
   * (react / react-query etc., see captureError's call sites) overrides it,
   * like `source ?? 'unknown'` on the server side.
   */
  posthog.register({
    service: 'web',
    environment: import.meta.env.MODE,
    source: 'browser',
  });

  ready = true;
}

/**
 * Attach the identity after login. Uses the Privy DID rather than email: the
 * DID is a pseudonymous identifier, enough to link one person's frontend
 * errors with their server errors (the server's `captureError` userId uses it
 * too), without sending email to a third-party analytics platform.
 */
export function identifyUser(privyDid: string | undefined): void {
  initTelemetry();
  if (!ready || !privyDid) return;
  posthog.identify(privyDid);
}

/**
 * Logout: detach from the previous identity, otherwise the next person on the
 * same device gets merged under the previous one
 */
export function resetTelemetryIdentity(): void {
  if (!ready) return;
  posthog.reset();
}

/**
 * Report an error. **Never throws**: a failing reporting chain must never in
 * turn interrupt business logic, and most of its call sites are already on
 * an error-handling path.
 */
export function captureError(
  error: unknown,
  props: Record<string, unknown> = {},
): void {
  // Every outlet runs init once first (idempotent) rather than assuming
  // main.tsx already ran it: once the module-level `ready` is false because
  // of load order or dev HMR swapping in a new instance, reporting
  // **silently** stops — a failure with no symptoms, discovered only when
  // investigating a production error and finding zero entries. init has a
  // built-in idempotent short-circuit, so repeated calls cost little
  initTelemetry();
  if (!ready) return;
  try {
    posthog.captureException(
      error instanceof Error ? error : new Error(String(error)),
      props,
    );
  } catch {
    // Ignore
  }
}

/**
 * Event naming convention: `[object]_[action]`, all lowercase with
 * underscores.
 *
 * E.g. `perp_order_submitted`, `exchange_binding_failed`,
 * `tpsl_template_created`. Property names are snake_case too (`duration_ms`,
 * not `durationMs`).
 *
 * Why validate at runtime rather than just documenting it: tracking is added
 * one call at a time, by different people at different times, and naming
 * drift raises no error — you only find out when building a funnel that
 * `orderSubmitted` and `order_submitted` are two events, and the historical
 * data can't be fixed. Only warns in dev; in production builds
 * `import.meta.env.DEV` is the constant false and the whole block is
 * tree-shaken.
 */
const EVENT_NAME_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
const PROP_NAME_RE = /^\$?[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

function assertNaming(event: string, props: Record<string, unknown>): void {
  if (!import.meta.env.DEV) return;
  if (!EVENT_NAME_RE.test(event)) {
    console.warn(
      `[telemetry] 事件名不合规范：「${event}」。要求 [对象]_[动作] 全小写下划线，如 perp_order_submitted`,
    );
  }
  for (const key of Object.keys(props)) {
    if (!PROP_NAME_RE.test(key)) {
      console.warn(
        `[telemetry] 属性名不合规范：「${key}」（事件 ${event}）。要求 snake_case，如 duration_ms`,
      );
    }
  }
}

/**
 * Business event reporting. Funnels, conversion rates, per-step drop-off all
 * depend on it — error reporting only answers "what broke", not "how many
 * people stop at this step".
 *
 * ⚠️ Properties hold only **non-sensitive** structured fields: exchange and
 * error code are fine; size, price, balance and account id never are —
 * tracking leaves the user's browser, and how big someone's position is must
 * not.
 */
export function trackEvent(
  event: string,
  props: Record<string, unknown> = {},
): void {
  initTelemetry();
  if (!ready) return;
  assertNaming(event, props);
  try {
    posthog.capture(event, props);
  } catch {
    // A tracking failure must never interrupt business logic
  }
}

/**
 * Events already reported in this page session.
 *
 * Call sites are mostly in useEffect, and an effect **is not** "the user hit
 * it once": dev StrictMode runs it twice, route switches and parent remounts
 * re-run it, and query refetches may come again with the same value
 * (measured: one page load reported three times). Without dedupe, "how many
 * people were blocked" in PostHog would be inflated by these repeats into an
 * unusable number. Events with identical properties in the same page session
 * carry no new information, so only the first is reported; changed
 * properties (a different exchange, a different reject reason) count as a new
 * event and are reported.
 */
const seen = new Set<string>();

export function trackBlocker(
  event: string,
  props: Record<string, unknown>,
): void {
  const key = `${event}:${JSON.stringify(props)}`;
  if (seen.has(key)) return;
  seen.add(key);
  console.warn(`[blocker] ${event}`, props);
  initTelemetry();
  if (ready) posthog.capture(event, { ...props, kind: 'blocker' });
}
