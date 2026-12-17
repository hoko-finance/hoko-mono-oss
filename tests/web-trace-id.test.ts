/**
 * Locks down how the frontend generates trace ids (the fetch wrapper in
 * apps/web/src/lib/api.ts).
 *
 * The whole value of this rule is "both ends line up": only when the
 * frontend's error and the server's exception in PostHog carry the same
 * `trace_id` does one search yield the full trace. And it breaks
 * **silently** — requests still go out and features still work, but every
 * later incident falls back to manual stitching by "same user, close in
 * time", which simply doesn't hold under concurrency.
 *
 * Especially the "reuse the idempotency key if there is one" rule: casually
 * changing it to always generate randomly makes no difference any feature
 * test can see, but the client_ref on the server's orders rows will never
 * match the reported events again.
 *
 * Lives in the repo-root tests/ for the same reasons as
 * tests/web-session-expiry.test.ts.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

process.env.VITE_PRIVY_APP_ID = 'test-app';

mock.module('../apps/web/src/lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

// Same as web-session-expiry: AUTH_ENABLED is fixed when auth.ts is evaluated,
// and the whole run shares one module registry — if any earlier test file
// imported auth.ts, the process.env line above is too late.
// Without this safeguard the file still "passes", but via the dev fallback
// early return `if (!AUTH_ENABLED) return`, so it doesn't lock the wrapper it
// claims to (both branches stamp a trace id, so the assertions still hold —
// which is exactly why its breakage is invisible).
const actualAuth = await import('../apps/web/src/lib/auth');
mock.module('../apps/web/src/lib/auth', () => ({
  ...actualAuth,
  AUTH_ENABLED: true,
}));

const { api, requestTraceId } = await import('../apps/web/src/lib/api');

/** The headers sent with each request */
let sent: Headers[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const traceIds = () => sent.map((h) => h.get('X-Request-Id'));

test('the idempotency key, when present, is used directly as the trace id — it is already the unique identity of this operation', async () => {
  // Place/cancel/amend already carry an idempotency key, and the server's
  // client_ref, orders rows and replay decisions all hang off it. Inventing
  // another id would just add one more thing to cross-reference
  await api.onboarding.consent.$get(undefined, {
    init: { headers: { 'Idempotency-Key': 'idem-xyz789' } },
  });
  expect(traceIds()).toEqual(['idem-xyz789']);
});

test('random generation without an idempotency key (market data reads, position queries and the like)', async () => {
  await api.onboarding.consent.$get();
  const [id] = traceIds();
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
});

test('each request gets its own id', async () => {
  await api.onboarding.consent.$get();
  await api.onboarding.consent.$get();
  const [a, b] = traceIds();
  expect(a).not.toBe(b);
});

test('the idempotency key is passed through as is, not overwritten by trace — the server relies on it to detect replays', async () => {
  await api.onboarding.consent.$get(undefined, {
    init: { headers: { 'Idempotency-Key': 'idem-keep' } },
  });
  expect(sent[0]?.get('Idempotency-Key')).toBe('idem-keep');
});

test('Response → the same id can be recovered on throw (with idempotency key)', async () => {
  // This step is the seam of the whole chain: the throw site only has res,
  // and only the WeakMap lets it recover the trace id and put it on the error
  // object, so the frontend's reported event matches the server's.
  // If broken, each end carries its own id, as if nothing were done
  const res = await api.onboarding.consent.$get(undefined, {
    init: { headers: { 'Idempotency-Key': 'idem-roundtrip' } },
  });
  expect(requestTraceId(res as unknown as Response)).toBe('idem-roundtrip');
});

test('Response → the same id can be recovered on throw (without idempotency key)', async () => {
  const res = await api.onboarding.consent.$get();
  expect(requestTraceId(res as unknown as Response)).toMatch(/^[0-9a-f-]{36}$/);
});
