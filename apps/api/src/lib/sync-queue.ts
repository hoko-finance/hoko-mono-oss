/**
 * "Queue behind the in-flight round, **at most one queued**" — a part shared
 * by the perp and option sync pipelines.
 *
 * ## Why it's needed
 * The force sync pushed after a write must **start after that write** (Issue
 * #369: piggybacking on the in-flight round = rebuilding the snapshot
 * wholesale from readings taken before the change landed, writing the old
 * value back over what was just patched into the mirror). So a force that
 * meets an in-flight round must wait for it to settle, then fire its own.
 *
 * But "each waits, each fires" breaks the **dedupe** property the old
 * `if (running) return running;` provided as a side effect: N concurrent
 * forces await the same round and each starts its own on waking — N
 * reconciliation rounds, four to six private REST calls each. And quota is
 * tightest exactly when the user acts in quick succession (original comment:
 * "cancelling a dozen orders in a row exhausts the quota — exactly when
 * reconciliation is needed most"). Measured 2026-09-22: 1 in-flight round + 3
 * concurrent forces = 3 rounds run.
 *
 * So forces that hit an in-flight round share **one** successor round:
 * correctness is unchanged (that round still starts after all those writes),
 * and concurrency goes back to "at most two rounds".
 *
 * The shape mirrors `syncOnce` in the frontend
 * `apps/web/src/lib/activity-sync.ts` line for line (its `queued` is the other
 * half of the same thing: if a call piggybacks here, no second POST is sent,
 * and vice versa); when changing one, check the other.
 */

/**
 * @param queued registry of "queued, not yet started" (held by the caller,
 *               keyed by account id)
 * @param key    account id
 * @param running the round in flight right now
 * @param start  what to run once the in-flight round settles (usually "go
 *               through the entry function again" — by then `inflight` is
 *               cleared and it naturally takes the normal path)
 */
export function queueAfter<T>(
  queued: Map<string, Promise<T>>,
  key: string,
  running: Promise<unknown>,
  start: () => Promise<T>,
): Promise<T> {
  const already = queued.get(key);
  if (already) return already;
  const next = running
    // Wait for the in-flight round whether it succeeds or fails: its failure
    // doesn't mean this round shouldn't run (same definition as syncOnce)
    .catch(() => {})
    .then(() => {
      // Unlist before starting: callers arriving after this round starts
      // should queue behind **it**, not get an already-running Promise as
      // "queued"
      if (queued.get(key) === next) queued.delete(key);
      return start();
    });
  queued.set(key, next);
  return next;
}
