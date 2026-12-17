import { create } from 'zustand';

/**
 * The PWA update state for a second entry point — the status bar's version
 * spot (#1853) — mirrored from the one `useServiceWorkerUpdate` instance
 * (lib/pwa.ts).
 *
 * Read-only consumers must not call `useServiceWorkerUpdate` themselves:
 * every call registers the SW again (another hourly check timer, another
 * visibilitychange listener) and keeps its own "稍后" (Later) snooze, so a
 * second instance would disagree with the prompt about whether to show.
 * Mirroring keeps one judgment (the issue's "same hook, no second set of
 * checks"): both entries show together, Later quiets both, and either runs
 * the same `update` — which reloads the page, so both go away together. The
 * one instance is `PwaUpdatePrompt`, mounted for the app's whole life
 * (App.tsx), and left exactly as it was (12-01: the two coexist for now).
 *
 * Its own module rather than inside lib/pwa.ts: that one imports
 * `virtual:pwa-register/react`, which only exists under Vite, so anything
 * importing it can't be rendered under `bun test`.
 */
export interface UpdateState {
  /** Same value the update prompt shows on (snooze included) */
  needRefresh: boolean;
  /** Apply the waiting version and reload */
  update: () => void;
}

const useUpdateState = create<UpdateState>(() => ({
  needRefresh: false,
  update: () => {},
}));

export function publishUpdateState(state: UpdateState): void {
  useUpdateState.setState(state, true);
}

export function useServiceWorkerUpdateState(): UpdateState {
  const needRefresh = useUpdateState((s) => s.needRefresh);
  const update = useUpdateState((s) => s.update);
  return { needRefresh, update };
}
