import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTelemetryContextProvider } from '@hoko/telemetry';
import { createMiddleware } from 'hono/factory';

/**
 * Request-level tracing.
 *
 * Purpose: chain the events a single user action produces on web and api into
 * one trace. Before, PostHog had only three dimensions — service /
 * distinct_id / timestamp — so with one user clicking 50 times today, which
 * frontend error matched which server exception simply couldn't be told
 * apart under concurrency.
 *
 * The key design is **AsyncLocalStorage** rather than "passing the trace
 * down": this repo's main error reporting is the console hook, and
 * `console.error` is emitted from deep inside perp-order.ts, where there's no
 * request context; passing it would mean adding a parameter to each of 210
 * log points, giving up the premise of "no call-site changes". ALS hangs the
 * trace id on the current async context, @hoko/telemetry reads it back when
 * reporting, and business code doesn't change a single character.
 */

type TraceContext = {
  /** This request's trace id, same value as the frontend's `X-Request-Id` */
  trace_id: string;
  /**
   * Privy DID: @hoko/telemetry uses it as distinct_id, so server exceptions
   * count toward "which users were affected" in PostHog and chain with the
   * same person's frontend events (Issue #411)
   */
  userId?: string;
  /**
   * exchange_accounts.id: decides "the first time this account hits this
   * error, always report one" (see telemetry's throttle)
   */
  account_id?: string;
  // The index signature lets it be used directly as telemetry's property bag
  // (interfaces have no implicit index signature)
  [key: string]: unknown;
};

const store = new AsyncLocalStorage<TraceContext>();

/**
 * Same charset and length cap as the idempotency key (see
 * idempotencyKeySchema in routes/perps.ts).
 *
 * The value comes from the **client** and is written verbatim into report
 * event properties — without validation, anyone could stuff arbitrary content
 * of arbitrary length into our observability data. Invalid means treated as
 * absent and we generate our own, rather than rejecting the request: a broken
 * trace id shouldn't make the user's order fail.
 */
const TRACE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Gets this request's trace id. The frontend uses the **idempotency key**
 * directly as the trace id (order-type requests naturally have one, and it's
 * already this action's unique identity), generating a random one only when
 * there's no idempotency key; see web's lib/api.ts.
 */
function readTraceId(header: string | undefined): string {
  return header && TRACE_ID_RE.test(header) ? header : randomUUID();
}

export const traceMiddleware = createMiddleware(async (c, next) => {
  const traceId = readTraceId(c.req.header('x-request-id'));
  // Also set on the Hono context: app.onError is called outside ALS's run()
  // (the exception has already been thrown out of run), so it can't read the
  // store and must take it from c.var
  c.set('traceId', traceId);
  await store.run({ trace_id: traceId }, next);
  // Write it back as a response header: when a user reports a problem they
  // can hand you this id directly, locating every event on both ends at
  // once. Placed after next() rather than before — if a handler directly
  // returns new Response(...), headers set earlier with c.header() don't
  // necessarily carry over
  c.res.headers.set('X-Request-Id', traceId);
});

/**
 * Adds identity to the **current** context (only when a context already
 * exists). Used by requireAuth: one context per request with only one user,
 * so writing in place is fine.
 *
 * ⚠️ Don't use it for the account dimension: one request may handle several
 * accounts concurrently (equity summary does Promise.all per account), and
 * writing in place would overwrite each other — for accounts, open a nested
 * context with withTelemetryContext.
 */
export function annotateTelemetryContext(
  extra: Pick<TraceContext, 'userId'>,
): void {
  const cur = store.getStore();
  if (cur) Object.assign(cur, extra);
}

/**
 * Runs an "account-scoped unit of work" in a nested context (sync, fetching
 * equity, after resolving the account for an order).
 *
 * Nested rather than modified in place: concurrent sibling units each have
 * their own account without overwriting each other; after this function the
 * outer context is unchanged. Non-request paths such as timers have no outer
 * context, so one is created here with a new trace_id — otherwise exceptions
 * reported by scheduled syncs would have no identity and no trace_id to chain
 * one round's events.
 *
 * Exchange errors are reported via queueMicrotask when NormalizedError is
 * constructed; microtasks inherit the async context at enqueue time, so
 * errors constructed inside here can read the account too (locked by a
 * test).
 */
export function withTelemetryContext<T>(
  extra: Pick<TraceContext, 'userId' | 'account_id'>,
  fn: () => T,
): T {
  const cur = store.getStore();
  const defined = Object.fromEntries(
    Object.entries(extra).filter(([, v]) => v !== undefined),
  );
  return store.run(
    { ...(cur ?? { trace_id: randomUUID() }), ...defined } as TraceContext,
    fn,
  );
}

/**
 * Snapshot of the current reporting context (undefined outside a context);
 * for tests
 */
export function currentTelemetryContext(): Readonly<TraceContext> | undefined {
  const cur = store.getStore();
  return cur ? { ...cur } : undefined;
}

/**
 * The current request's trace id (undefined outside a request context, e.g.
 * timers / startup)
 */
export function currentTraceId(): string | undefined {
  return store.getStore()?.trace_id;
}

/**
 * Wires ALS into error reporting. Call once at process startup (see
 * src/index.ts).
 * Non-request paths such as scheduled reconciliation and Telegram inbound
 * have no context and return undefined; events just lack trace_id, without
 * affecting reporting itself.
 */
export function installTraceContext(): void {
  setTelemetryContextProvider(() => store.getStore());
}
