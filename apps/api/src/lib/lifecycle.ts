/**
 * Process shutdown flag (graceful exit, see index.ts).
 *
 * Its own module to break a dependency cycle: `/health` in app.ts needs to
 * read it, while shutdown orchestration lives in index.ts (which imports
 * app), and the two can't import each other.
 */

let shuttingDown = false;

/**
 * Whether shutdown has begun: `/health` turns 503 on this so the LB/K8s takes
 * this instance out of rotation
 */
export function isShuttingDown(): boolean {
  return shuttingDown;
}

/**
 * Mark shutdown as begun; returns false if already shutting down (repeated
 * signal)
 */
export function beginShutdown(): boolean {
  if (shuttingDown) return false;
  shuttingDown = true;
  return true;
}
