/**
 * Liveness of the engine for container platforms (#2110, epic #2103).
 *
 * The engine must run as exactly one instance (no leader election, see
 * instance-guard.ts), so an engine that is alive but stuck is worse than one
 * that crashed: the platform keeps it, and every conditional order, trigger
 * and liquidation silently stops. A probe has to catch "stuck", not only
 * "gone".
 *
 * Why a file and not an HTTP endpoint: Docker healthchecks, ECS health
 * checks and k8s exec probes all run inside the container, so a file needs no
 * port at all — nothing to expose, nothing to bind, no new network surface
 * (and kubelet's httpGet could not reach a loopback-only listener anyway).
 *
 * Two clocks in the file, two ways to be unhealthy:
 * - `writtenAt`: rewritten every `intervalMs` by a timer. Old = the event
 *   loop is blocked or the process is wedged.
 * - `progressAt`: the last time any measured engine task completed
 *   (lib/metrics.ts). The conditional-order poll alone completes every 3s,
 *   idle or not, and skips a round while the previous one is still running;
 *   old = a loop hangs on an await that never settles, while timers still
 *   fire.
 */
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import type { EngineHealthRecord } from './health-judge';
import { taskProgressAt } from './metrics';

/**
 * Writes the record now and every `intervalMs`; returns the stop function,
 * which also removes the file (a stopped engine must not look healthy).
 */
export function startHealthFile(
  path: string,
  intervalMs = 10_000,
  clock: () => number = Date.now,
): () => void {
  const write = () => {
    const rec: EngineHealthRecord = {
      pid: process.pid,
      writtenAt: clock(),
      progressAt: taskProgressAt(),
    };
    // Write then rename: a probe never reads a half-written file
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(rec));
      renameSync(tmp, path);
    } catch (e) {
      console.warn('[engine] health file write failed:', e);
    }
  };
  write();
  const timer = setInterval(write, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    rmSync(path, { force: true });
  };
}
