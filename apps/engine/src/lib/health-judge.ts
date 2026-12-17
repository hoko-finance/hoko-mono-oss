/**
 * The engine liveness decision (#2110), pure and import-free: the probe
 * (scripts/health-check.ts) runs every few seconds and must not load the
 * engine's modules. What the two clocks mean: lib/health-file.ts.
 */
export interface EngineHealthRecord {
  pid: number;
  writtenAt: number;
  progressAt: number;
}

export const HEALTH_WRITE_STALE_MS = 30_000;
export const HEALTH_PROGRESS_STALE_MS = 120_000;

export type EngineHealth = { ok: true } | { ok: false; reason: string };

/** The whole decision, pure. `raw` is the file's text, or undefined. */
export function judgeEngineHealth(
  raw: string | undefined,
  now: number,
  limits = {
    writeStaleMs: HEALTH_WRITE_STALE_MS,
    progressStaleMs: HEALTH_PROGRESS_STALE_MS,
  },
): EngineHealth {
  if (raw === undefined) {
    return { ok: false, reason: 'no health file (engine not started yet?)' };
  }
  let rec: Partial<EngineHealthRecord>;
  try {
    rec = JSON.parse(raw) as Partial<EngineHealthRecord>;
  } catch {
    return { ok: false, reason: 'health file is not valid JSON' };
  }
  if (typeof rec.writtenAt !== 'number' || typeof rec.progressAt !== 'number') {
    return { ok: false, reason: 'health file lacks writtenAt / progressAt' };
  }
  const written = now - rec.writtenAt;
  if (written > limits.writeStaleMs) {
    return {
      ok: false,
      reason: `health file last written ${Math.round(written / 1000)}s ago: event loop blocked or process wedged`,
    };
  }
  const progress = now - rec.progressAt;
  if (progress > limits.progressStaleMs) {
    return {
      ok: false,
      reason: `no engine task completed for ${Math.round(progress / 1000)}s: a loop is stuck`,
    };
  }
  return { ok: true };
}
