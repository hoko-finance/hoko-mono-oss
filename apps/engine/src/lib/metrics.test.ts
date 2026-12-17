import { beforeEach, describe, expect, mock, test } from 'bun:test';

/**
 * Intercept the reporting exit and test only the aggregation logic (the real
 * exit is a no-op under NODE_ENV=test anyway)
 */
const sent: Array<{ event: string; props: Record<string, unknown> }> = [];
mock.module('@hoko/telemetry', () => ({
  trackEvent: (event: string, props: Record<string, unknown>) =>
    void sent.push({ event, props }),
}));

const {
  beginCycle,
  incr,
  measureTask,
  resetEngineMetrics,
  stopEngineHeartbeat,
} = await import('./metrics');

beforeEach(() => {
  sent.length = 0;
  resetEngineMetrics();
});

const flush = () => stopEngineHeartbeat();
const heartbeats = () => sent.filter((s) => s.event === 'engine_heartbeat');
const events = () => sent.filter((s) => s.event !== 'engine_heartbeat');

describe('discrete tasks: one event per run', () => {
  test('success → <task>_succeeded, with duration_ms and custom properties', async () => {
    await measureTask(
      'conditional_orders',
      'conditional_order_execute',
      async () => 'x',
      {
        discrete: true,
        props: () => ({ exchange: 'okx', spec_kind: 'entry' }),
      },
    );
    expect(events()).toHaveLength(1);
    expect(events()[0]?.event).toBe('conditional_order_execute_succeeded');
    expect(events()[0]?.props).toMatchObject({
      exchange: 'okx',
      spec_kind: 'entry',
      module: 'conditional_orders',
    });
    expect(typeof events()[0]?.props.duration_ms).toBe('number');
  });

  test('failure → <task>_failed, and the error is still thrown', async () => {
    // Must never swallow errors: that would disable upstream retries, failure
    // finalization and alerts
    const boom = new Error('boom');
    await expect(
      measureTask(
        'propagation',
        'propagation_run',
        async () => {
          throw boom;
        },
        { discrete: true },
      ),
    ).rejects.toThrow('boom');
    expect(events().map((e) => e.event)).toEqual(['propagation_run_failed']);
  });

  test('a property evaluator that throws does not stop the event from being sent', async () => {
    await measureTask('m', 'some_task', async () => 1, {
      discrete: true,
      props: () => {
        throw new Error('bad props');
      },
    });
    expect(events().map((e) => e.event)).toEqual(['some_task_succeeded']);
  });
});

describe('high-frequency loops: aggregated only, not one event each', () => {
  test('100 cycles produce only 1 heartbeat', async () => {
    for (let i = 0; i < 100; i++) {
      await measureTask(
        'conditional_orders',
        'conditional_order_poll',
        async () => i,
      );
    }
    expect(events()).toEqual([]); // discrete off → no discrete events at all
    flush();
    expect(heartbeats()).toHaveLength(1);
    expect(heartbeats()[0]?.props).toMatchObject({
      module: 'conditional_orders',
      task: 'conditional_order_poll',
      count: 100,
      ok_count: 100,
      failed_count: 0,
    });
  });

  test('successes and failures are counted separately — without a denominator there is no success rate', async () => {
    for (let i = 0; i < 7; i++) {
      await measureTask('m', 't', async () => i).catch(() => {});
    }
    for (let i = 0; i < 3; i++) {
      await measureTask('m', 't', async () => {
        throw new Error('x');
      }).catch(() => {});
    }
    flush();
    expect(heartbeats()[0]?.props).toMatchObject({
      count: 10,
      ok_count: 7,
      failed_count: 3,
    });
  });

  test('beginCycle: try/finally-style loops are counted too', () => {
    const done = beginCycle('m', 'loop');
    done();
    beginCycle('m', 'loop')('failed');
    flush();
    expect(heartbeats()[0]?.props).toMatchObject({
      count: 2,
      ok_count: 1,
      failed_count: 1,
    });
  });

  test('calling done() twice counts once', () => {
    const done = beginCycle('m', 'loop');
    done();
    done();
    done();
    flush();
    expect(heartbeats()[0]?.props).toMatchObject({ count: 1 });
  });

  test('incr: pure counter series (things with no notion of duration)', () => {
    incr('market_data', 'ticker_published', 500);
    incr('market_data', 'ticker_published', 250);
    flush();
    expect(heartbeats()[0]?.props).toMatchObject({ count: 750 });
  });
});

describe('heartbeats double as liveness probes', () => {
  test('once a series has appeared it keeps reporting count=0 even without activity', async () => {
    await measureTask('m', 't', async () => 1);
    flush();
    expect(heartbeats()[0]?.props).toMatchObject({ count: 1 });

    // Nothing happened in the second window: it must still emit a 0 rather
    // than "no data" — a stopped loop and all-fine look identical on a chart,
    // and this 0 is the only difference
    sent.length = 0;
    flush();
    expect(heartbeats()).toHaveLength(1);
    expect(heartbeats()[0]?.props).toMatchObject({ count: 0, ok_count: 0 });
  });

  test('resets after each window is sent; never carries counts from the previous window', async () => {
    await measureTask('m', 't', async () => 1);
    flush();
    sent.length = 0;
    await measureTask('m', 't', async () => 1);
    flush();
    expect(heartbeats()[0]?.props).toMatchObject({ count: 1 });
  });
});

describe('duration percentiles', () => {
  test('p50 / p95 / max are all produced and monotonic', async () => {
    for (let i = 0; i < 50; i++) {
      await measureTask('m', 'slow', async () => {
        const until = performance.now() + (i % 5);
        while (performance.now() < until) {
          /* busy-wait to create a measurable duration difference */
        }
      });
    }
    flush();
    const p = heartbeats()[0]?.props as {
      p50_ms: number;
      p95_ms: number;
      max_ms: number;
    };
    expect(p.p50_ms).toBeLessThanOrEqual(p.p95_ms);
    expect(p.p95_ms).toBeLessThanOrEqual(p.max_ms);
  });
});
