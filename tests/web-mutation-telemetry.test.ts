/**
 * Locks down the routing of mutation lifecycles → funnel events / error
 * reports (mutationTelemetry in apps/web/src/lib/telemetry-policy.ts).
 *
 * Every way this logic breaks is **silent**:
 * - One `*_failed` too few → that funnel step's drop-off rate is permanently
 *   understated, and nobody can tell;
 * - Business events also blocked behind isExpectedFailure → "how many people
 *   were stopped by insufficient balance" drops straight to zero, which was
 *   the original motivation for the funnel;
 * - Conversely, sending 422s to Error tracking too → hundreds of "余额不足"
 *   (insufficient balance) a day bury real failures.
 *
 * None of them raise errors or affect features; only tests can pin them.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../apps/web/src/lib/privy-token', () => ({
  getAccessToken: async () => null,
  providePrivyTokenSource: () => {},
}));

const { mutationTelemetry } = await import(
  '../apps/web/src/lib/telemetry-policy'
);
const { useSessionStore } = await import('../apps/web/src/lib/auth');

let tracked: Array<{ event: string; props?: Record<string, unknown> }> = [];
let captured: unknown[] = [];
let capturedProps: Record<string, unknown>[] = [];
const emit = {
  track: (event: string, props?: Record<string, unknown>) =>
    void tracked.push({ event, props }),
  capture: (error: unknown, props: Record<string, unknown>) => {
    captured.push(error);
    capturedProps.push(props);
  },
};
const t = mutationTelemetry(emit);
const KEY = ['perp_order'] as const;

beforeEach(() => {
  tracked = [];
  captured = [];
  capturedProps = [];
  useSessionStore.getState().clearExpired();
});

describe('the three funnel steps', () => {
  test('submit → perp_order_submitted', () => {
    t.onMutate(KEY);
    expect(tracked.map((x) => x.event)).toEqual(['perp_order_submitted']);
  });

  test('success → perp_order_succeeded', () => {
    t.onSuccess(KEY);
    expect(tracked.map((x) => x.event)).toEqual(['perp_order_succeeded']);
  });

  test('failure → perp_order_failed, with error code and trace_id', () => {
    t.onError(
      Object.assign(new Error('可用保证金不足'), {
        status: 422,
        code: 'insufficient_margin',
        traceId: 'idem-abc',
      }),
      KEY,
    );
    expect(tracked).toEqual([
      {
        event: 'perp_order_failed',
        props: { error_code: 'insufficient_margin', trace_id: 'idem-abc' },
      },
    ]);
  });

  test('mutations without a mutationKey stay out of the funnel (notification read, terms consent, etc.)', () => {
    t.onMutate(undefined);
    t.onSuccess(undefined);
    t.onError(new Error('x'), undefined);
    expect(tracked).toEqual([]);
  });
});

describe('funnel events and error reports are two separate things', () => {
  test('422 business rejection: into the funnel, not into Error tracking', () => {
    t.onError(
      Object.assign(new Error('余额不足'), { status: 422, code: 'no_margin' }),
      KEY,
    );
    expect(tracked.map((x) => x.event)).toEqual(['perp_order_failed']);
    expect(captured).toEqual([]);
  });

  test('502 upstream failure: into both', () => {
    const err = Object.assign(new Error('交易所不可用'), {
      status: 502,
      code: 'exchange_unavailable',
    });
    t.onError(err, KEY);
    expect(tracked.map((x) => x.event)).toEqual(['perp_order_failed']);
    expect(captured).toEqual([err]);
  });

  test('reported events carry the HTTP status and error code (#861: the same "sync failed" must distinguish 502 / 504 / 429)', () => {
    t.onError(
      Object.assign(new Error('同步失败'), { status: 504, traceId: 'req-1' }),
      KEY,
    );
    expect(capturedProps).toHaveLength(1);
    expect(capturedProps[0]).toMatchObject({
      status: 504,
      trace_id: 'req-1',
      kind: 'mutation',
    });
    // Errors without a status (network-layer TypeError): the field is
    // undefined; don't invent one
    t.onError(new TypeError('Load failed'), KEY);
    expect(capturedProps[1]?.status).toBeUndefined();
    expect(capturedProps[1]?.error_code).toBe('TypeError');
  });

  test('session expired: into the funnel (this step really did not get through), not into Error tracking', () => {
    useSessionStore.getState().markExpired();
    t.onError(new Error('unauthorized'), KEY);
    expect(tracked.map((x) => x.event)).toEqual(['perp_order_failed']);
    expect(captured).toEqual([]);
  });
});

describe('event names follow the [object]_[action] convention', () => {
  test.each([
    ['perp_order', 'perp_order_submitted'],
    ['option_position_close', 'option_position_close_submitted'],
    ['tpsl_template_create', 'tpsl_template_create_submitted'],
  ])('%s → %s', (key, expected) => {
    t.onMutate([key]);
    expect(tracked[0]?.event).toBe(expected);
    // All lowercase with underscores, at least two segments
    expect(expected).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/);
  });
});
