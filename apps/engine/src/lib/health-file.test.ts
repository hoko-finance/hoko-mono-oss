import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHealthFile } from './health-file';
import {
  HEALTH_PROGRESS_STALE_MS,
  HEALTH_WRITE_STALE_MS,
  judgeEngineHealth,
} from './health-judge';
import { beginCycle, resetEngineMetrics, taskProgressAt } from './metrics';

const NOW = 1_800_000_000_000;
const rec = (writtenAgo: number, progressAgo: number) =>
  JSON.stringify({
    pid: 1,
    writtenAt: NOW - writtenAgo,
    progressAt: NOW - progressAgo,
  });

describe('judgeEngineHealth', () => {
  test('fresh write and recent progress = healthy', () => {
    expect(judgeEngineHealth(rec(5_000, 3_000), NOW)).toEqual({ ok: true });
  });

  test('no file = unhealthy (not started, or stopped and removed it)', () => {
    expect(judgeEngineHealth(undefined, NOW).ok).toBe(false);
  });

  test('stale write = event loop blocked', () => {
    const h = judgeEngineHealth(rec(HEALTH_WRITE_STALE_MS + 1, 0), NOW);
    expect(h.ok).toBe(false);
    if (!h.ok) expect(h.reason).toContain('event loop');
  });

  test('timer still writing but no task completing = a loop is stuck', () => {
    const h = judgeEngineHealth(rec(1_000, HEALTH_PROGRESS_STALE_MS + 1), NOW);
    expect(h.ok).toBe(false);
    if (!h.ok) expect(h.reason).toContain('stuck');
  });

  test('garbage or incomplete file = unhealthy', () => {
    expect(judgeEngineHealth('{', NOW).ok).toBe(false);
    expect(judgeEngineHealth('{"writtenAt":1}', NOW).ok).toBe(false);
  });
});

describe('progress clock and health file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'engine-health-'));
  afterEach(() => resetEngineMetrics());

  test('a completed cycle moves the progress clock', async () => {
    resetEngineMetrics();
    const before = taskProgressAt();
    await Bun.sleep(5);
    beginCycle('test', 'tick')();
    expect(taskProgressAt()).toBeGreaterThan(before);
  });

  test('the file is written at once, judged healthy, and removed on stop', () => {
    const path = join(dir, 'health.json');
    const stop = startHealthFile(path, 60_000);
    const raw = readFileSync(path, 'utf8');
    expect(judgeEngineHealth(raw, Date.now())).toEqual({ ok: true });
    stop();
    expect(existsSync(path)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});
