/**
 * Runs `hold` in exactly one of this origin's tabs at a time, for as long as
 * that tab wants it: a Web Lock held until released. The other tabs queue;
 * when the holder releases (or closes), the next in line takes over.
 *
 * Without Web Locks (very old browsers) every tab holds: one tab too many
 * costs a WebSocket slot, none at all costs the price alert the user is
 * waiting for.
 *
 * `hold` returns its own release, called when this tab lets go.
 */
export function holdInOneTab(
  name: string,
  hold: () => () => void,
  locks: Pick<LockManager, 'request'> | undefined = browserLocks(),
): () => void {
  if (!locks) return hold();
  const abort = new AbortController();
  let done = false;
  let letGo: (() => void) | undefined;
  void locks
    .request(
      name,
      { signal: abort.signal },
      () =>
        new Promise<void>((resolve) => {
          // Granted after the caller already let go (the abort raced the grant)
          if (done) {
            resolve();
            return;
          }
          const release = hold();
          letGo = () => {
            release();
            resolve();
          };
        }),
    )
    // AbortError while still queued: nothing was held
    .catch(() => {});
  return () => {
    if (done) return;
    done = true;
    abort.abort();
    letGo?.();
  };
}

function browserLocks(): Pick<LockManager, 'request'> | undefined {
  const n = (globalThis as { navigator?: { locks?: LockManager } }).navigator;
  return n?.locks;
}
