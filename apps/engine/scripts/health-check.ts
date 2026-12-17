/**
 * Container liveness probe of the engine (#2110): exit 0 healthy, 1 not.
 * Reads the file the engine writes (ENGINE_HEALTH_FILE, lib/health-file.ts);
 * the reason goes to stderr, where `docker inspect` / kubectl describe show
 * it.
 *
 *   bun apps/engine/scripts/health-check.ts [path]   # default: $ENGINE_HEALTH_FILE
 *
 * Imports nothing that loads the engine's env or connections: a probe runs
 * every few seconds and must stay cheap.
 */
import { readFileSync } from 'node:fs';
import { judgeEngineHealth } from '../src/lib/health-judge';

const path = process.argv[2] ?? process.env.ENGINE_HEALTH_FILE;
if (!path) {
  console.error('health-check: no path (argument or ENGINE_HEALTH_FILE)');
  process.exit(1);
}
let raw: string | undefined;
try {
  raw = readFileSync(path, 'utf8');
} catch {
  raw = undefined;
}
const health = judgeEngineHealth(raw, Date.now());
if (!health.ok) {
  console.error(`engine unhealthy: ${health.reason}`);
  process.exit(1);
}
