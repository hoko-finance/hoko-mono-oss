import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  annotateTelemetryContext,
  currentTelemetryContext,
  currentTraceId,
  traceMiddleware,
  withTelemetryContext,
} from './trace';

/**
 * A minimal app with only traceMiddleware: doesn't import src/app.ts — that
 * would also spin up DB / Redis / the ws hub and keep the test process from
 * exiting. What's verified here is the middleware and AsyncLocalStorage
 * itself.
 */
function appWith(handler: () => unknown) {
  const app = new Hono();
  app.use('*', traceMiddleware);
  app.get('/t', (c) => c.json({ seen: handler() }));
  return app;
}

const hit = (app: Hono, headers: Record<string, string> = {}) =>
  app.fetch(new Request('http://x/t', { headers }));

describe('tracing: source and validation of the trace id', () => {
  test('uses a valid id sent by the frontend; order requests send the idempotency key itself', async () => {
    const app = appWith(() => currentTraceId());
    const res = await hit(app, { 'X-Request-Id': 'idem-abc_123' });
    expect(await res.json()).toEqual({ seen: 'idem-abc_123' });
    // Written back as a response header: when a user reports a problem they
    // hand you this id, locating every event on both ends at once
    expect(res.headers.get('x-request-id')).toBe('idem-abc_123');
  });

  test('generates one when absent, consistent throughout the request', async () => {
    const app = appWith(() => currentTraceId());
    const res = await hit(app);
    const { seen } = (await res.json()) as { seen: string };
    expect(seen).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get('x-request-id')).toBe(seen);
  });

  test.each([
    ['超长（>64）', 'x'.repeat(65)],
    ['带空格与尖括号（注入形）', 'abc <script>'],
    ['空串', ''],
    ['带路径分隔符', 'a/b'],
  ])(
    'invalid ids are always discarded and replaced by a generated one: %s',
    async (_label, forged) => {
      // The value comes from the client and is written verbatim into report
      // properties; without validation anyone could stuff arbitrary content
      // into our observability data. Discard rather than reject the request: a
      // broken trace id shouldn't make an order fail
      const app = appWith(() => currentTraceId());
      const res = await hit(app, { 'X-Request-Id': forged });
      const { seen } = (await res.json()) as { seen: string };
      expect(seen).not.toBe(forged);
      expect(seen).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.status).toBe(200);
    },
  );

  test('concurrent requests are independent; if ALS leaked, traces would be attributed to the wrong people', async () => {
    const app = new Hono();
    app.use('*', traceMiddleware);
    app.get('/t', async (c) => {
      // Read deliberately after an await: ALS must cross async boundaries,
      // otherwise deep log calls can't get it
      await new Promise((r) => setTimeout(r, Math.random() * 20));
      return c.json({ seen: currentTraceId() });
    });
    const ids = ['t-aaa', 't-bbb', 't-ccc', 't-ddd'];
    const seen = await Promise.all(
      ids.map(async (id) => {
        const res = await hit(app, { 'X-Request-Id': id });
        return ((await res.json()) as { seen: string }).seen;
      }),
    );
    expect(seen).toEqual(ids);
  });

  test('unavailable outside a request context (timers / startup); must not leak into the previous request', () => {
    expect(currentTraceId()).toBeUndefined();
  });
});

describe('per-account reporting context (#411)', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  test('within a request: requireAuth fills in the identity in place; accounts use a nested context restored on exit', async () => {
    const app = appWith(() => {
      annotateTelemetryContext({ userId: 'did:privy:u1' });
      const inner = withTelemetryContext({ account_id: A }, () =>
        currentTelemetryContext(),
      );
      return { inner, after: currentTelemetryContext() };
    });
    const res = await hit(app, { 'X-Request-Id': 'req-1' });
    const { seen } = (await res.json()) as {
      seen: { inner: Record<string, unknown>; after: Record<string, unknown> };
    };
    // The nested context inherits the outer trace_id and identity
    expect(seen.inner).toEqual({
      trace_id: 'req-1',
      userId: 'did:privy:u1',
      account_id: A,
    });
    expect(seen.after).toEqual({ trace_id: 'req-1', userId: 'did:privy:u1' });
  });

  test('concurrent sibling accounts do not overwrite each other (the shape of the per-account Promise.all in the equity summary)', async () => {
    const seen = await Promise.all(
      [A, B].map((id) =>
        withTelemetryContext({ account_id: id }, async () => {
          await new Promise((r) => setTimeout(r, id === A ? 10 : 0));
          return currentTelemetryContext()?.account_id;
        }),
      ),
    );
    expect(seen).toEqual([A, B]);
  });

  test('request-less paths such as timers: start a fresh context with a new trace_id', () => {
    expect(currentTelemetryContext()).toBeUndefined();
    const ctx = withTelemetryContext({ account_id: A }, () =>
      currentTelemetryContext(),
    );
    expect(ctx?.account_id).toBe(A);
    expect(ctx?.trace_id).toMatch(/^[0-9a-f-]{36}$/);
    // Undefined keys aren't written, so they don't overwrite values already
    // in the outer context
    expect(ctx && 'userId' in ctx).toBe(false);
  });

  /**
   * Exchange errors are reported via queueMicrotask when NormalizedError is
   * constructed (adapters' core/errors.ts). If microtasks didn't inherit the
   * context at enqueue time, account and identity would be lost entirely on
   * exactly the most important class of exceptions — locked down by testing
   * on Bun.
   */
  test('queueMicrotask can read the account from when it was queued', async () => {
    const got = await withTelemetryContext(
      { account_id: A },
      () =>
        new Promise<string | undefined>((resolve) => {
          queueMicrotask(() => resolve(currentTelemetryContext()?.account_id));
        }),
    );
    expect(got).toBe(A);
  });

  test('annotate is a no-op outside a context', () => {
    annotateTelemetryContext({ userId: 'did:privy:x' });
    expect(currentTelemetryContext()).toBeUndefined();
  });
});
