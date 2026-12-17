import { describe, expect, test } from 'bun:test';
import {
  type AccountSyncSample,
  classifyAccountSync,
  createSchedulerMetrics,
  logSlowSync,
  percentile,
  SCHEDULED_PASS_EVENT,
  SLOW_ACCOUNT_SYNC_MS,
  summarizeScheduledPass,
} from './scheduler-metrics';
import type { SegmentClock } from './segment-clock';

/**
 * #834: per-pass observability for the two scheduled fallback syncs. The
 * stats logic is pure functions + a small object with injected dependencies;
 * @hoko/telemetry isn't mocked here (bun test's module registry is globally
 * shared, and a mock would leak into other tests).
 */

const BASE = {
  scheduler: 'perp' as const,
  exchanges: ['okx', 'bitget', 'deribit'],
  intervalMs: 60_000,
  concurrency: 6,
};

function harness(
  now = { t: 0 },
  triggeredSkips?: () => Readonly<Record<string, number>>,
) {
  const events: { event: string; props: Record<string, unknown> }[] = [];
  const warns: string[] = [];
  const metrics = createSchedulerMetrics(
    { ...BASE, tag: '[perp-sync]', triggeredSkips },
    {
      track: (event, props) => events.push({ event, props }),
      warn: (msg) => warns.push(msg),
      now: () => now.t,
    },
  );
  return { metrics, events, warns, now };
}

describe('classifyAccountSync', () => {
  const CALLED_AT = 1_000_000;

  test('a throw (caught as null by the scheduler) records a failure', () => {
    expect(classifyAccountSync(null, CALLED_AT)).toBe('failed');
  });

  test('real sync: syncedAt not earlier than the call start, records ok', () => {
    expect(classifyAccountSync({ syncedAt: CALLED_AT }, CALLED_AT)).toBe('ok');
    expect(
      classifyAccountSync({ syncedAt: CALLED_AT + 2_074 }, CALLED_AT),
    ).toBe('ok');
  });

  test('throttled response: syncedAt earlier than the call start (or never succeeded) records throttled (review 1/3)', () => {
    expect(
      classifyAccountSync({ syncedAt: CALLED_AT - 5_000 }, CALLED_AT),
    ).toBe('throttled');
    expect(classifyAccountSync({}, CALLED_AT)).toBe('throttled');
  });

  test('auth fault codes record blocked, not failed (review 2/3)', () => {
    // During backoff autoSyncBlockedBy returns the code produced by
    // authFailureCode, without syncedAt
    expect(classifyAccountSync({ error: 'invalid_key' }, CALLED_AT)).toBe(
      'blocked',
    );
    expect(classifyAccountSync({ error: 'ip_rejected' }, CALLED_AT)).toBe(
      'blocked',
    );
  });

  test('rate_limited is a separate column; other errors record failures', () => {
    expect(
      classifyAccountSync(
        { error: 'exchange_unavailable', errorDetail: 'rate_limited' },
        CALLED_AT,
      ),
    ).toBe('rate_limited');
    expect(
      classifyAccountSync(
        { error: 'exchange_unavailable', errorDetail: 'timeout' },
        CALLED_AT,
      ),
    ).toBe('failed');
    expect(classifyAccountSync({ error: 'account_not_found' }, CALLED_AT)).toBe(
      'failed',
    );
  });
});

describe('percentile', () => {
  test('nearest rank, same basis as the engine heartbeat', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(sorted, 50)).toBe(51);
    expect(percentile(sorted, 95)).toBe(96);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeUndefined();
  });
});

describe('summarizeScheduledPass', () => {
  const samples: AccountSyncSample[] = [
    { exchange: 'okx', ms: 1_000, outcome: 'ok' },
    { exchange: 'okx', ms: 3_000, outcome: 'rate_limited' },
    { exchange: 'bitget', ms: 2_000, outcome: 'failed' },
    { exchange: 'okx', ms: SLOW_ACCOUNT_SYNC_MS + 1, outcome: 'ok' },
  ];

  test('reported fields are complete', () => {
    const props = summarizeScheduledPass({
      ...BASE,
      samples,
      passMs: 20_000.4,
      targetsMs: 120.6,
      skippedTicks: 0,
      passFailed: false,
    });
    expect(props).toEqual({
      scheduler: 'perp',
      accounts: 4,
      accounts_okx: 3,
      accounts_bitget: 1,
      // Exchanges not scanned this pass also emit 0: otherwise the curve breaks
      // and "no data" can't be told from "0 accounts"
      accounts_deribit: 0,
      ok_count: 2,
      failed_count: 1,
      rate_limited_count: 1,
      throttled_count: 0,
      blocked_count: 0,
      slow_account_count: 1,
      pass_failed: false,
      pass_ms: 20_000,
      targets_ms: 121,
      account_p50_ms: 3_000,
      account_p95_ms: SLOW_ACCOUNT_SYNC_MS + 1,
      account_max_ms: SLOW_ACCOUNT_SYNC_MS + 1,
      skipped_ticks: 0,
      drifted: false,
      interval_ms: 60_000,
      concurrency: 6,
    });
  });

  test('durations are whole milliseconds (performance.now has decimals; a local dev run once saw max unrounded)', () => {
    const props = summarizeScheduledPass({
      ...BASE,
      samples: [{ exchange: 'okx', ms: 1333.306666, outcome: 'ok' }],
      passMs: 1387.2,
      targetsMs: 53.9,
      skippedTicks: 0,
      passFailed: false,
    });
    expect(props.account_max_ms).toBe(1333);
    expect(props.account_p95_ms).toBe(1333);
    expect(props.pass_ms).toBe(1387);
  });

  test('throttled / backoff samples are only counted, not included in duration percentiles (review 1/3, 2/3)', () => {
    // The shape the review reproduced: 1 real sync of 2074ms + two throttled
    // ones of 2ms each right after
    const props = summarizeScheduledPass({
      ...BASE,
      samples: [
        { exchange: 'bitget', ms: 2_074, outcome: 'ok' },
        { exchange: 'bitget', ms: 2, outcome: 'throttled' },
        { exchange: 'bitget', ms: 2, outcome: 'throttled' },
        { exchange: 'okx', ms: 1, outcome: 'blocked' },
      ],
      passMs: 2_100,
      targetsMs: 20,
      skippedTicks: 0,
      passFailed: false,
    });
    expect(props.accounts).toBe(4);
    expect(props.ok_count).toBe(1);
    expect(props.failed_count).toBe(0);
    expect(props.throttled_count).toBe(2);
    expect(props.blocked_count).toBe(1);
    expect(props.account_p50_ms).toBe(2_074);
    expect(props.account_p95_ms).toBe(2_074);
    expect(props.account_max_ms).toBe(2_074);
  });

  test('no accounts still emits the event, with counts 0 and percentiles omitted', () => {
    const props = summarizeScheduledPass({
      ...BASE,
      samples: [],
      passMs: 15,
      targetsMs: 15,
      skippedTicks: 0,
      passFailed: false,
    });
    expect(props.accounts).toBe(0);
    expect(props.accounts_okx).toBe(0);
    expect(props.ok_count).toBe(0);
    expect(props.account_p50_ms).toBeUndefined();
    expect(props.account_p95_ms).toBeUndefined();
    expect(props.account_max_ms).toBeUndefined();
  });

  test('a pass exceeding the interval is drifted', () => {
    const at = (passMs: number) =>
      summarizeScheduledPass({
        ...BASE,
        samples: [],
        passMs,
        targetsMs: 0,
        skippedTicks: 0,
        passFailed: false,
      }).drifted;
    expect(at(60_000)).toBe(false);
    expect(at(60_001)).toBe(true);
  });
});

describe('createSchedulerMetrics', () => {
  test('ticks while the previous pass is unfinished count as skipped, reset after the event of that pass is emitted', async () => {
    const { metrics, events } = harness();
    // Mimic the scheduler: first tick starts a pass, two more ticks arrive
    // before it finishes
    let finish!: () => void;
    const pass = new Promise<void>((r) => {
      finish = r;
    }).then(() => metrics.report([], 130_000, 10));
    metrics.noteSkippedTick();
    metrics.noteSkippedTick();
    finish();
    await pass;
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe(SCHEDULED_PASS_EVENT);
    expect(events[0]?.props.skipped_ticks).toBe(2);

    metrics.report([], 1_000, 10);
    expect(events[1]?.props.skipped_ticks).toBe(0);
  });

  test('read-trigger skip counts (#835): the cumulative reading is diffed per pass', () => {
    // Mimic sync-trigger-gate: cumulative values, monotonic since process
    // start
    const counts = { perp: 0, perpPositions: 0 };
    const { metrics, events } = harness({ t: 0 }, () => ({
      triggered_sync_skips: counts.perp,
      triggered_positions_skips: counts.perpPositions,
    }));

    metrics.report([], 1_000, 0);
    expect(events[0]?.props.triggered_sync_skips).toBe(0);
    expect(events[0]?.props.triggered_positions_skips).toBe(0);

    counts.perp += 3;
    counts.perpPositions += 5;
    metrics.report([], 1_000, 0);
    expect(events[1]?.props.triggered_sync_skips).toBe(3);
    expect(events[1]?.props.triggered_positions_skips).toBe(5);

    counts.perp += 1;
    metrics.report([], 1_000, 0);
    expect(events[2]?.props.triggered_sync_skips).toBe(1);
    expect(events[2]?.props.triggered_positions_skips).toBe(0);
  });

  test('counts accumulated before the object was created do not count toward the first pass', () => {
    const counts = { option: 7 };
    const { metrics, events } = harness({ t: 0 }, () => ({
      triggered_sync_skips: counts.option,
    }));
    counts.option += 2;
    metrics.report([], 1_000, 0);
    expect(events[0]?.props.triggered_sync_skips).toBe(2);
  });

  test('both fields are absent when the read-trigger counter is not wired', () => {
    const { metrics, events } = harness();
    metrics.report([], 1_000, 0);
    expect(events[0]?.props).not.toHaveProperty('triggered_sync_skips');
  });

  test('a whole-pass throw still reports pass_failed and rethrows the error as-is (review 3/3)', async () => {
    const { metrics, events } = harness();
    const boom = new Error('EMAXCONNSESSION');
    let caught: unknown;
    try {
      await metrics.measurePass(async (pass) => {
        // Fails only after the scan set is fetched and one account is
        // scanned: known fields must be included
        pass.targetsDone();
        pass.record({ exchange: 'okx', ms: 1_200, outcome: 'ok' });
        throw boom;
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(boom);
    expect(events).toHaveLength(1);
    expect(events[0]?.props.pass_failed).toBe(true);
    expect(events[0]?.props.accounts).toBe(1);
    expect(typeof events[0]?.props.targets_ms).toBe('number');
    expect(typeof events[0]?.props.pass_ms).toBe('number');
  });

  test('dies before the scan set is fully queried: targets_ms omitted', async () => {
    const { metrics, events } = harness();
    await metrics
      .measurePass(async () => {
        throw new Error('closeStaleOpenOrders failed');
      })
      .catch(() => {});
    expect(events[0]?.props.pass_failed).toBe(true);
    expect(events[0]?.props.targets_ms).toBeUndefined();
    expect(events[0]?.props.accounts).toBe(0);
  });

  test('normal pass: pass_failed=false, samples aggregated via record', async () => {
    const { metrics, events } = harness();
    await metrics.measurePass(async (pass) => {
      pass.targetsDone();
      pass.record({ exchange: 'okx', ms: 900, outcome: 'ok' });
      pass.record({ exchange: 'okx', ms: 3, outcome: 'throttled' });
    });
    expect(events[0]?.props.pass_failed).toBe(false);
    expect(events[0]?.props.ok_count).toBe(1);
    expect(events[0]?.props.throttled_count).toBe(1);
    expect(events[0]?.props.account_max_ms).toBe(900);
  });

  test('a failing report does not mask the pass result', async () => {
    const metrics = createSchedulerMetrics(
      { ...BASE, tag: '[perp-sync]' },
      {
        track: () => {
          throw new Error('track down');
        },
        warn: () => {},
        now: () => 0,
      },
    );
    await expect(metrics.measurePass(async () => {})).resolves.toBeUndefined();
    const boom = new Error('pass boom');
    await expect(
      metrics.measurePass(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  test('drift warnings are deduplicated hourly; no warn without drift', () => {
    const { metrics, warns, now } = harness();
    metrics.report([], 1_000, 0);
    expect(warns).toHaveLength(0);

    metrics.report([], 61_000, 0);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('[perp-sync]');
    expect(warns[0]).toContain('61000ms');

    now.t += 59 * 60_000;
    metrics.report([], 61_000, 0);
    expect(warns).toHaveLength(1);

    now.t += 60_000;
    metrics.report([], 61_000, 0);
    expect(warns).toHaveLength(2);
  });
});

describe('logSlowSync', () => {
  const clock = (total: number): SegmentClock => ({
    lap: () => {},
    time: (_n, p) => p,
    total: () => total,
    summary: () => 'read=1 fills=2',
  });

  test('logs one line of segment durations when over the threshold, nothing otherwise', () => {
    const lines: string[] = [];
    const warn = (m: string) => lines.push(m);
    logSlowSync('[option-sync]', 'acc-1', true, clock(1_000), warn);
    logSlowSync(
      '[option-sync]',
      'acc-1',
      true,
      clock(SLOW_ACCOUNT_SYNC_MS),
      warn,
    );
    expect(lines).toHaveLength(0);
    logSlowSync('[option-sync]', 'acc-1', true, clock(20_000), warn);
    expect(lines).toEqual([
      '[option-sync] slow sync 20000ms account=acc-1 background=true read=1 fills=2',
    ]);
  });
});

/**
 * Wiring check: the skipped-tick count and per-pass reporting both live in
 * the scheduler — the counting functions themselves are tested; missing one
 * hookup raises no error, it just leaves that side's skipped_ticks always 0,
 * or no events at all.
 */
describe('wiring of the two schedulers', () => {
  for (const file of ['./option-activity.ts', './perp-activity.ts']) {
    test(file, async () => {
      const src = await Bun.file(new URL(file, import.meta.url)).text();
      const skip = src.match(/if \(scheduledPassRunning\) \{[\s\S]*?return;/);
      expect(skip?.[0]).toContain('schedulerMetrics.noteSkippedTick()');
      const pass = src.match(
        /async function runScheduledPass\(pass: PassRecorder\)[\s\S]*?\n\}\n/,
      );
      expect(pass?.[0]).toContain('pass.targetsDone()');
      expect(pass?.[0]).toContain('pass.record(');
      expect(pass?.[0]).toContain('classifyAccountSync(r, calledAt)');
      // The whole pass runs via measurePass: reports even on failure (review
      // 3/3)
      expect(src).toContain('schedulerMetrics.measurePass(runScheduledPass)');
      // Read-trigger skip counts (#835) are wired into the metrics object, not
      // just imported and unused
      const metrics = src.match(
        /const schedulerMetrics = createSchedulerMetrics\(\{[\s\S]*?\n\}\);/,
      );
      expect(metrics?.[0]).toContain('triggeredSyncSkipCounts()');
      expect(metrics?.[0]).toContain('triggered_sync_skips');
    });
  }
});
