/**
 * The page's corrected "now", for time displays outside the chart (#1853:
 * the status bar clock).
 *
 * The correction itself is Vela's `clockCorrection` (#1844, see
 * lib/vela/server-clock.ts): the same answer the chart's countdown and
 * bottom-bar clock read, so two clocks on one screen never disagree.
 *
 * This module exists so the status bar doesn't import `@luxalgo/vela`: the
 * bar is on every page's first screen, and one static import from there
 * would drag the ~1.3 MB vendor-vela chunk into the entry graph (the split
 * in vite.config.ts relies on only lazy chart code referencing it). Instead
 * `ensureServerClock()` — already run when a chart is built — hands its
 * reader over here. Until a chart has been opened in this page load there is
 * no correction and the device clock stands in, which is what the chart's
 * own clock does before the server answers too.
 */

let read: (() => number) | null = null;

/** Called once by ensureServerClock (lib/vela/server-clock.ts) */
export function provideCorrectedClock(fn: () => number): void {
  read = fn;
}

/** Corrected epoch ms; the device clock when no correction is installed */
export function correctedNow(): number {
  if (read == null) return Date.now();
  const now = read();
  return Number.isFinite(now) ? now : Date.now();
}
