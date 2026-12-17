/**
 * When the iOS / Android apps show their offline screen, and when they
 * recover (#2340). Pure: timers are injected so tests drive them by hand.
 *
 * Input is the device's own connection state (the Capacitor network plugin,
 * through `watchNativeNetwork` in src/platform). It decides **presentation
 * and recovery only** — requests are never held back on it (apps/web
 * AGENTS.md, Issue #330): offline, they go out and fail as real failures.
 *
 * - Lost: the screen shows after `graceMs`. Switching Wi-Fi ↔ cellular
 *   reports a short "disconnected" that would otherwise flash the screen on
 *   every walk out of the door.
 * - Back: the screen goes, and `onRecover` runs once (refetch, reconnect) —
 *   also after a blip shorter than the grace: the socket and the requests in
 *   flight may well have died with it, and nothing else would retry them
 *   before the backoff runs out.
 * - The first report saying "connected" is the normal start: nothing runs.
 */

export const OFFLINE_GRACE_MS = 1_500;

export interface NetworkPresence {
  /** Feed the device's connection state (any number of repeats) */
  update(connected: boolean): void;
  /** The offline screen is up */
  offline(): boolean;
  /** Called whenever `offline()` changes */
  subscribe(onChange: () => void): () => void;
  /** Drop the pending timer; no more callbacks */
  dispose(): void;
}

export function createNetworkPresence<H>(opts: {
  onRecover: () => void;
  graceMs?: number;
  schedule: (fn: () => void, ms: number) => H;
  cancel: (handle: H) => void;
}): NetworkPresence {
  const graceMs = opts.graceMs ?? OFFLINE_GRACE_MS;
  const listeners = new Set<() => void>();
  let shown = false;
  /** A disconnect was reported and not yet followed by a reconnect */
  let lost = false;
  let pending: { handle: H } | undefined;
  let disposed = false;

  const set = (next: boolean) => {
    if (shown === next) return;
    shown = next;
    for (const l of listeners) l();
  };
  const clearPending = () => {
    if (pending) opts.cancel(pending.handle);
    pending = undefined;
  };

  return {
    update(connected) {
      if (disposed) return;
      if (!connected) {
        if (lost) return;
        lost = true;
        pending = {
          handle: opts.schedule(() => {
            pending = undefined;
            set(true);
          }, graceMs),
        };
        return;
      }
      if (!lost) return;
      lost = false;
      clearPending();
      set(false);
      opts.onRecover();
    },
    offline: () => shown,
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    dispose() {
      disposed = true;
      clearPending();
      listeners.clear();
    },
  };
}
