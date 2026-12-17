/**
 * Locks down the frontend's "when is the login judged expired" check (the
 * fetch wrapper in apps/web/src/lib/api.ts).
 *
 * Background: judging the session expired here triggers irreversible,
 * user-visible actions — AuthGate forces a logout immediately,
 * `queryClient.clear()` wipes the whole site's cache, and the site switches to
 * the login page. In an earlier implementation, whenever `getAccessToken()`
 * failed to return a token once (a hiccup in Privy's refresh request, an ad
 * blocker intercepting it, or exceeding the 8s cap), the request went out
 * without `Authorization`, the server inevitably returned 401, and a user in
 * the middle of placing an order got kicked back to the login page. "Can't get
 * a credential" and "the credential is really revoked" look identical in
 * getAccessToken's return value, and a single 401 can't tell them apart.
 *
 * So the check is narrowed to: **send with a token, rejected, refetch the
 * token and resend, rejected again** — only two 401s count. Each of these four
 * steps is easily erased in a later refactor (one retry fewer, the throw
 * changed back to notifyUnauthorized, token-less 401s counted too), and once
 * erased no feature test notices anything; only production users get
 * mysteriously logged out. Hence mechanizing it here.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (no test script, no DOM environment dependency), and this test only needs
 * bun's module mocks + a fake fetch, easiest to run with the root `bun test`.
 *
 * One implicit precondition: the two imported web modules may reference each
 * other only by relative paths. bun applies paths mapping only to "files
 * covered by the cwd's tsconfig", and apps/web files pulled in from here
 * aren't covered, so `@/lib/...` never resolves (noted at api.ts's import).
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

// AUTH_ENABLED is a build-time constant evaluated at module load; an empty
// value sends the whole client down the dev fallback bypass (none of the
// branches this file asserts would run). Setting the env var is necessary but
// **not sufficient**: see below.
process.env.VITE_PRIVY_APP_ID = 'test-app';

/**
 * Values returned by successive getAccessToken() calls (a Promise means "hangs
 * and never returns")
 */
let tokenQueue: Array<string | null | Promise<string | null>> = [];

mock.module('../apps/web/src/lib/privy-token', () => ({
  getAccessToken: async () => tokenQueue.shift() ?? null,
  providePrivyTokenSource: () => {},
}));

/**
 * A whole `bun test` run **shares one module registry**, and `AUTH_ENABLED`
 * is computed only once, when auth.ts is evaluated. If any test file that ran
 * earlier imported auth.ts (`web-mutation-telemetry` only takes
 * `useSessionStore`, which still counts), it is already fixed to false per the
 * env vars **at that time** — setting `process.env` in this file is too late.
 *
 * The symptom is highly misleading: **running this file alone, all 7 pass;
 * in a full run, 6 fail**, and the failures look like the code under test is
 * broken (no Authorization, no throw on 401), not like an environment issue.
 * Instead of relying on an implicit "who imports first" order, rewrite it
 * explicitly: `mock.module` also patches modules already in the registry, and
 * api.ts's `import { AUTH_ENABLED }` is a live binding that follows along.
 */
const actualAuth = await import('../apps/web/src/lib/auth');
mock.module('../apps/web/src/lib/auth', () => ({
  ...actualAuth,
  AUTH_ENABLED: true,
}));

const { api } = await import('../apps/web/src/lib/api');
// Use the real module's store: the notifyUnauthorized api.ts gets also comes
// from it (the rewrite above replaced only the AUTH_ENABLED export), so both
// sides read and write the same store
const { useSessionStore } = actualAuth;

/** The Authorization sent with each request (null = no token on that one) */
let sent: Array<string | null> = [];
/** Status codes the fake fetch returns in order */
let responses: number[] = [];
/** Body of each response, in order (default '{}') */
let bodies: string[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  sent = [];
  responses = [];
  bodies = [];
  tokenQueue = [];
  useSessionStore.getState().clearExpired();
  useSessionStore.getState().clearAccountDeleted();
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get('Authorization'));
    return new Response(bodies.shift() ?? '{}', {
      status: responses.shift() ?? 200,
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const call = () => api.onboarding.consent.$get();
const expired = () => useSessionStore.getState().expired;

test('normal path: send once with the token and stop', async () => {
  tokenQueue = ['tok-1'];
  const res = await call();
  expect(res.status).toBe(200);
  expect(sent).toEqual(['Bearer tok-1']);
  expect(expired()).toBe(false);
});

test('still sends without a token (no Authorization)', async () => {
  // Don't skip sending just because no token is available: public market
  // data endpoints need no auth and should keep working while Privy hiccups
  tokenQueue = [null];
  const res = await call();
  expect(res.status).toBe(200);
  expect(sent).toEqual([null]);
  expect(expired()).toBe(false);
});

test('401 without a token: throws, not judged expired, no retry', async () => {
  // This request carried no credential at all; the server rejecting it is
  // inevitable and says nothing about the credential being revoked
  tokenQueue = [null];
  responses = [401];
  const err = await call().catch((e: unknown) => e);
  expect((err as Error).name).toBe('AuthTokenUnavailableError');
  expect(sent.length).toBe(1);
  expect(expired()).toBe(false);
});

test('401 with a token → fetch the token again and resend; success means not expired', async () => {
  // Server-side token verification must reach Privy's JWKS, and a hiccup on
  // that hop is a 401 too; if the local token just expired, refetching gets
  // the renewed value
  tokenQueue = ['stale', 'fresh'];
  responses = [401, 200];
  const res = await call();
  expect(res.status).toBe(200);
  expect(sent).toEqual(['Bearer stale', 'Bearer fresh']);
  expect(expired()).toBe(false);
});

test('session judged expired only when both calls get 401', async () => {
  tokenQueue = ['dead', 'dead'];
  responses = [401, 401];
  const res = await call();
  // Widened to number in the assertion: the hono client pins this endpoint's
  // response type to 200, while what's asserted here is exactly the path
  // where it can't return 200
  expect(res.status as number).toBe(401);
  expect(sent.length).toBe(2);
  expect(expired()).toBe(true);
});

test('401 account_deleted (#2333): definitive at once — no resend, flagged as deleted, not as expired', async () => {
  // The token was accepted; its account is gone. Resending can't change
  // that, and calling it "expired" would send the person to a login that
  // lands right back on the deleted identity
  tokenQueue = ['tok', 'tok'];
  responses = [401];
  bodies = [JSON.stringify({ error: 'account_deleted' })];
  const res = await call();
  expect(res.status as number).toBe(401);
  // The caller still reads the untouched body
  expect((await res.json()) as unknown).toEqual({ error: 'account_deleted' });
  expect(sent.length).toBe(1);
  expect(useSessionStore.getState().accountDeleted).toBe(true);
  expect(expired()).toBe(false);
});

test('token unavailable after a 401: throws instead of judging expired', async () => {
  // For a truly revoked session the Privy SDK flips authenticated to false
  // itself, and AuthGate still sends the user to the login page — better to
  // lose one expiry notice than to log someone out wrongly
  tokenQueue = ['stale', null];
  responses = [401];
  const err = await call().catch((e: unknown) => e);
  expect((err as Error).name).toBe('AuthTokenUnavailableError');
  expect(sent.length).toBe(1);
  expect(expired()).toBe(false);
});

test('when getAccessToken hangs, the request is still sent after the capped wait', async () => {
  // Getting the token stalls before fetch, and the AbortSignal.timeout each
  // query attaches to init.signal has no listener (the signal is only
  // listened to once fetch really starts); without this cap the whole site
  // stays pending forever. Deliberately waits the real TOKEN_TIMEOUT_MS (8s):
  // that constant is the check itself
  tokenQueue = [new Promise<string | null>(() => {})];
  const started = performance.now();
  const res = await call();
  const elapsed = performance.now() - started;
  expect(res.status).toBe(200);
  expect(sent).toEqual([null]);
  expect(elapsed).toBeGreaterThan(7_500);
  expect(elapsed).toBeLessThan(10_000);
}, 15_000);
