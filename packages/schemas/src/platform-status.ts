import { z } from 'zod';

/**
 * Liveness of the engine's conditional-order monitor (#1856).
 *
 * Hoko-monitored TP/SL (every Bitget leg, OKX staged / trailing legs) fire
 * only while engine's monitor loop runs. Before this the only liveness
 * signal was the `engine_heartbeat` PostHog event, which api can't read, so
 * a dead engine was invisible to users whose stop-losses nobody was watching.
 *
 * **Cross-process contract** (like `lock:close:{accountId}:{symbol}`): engine
 * writes the key, api reads it. Both sides import this constant, and each
 * side also pins the literal in its own test
 * (`apps/engine/src/lib/liveness-key.test.ts`,
 * `apps/api/src/routes/platform-status.test.ts`) so a rename here fails both
 * instead of silently reading a key nobody writes.
 *
 * The key is written by the monitor's poll loop itself as it makes
 * progress — after a successful scan and after every row it processes
 * (throttled to one write per 5s) — not by a separate timer: a process that
 * is alive but whose loop is stuck must read as down. A round that throws
 * writes nothing more.
 */
export const ENGINE_MONITOR_ALIVE_KEY = 'engine:alive:conditional';

/**
 * TTL of the liveness key. The poll runs every 3s, but a single row can
 * include exchange round trips with their own timeouts (activation probes,
 * fill re-anchoring), so the gap between two steps of progress may be well
 * over 3 × 3s. 3× the period would flip users' status bar to "down" on one
 * slow row; 30s still turns a dead or stuck loop red within one web poll
 * (30s), and a graceful shutdown deletes the key at once.
 */
export const ENGINE_MONITOR_ALIVE_TTL_MS = 30_000;

/**
 * - `ok`: the key is present (the monitor loop made progress within the TTL)
 * - `down`: Redis answered and the key is absent
 * - `unknown`: Redis couldn't be read — says nothing about engine, so it
 *   must never be shown as down
 */
export const monitorStatus = z.enum(['ok', 'down', 'unknown']);
export type MonitorStatus = z.infer<typeof monitorStatus>;

/**
 * GET /platform/status. Public and account-free: the same answer for every
 * caller, so a future public status page can read it too
 */
export const platformStatus = z.object({ monitor: monitorStatus });
export type PlatformStatus = z.infer<typeof platformStatus>;
