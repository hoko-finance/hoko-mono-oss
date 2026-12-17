import type { ReconnectingWsOptions } from '../../core/ws';

/**
 * OKX's WS keepalive limit (ms). Official docs, translated
 * (`.claude/skills/okx-api/references/overview.md` › WebSocket › "连接"
 * (Connect)):
 *
 * > If there is no subscription within 30s of connecting, or **the server
 * > pushes no data to the user within 30s after subscribing**, the system
 * > disconnects automatically
 *
 * Note which way the check runs: it counts "has the server pushed anything
 * down", not "has the client sent anything". And a `pong` counts as a push —
 * so an active ping is the only keepalive, which is the sole reason the
 * config below exists. A timeout shows up as close code 4004
 * `No data received in 30s.`.
 */
export const OKX_WS_IDLE_CUTOFF_MS = 30_000;

/**
 * Heartbeat config **shared** by OKX's public and private sides.
 *
 * ## Why it must be interval, not idle
 *
 * `idle` means "ping only after N seconds of silence", while
 * `ReconnectingWs`'s timer checks every N/2 seconds, and `lastMessageAt` is
 * refreshed by the `pong` our own ping brings back. So the clock drifts:
 *
 * - tick at N sends ping → pong returns at N+ε → silence resets at N+ε
 * - tick at 2N: silence N−ε, **tens of ms short of N, no ping**
 * - tick at 2.5N: ping only at silence 1.5N−ε
 *
 * I.e. **idle mode's worst-case ping interval is 1.5 × N**. The public side
 * used N=20s, and 1.5×20=30s sits exactly on the 30s limit above — each
 * cycle eats tens of ms of margin, so after a few cycles it inevitably hits
 * the line (Issue #384: `okx-public#1/#2` each got kicked by 4004 ~18 times
 * an hour).
 *
 * `interval` ticks on "how long since the last ping was sent", independent
 * of inbound data; the interval is always exactly N, unaffected by pong
 * refreshing the clock.
 *
 * ## Why both sides must share one copy
 *
 * These numbers are **the exchange's rules**, not a per-connection tuning
 * knob. Previously the private side (switched to interval on 2026-09-21
 * after demo testing) and the public side (still default idle) each had
 * their own copy, so one exchange had two semantics, and fixing one side
 * left the other getting kicked — and the public side's symptom was masked
 * for a whole phase by "busy connections have continuous market data
 * inbound", only exposed once subscriptions passed 400 and the pool
 * overflowed into sparse-inbound `#1`/`#2`.
 *
 * ## How the numbers are chosen
 *
 * 15s leaves half the margin against the 30s limit. `pongTimeoutMs` is also
 * 15s: dead threshold = 15+15 = 30s, meaning "if nothing comes back within
 * 15s of sending a ping, declare the link dead and rebuild". This tier is
 * **not** dead code: on a half-open connection the peer's close frame never
 * reaches us, so the 30s watchdog is the only way out.
 */
export const OKX_WS_HEARTBEAT = {
  pingIdleMs: 15_000,
  pingMode: 'interval',
  pongTimeoutMs: 15_000,
  buildPing: () => 'ping',
} as const satisfies Pick<
  ReconnectingWsOptions,
  'pingIdleMs' | 'pingMode' | 'pongTimeoutMs' | 'buildPing'
>;

/**
 * Worst-case ping interval factor under idle semantics (half-period polling +
 * pong refreshing the clock). Checks compute with it instead of hard-coding
 * 30s — see ws-heartbeat.test.ts.
 */
export const IDLE_MODE_WORST_CASE_FACTOR = 1.5;
