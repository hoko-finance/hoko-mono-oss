/**
 * Locks down the frontend error reporting filter
 * (apps/web/src/lib/telemetry-policy.ts).
 *
 * This rule decides what's visible in PostHog's Error tracking, and **its
 * failure in either direction has no symptom**: too loose, and hundreds of
 * "余额不足" (insufficient balance) a day bury real failures until nobody
 * looks at that list seriously anymore; too tight (say, casually filing 5xx
 * under "expected" too), and when an exchange really breaks there's nothing
 * there, while such incidents can only be discovered through reports — users
 * won't come to you over one "try again later".
 *
 * Both directions are silent and no feature test notices, hence mechanizing
 * it here.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (no test script, no DOM environment), and running with the root `bun test`
 * is easiest; same reasons as tests/web-session-expiry.test.ts.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../apps/web/src/lib/privy-token', () => ({
  getAccessToken: async () => null,
  providePrivyTokenSource: () => {},
}));

const { isExpectedFailure, queryErrorThrottle } = await import(
  '../apps/web/src/lib/telemetry-policy'
);
const { useSessionStore } = await import('../apps/web/src/lib/auth');

beforeEach(() => useSessionStore.getState().clearExpired());

describe('not to be reported: expected failures', () => {
  test('422 business rejections are not reported — insufficient balance is a normal outcome of user action, not a fault', () => {
    // Shape copied from PerpRequestError / OrderError: the check is a
    // duck-typed status
    expect(
      isExpectedFailure(
        Object.assign(new Error('可用保证金不足'), {
          status: 422,
          code: 'insufficient_margin',
        }),
      ),
    ).toBe(true);
  });

  test('expired session is not reported — AuthGate sends the user back to login; it is a state transition', () => {
    useSessionStore.getState().markExpired();
    expect(isExpectedFailure(new Error('anything'))).toBe(true);
  });

  test('AbortError is not reported — cancellation from page switches/component unmount', () => {
    expect(isExpectedFailure(new DOMException('aborted', 'AbortError'))).toBe(
      true,
    );
  });

  test('missing Privy token is not reported — that is network jitter, not judged as session expiry (see lib/api.ts)', () => {
    const e = new Error('登录凭证获取失败');
    e.name = 'AuthTokenUnavailableError';
    expect(isExpectedFailure(e)).toBe(true);
  });
});

describe('must be reported: real faults', () => {
  test('502 upstream failures are reported — "the exchange is in trouble" is exactly what most needs to be seen', () => {
    expect(
      isExpectedFailure(
        Object.assign(new Error('交易所暂时不可用'), {
          status: 502,
          code: 'exchange_unavailable',
        }),
      ),
    ).toBe(false);
  });

  test('500 server errors are reported', () => {
    expect(
      isExpectedFailure(Object.assign(new Error('boom'), { status: 500 })),
    ).toBe(false);
  });

  test('429 rate limits are reported — hitting the rate limit means something is spamming, not a normal operation outcome', () => {
    expect(
      isExpectedFailure(Object.assign(new Error('too many'), { status: 429 })),
    ).toBe(false);
  });

  test('bare Errors without status are reported (render-time throws, code bugs)', () => {
    expect(isExpectedFailure(new TypeError('x is not a function'))).toBe(false);
  });

  test('status as the string "422" does not count — strict equality, avoiding false matches', () => {
    expect(
      isExpectedFailure(Object.assign(new Error('x'), { status: '422' })),
    ).toBe(false);
  });

  test('null / undefined do not blow up', () => {
    expect(isExpectedFailure(null)).toBe(false);
    expect(isExpectedFailure(undefined)).toBe(false);
  });
});

/**
 * #334: polling no longer stops while offline, so $exceptions with the same
 * root cause flood in. Throttling samples per window rather than deduping —
 * deduping would also suppress the trend of real failures like "the whole
 * backend returns 500".
 */
describe('queryErrorThrottle: samples per window, not dedupe', () => {
  /** An injectable fake clock, so tests don't really sleep 60 seconds */
  function at(t: { ms: number }) {
    return queryErrorThrottle({ windowMs: 60_000, now: () => t.ms });
  }

  test('the first in a window is reported, the rest suppressed', () => {
    const t = { ms: 0 };
    const th = at(t);
    expect(th.admit('tickers|TypeError')).toEqual({ suppressed: 0 });
    t.ms = 10_000;
    expect(th.admit('tickers|TypeError')).toBeNull();
    t.ms = 59_999;
    expect(th.admit('tickers|TypeError')).toBeNull();
  });

  test('after the window rolls over, report one more carrying the count suppressed in between', () => {
    const t = { ms: 0 };
    const th = at(t);
    th.admit('tickers|TypeError');
    for (const ms of [2_000, 4_000, 6_000]) {
      t.ms = ms;
      th.admit('tickers|TypeError');
    }
    t.ms = 60_000;
    expect(th.admit('tickers|TypeError')).toEqual({ suppressed: 3 });
  });

  test('continuous faults leave one per window — the trend must not be suppressed away (this is why it is not dedupe)', () => {
    const t = { ms: 0 };
    const th = at(t);
    const emitted: number[] = [];
    for (let ms = 0; ms <= 300_000; ms += 5_000) {
      t.ms = ms;
      if (th.admit('tickers|TypeError')) emitted.push(ms);
    }
    // 0 / 60s / 120s / 180s / 240s / 300s — exactly one per minute
    expect(emitted).toEqual([0, 60_000, 120_000, 180_000, 240_000, 300_000]);
  });

  test('different endpoints and rejection reasons each get their own window, never masking each other', () => {
    const t = { ms: 0 };
    const th = at(t);
    expect(th.admit('tickers|TypeError')).not.toBeNull();
    expect(th.admit('perp-positions|TypeError')).not.toBeNull();
    expect(th.admit('tickers|HTTPError')).not.toBeNull();
    // Only the same key is suppressed
    expect(th.admit('tickers|TypeError')).toBeNull();
  });

  test('the suppressed count resets after the catch-up report, not accumulating into the next window', () => {
    const t = { ms: 0 };
    const th = at(t);
    th.admit('k');
    t.ms = 1_000;
    th.admit('k');
    t.ms = 60_000;
    expect(th.admit('k')).toEqual({ suppressed: 1 });
    t.ms = 120_000;
    expect(th.admit('k')).toEqual({ suppressed: 0 });
  });
});
