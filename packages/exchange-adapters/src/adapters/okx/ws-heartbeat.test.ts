import { beforeAll, describe, expect, test } from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { ReconnectingWs } from '../../core/ws';
import {
  IDLE_MODE_WORST_CASE_FACTOR,
  OKX_WS_HEARTBEAT,
  OKX_WS_IDLE_CUTOFF_MS,
} from './ws-heartbeat';

/**
 * OKX heartbeat (Issue #384).
 *
 * Two layers: the relationships between the numbers, and the behavior on a
 * real connection. Only the former can't catch "semantics changed but the
 * numbers didn't"; only the latter can't catch "it happened not to drift this
 * time" — 4004 is intermittent by nature (~18 times an hour per connection,
 * not every 30s), so one run checking for disconnects proves nothing.
 */

describe('heartbeat config (numeric checks)', () => {
  /**
   * The check is "interval × idle worst-case factor < limit", not an
   * assertion that `pingIdleMs === 15000`. The latter just copies the source
   * and stays green if changed to 25_000; only the former actually expresses
   * "why this number is safe".
   */
  test('worst-case ping interval leaves headroom under the OKX 30s limit', () => {
    const worst = OKX_WS_HEARTBEAT.pingIdleMs * IDLE_MODE_WORST_CASE_FACTOR;
    expect(worst).toBeLessThan(OKX_WS_IDLE_CUTOFF_MS);
    // Leave half the margin: sitting exactly on the line (old config 20s × 1.5
    // = 30s) is the cause of #384
    expect(OKX_WS_HEARTBEAT.pingIdleMs).toBeLessThanOrEqual(
      OKX_WS_IDLE_CUTOFF_MS / 2,
    );
  });

  /**
   * This is the direct check for #384. The numeric relationship above **does
   * not hold** under idle semantics — the 1.5× factor is exactly idle's worst
   * case, so the semantics themselves must be pinned too.
   */
  test('semantics are interval, not idle', () => {
    expect(OKX_WS_HEARTBEAT.pingMode).toBe('interval');
  });

  test('dead threshold is no earlier than the limit OKX itself enforces (avoids judging healthy connections dead)', () => {
    expect(
      OKX_WS_HEARTBEAT.pingIdleMs + OKX_WS_HEARTBEAT.pongTimeoutMs,
    ).toBeGreaterThanOrEqual(OKX_WS_IDLE_CUTOFF_MS);
  });
});

/**
 * Fake exchange: replies only with pong, pushes no business frames.
 *
 * This is exactly the #384 scene — after subscriptions on an overflow
 * connection are dropped, the only inbound traffic **is the pong our own ping
 * brings back**. Under idle semantics those pongs refresh the clock, so pings
 * go out later and later.
 */
function pongOnlyServer(pongDelayMs: number) {
  const pingAt: number[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) =>
      srv.upgrade(req) ? undefined : new Response('nope', { status: 400 }),
    websocket: {
      message(ws, raw) {
        if (String(raw) !== 'ping') return;
        pingAt.push(Date.now());
        // Round-trip latency must be simulated; see PONG_DELAY_MS
        setTimeout(() => {
          try {
            ws.send('pong');
          } catch {
            // Server already closed after the sampling window; ignore
          }
        }, pongDelayMs);
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    pingAt,
    stop: () => server.stop(true),
  };
}

/**
 * Max gap between consecutive pings; fewer than two returns Infinity (sending
 * too few also fails)
 */
function maxGap(at: number[]): number {
  if (at.length < 2) return Number.POSITIVE_INFINITY;
  let max = 0;
  for (let i = 1; i < at.length; i++) {
    max = Math.max(max, (at[i] as number) - (at[i - 1] as number));
  }
  return max;
}

/**
 * Run time scaled down: the real config is 15s, the test uses 2s. The shape
 * must match to be representative — `ReconnectingWs`'s timer period is
 * `max(1000, idle/2)`, and **that 1000ms floor** stops idle going any
 * smaller: at 120ms the period is clamped to 1000ms, not a single ping goes
 * out, and the test measures that floor rather than heartbeat semantics (the
 * first version hit exactly this and received 0 pings).
 */
const IDLE_MS = 2_000;
const RUN_MS = 6_500;

/**
 * Delay before the fake exchange replies with pong. **This value is not
 * decoration; it's what makes the control group valid.**
 *
 * The drift comes from "pong pushes lastMessageAt back by one round-trip, so
 * the next tick falls just short of the threshold". On loopback the round
 * trip is a fraction of a millisecond, smaller than setInterval's own
 * few-ms-per-tick drift — the first version had no delay, the idle control
 * group measured a 2005ms interval with no drift at all, and the control
 * group was useless (whereas the live round trip to OKX is tens of ms, so
 * drift happens every cycle).
 *
 * 50ms is ~2.5% of IDLE_MS=2000, the same order as live "tens of ms : 15s".
 */
const PONG_DELAY_MS = 50;

async function collectPings(
  pingMode: 'idle' | 'interval',
): Promise<{ gap: number; count: number }> {
  const ex = pongOnlyServer(PONG_DELAY_MS);
  const ws = new ReconnectingWs({
    url: ex.url,
    label: `hb-${pingMode}`,
    onOpen: () => {},
    onMessage: () => {},
    pingIdleMs: IDLE_MS,
    pingMode,
    // Dead threshold scaled from the real config (idle + pong = 2×idle), so
    // the test doesn't reconnect on its own first
    pongTimeoutMs: IDLE_MS,
    buildPing: () => 'ping',
  });
  await new Promise((r) => setTimeout(r, RUN_MS));
  ws.close();
  ex.stop();
  return { gap: maxGap(ex.pingAt), count: ex.pingAt.length };
}

describe('heartbeat behavior (real connection, inbound only pong)', () => {
  // Sample both modes in parallel: one connection and one fake server each,
  // no interference, half the wall clock
  let interval: { gap: number; count: number };
  let idle: { gap: number; count: number };
  // Second argument is the hook timeout: bun defaults to 5s, and sampling
  // itself takes RUN_MS
  beforeAll(async () => {
    [interval, idle] = await Promise.all([
      collectPings('interval'),
      collectPings('idle'),
    ]);
  }, RUN_MS * 3);

  test('interval: ping spacing stays pinned to pingIdleMs, not delayed by pong', () => {
    expect(interval.count).toBeGreaterThanOrEqual(3);
    // Tracks idle; there should be no 1.5× drift
    expect(interval.gap).toBeLessThan(IDLE_MS * 1.3);
  });

  /**
   * **Control group**: the same parameters switched back to idle must show
   * drift, otherwise the interval test's green above proves nothing (if both
   * modes behaved the same, #384's cause wouldn't hold).
   *
   * The assertion is "clearly above 1.3×" rather than "≈1.5×": drift
   * accumulates per cycle, and the run length and which side of the timer the
   * first cycles land on affect the exact factor; only "it exceeds" is
   * certain.
   */
  test('idle (control): pong resets the clock, ping spacing drifts above 1.3×', () => {
    expect(idle.gap).toBeGreaterThan(IDLE_MS * 1.3);
  });
});

/**
 * Wiring check: both OKX clients take their heartbeat **only** from the
 * shared constant, with no local copy.
 *
 * This layer is a source-text check with limited power — it catches "someone
 * writes a local set of numbers back on one side" (the #384 recurrence
 * shape, and the only one that has actually happened), not "takes the
 * constant and then overrides it elsewhere". Why not an end-to-end behavior
 * test: the real cadence is 15s, one round takes 45s, and doubling the whole
 * suite's wall clock for this isn't worth it; the semantics are already
 * guarded by the control experiment above.
 */
describe('wiring', () => {
  const files: string[] = [
    './ws-public.ts',
    ...(PAPER_ONLY_BUILD ? [] : ['./ws-private.ts']),
  ];

  test.each(files)(
    '%s uses the shared constants, no hand-written heartbeat numbers',
    async (rel: string) => {
      const src = await Bun.file(new URL(rel, import.meta.url)).text();
      expect(src).toContain('...OKX_WS_HEARTBEAT');
      // A local override is the recurrence shape: taking the constant and then
      // adding a pingIdleMs means it never converged
      for (const key of [
        'pingIdleMs',
        'pingMode',
        'pongTimeoutMs',
        'buildPing',
      ]) {
        expect(src).not.toMatch(new RegExp(`\\b${key}\\s*:`));
      }
    },
  );
});
