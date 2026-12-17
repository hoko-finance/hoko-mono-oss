/**
 * When the "有新版本" (new version available) prompt should appear — a pure
 * decision extracted from the hook in lib/pwa.ts.
 *
 * Extracted not for looks: the decision has three exits (snoozed / prompt
 * again when due / give up when due because the update already landed), and
 * getting any one wrong shows up as **silence with no error** — either the
 * user clicks "稍后" (Later) and never sees the prompt again, running the old
 * bundle forever (the repo has been bitten by "UI behavior doesn't match the
 * released code"), or the prompt keeps popping after the update is already
 * installed. Feature tests can't catch this; the only way is laying the
 * decision out as functions independent of React and the browser, mechanized
 * in tests/web-pwa-update-snooze.test.ts.
 *
 * Zero dependencies is a hard requirement: root tests/ import this file
 * directly, and once it pulls in a vite virtual module like
 * `virtual:pwa-register/react`, bun can't resolve it.
 */

/** Interval from clicking "稍后" (Later) to prompting again */
export const SNOOZE_MS = 30 * 60 * 1000;

export interface UpdatePromptState {
  /**
   * A new version is installed and sitting in waiting (vite-plugin-pwa's
   * needRefresh; once true it never flips back on its own)
   */
  needRefresh: boolean;
  /**
   * The new SW **took over this page directly without going through
   * waiting**, while the page still runs the old bundle.
   *
   * Only happens when the page is uncontrolled; the typical entry is a hard
   * reload (Cmd+Shift+R): that navigation bypasses the SW, so the page is no
   * longer among the old SW's controlled clients. When the new version
   * finishes installing no page holds it back, so it needn't queue —
   * activate + clientsClaim in one go. The needRefresh above hangs off the
   * waiting event and is always false on this path, so the whole prompt chain
   * is **silently** skipped: the page runs the old bundle and nothing pops up
   * (another entry to the repo's "UI behavior doesn't match the released
   * code").
   */
  claimedByNewSw: boolean;
  /**
   * That update already landed during the snooze; no need to prompt this
   * round
   */
  alreadyApplied: boolean;
  /** "稍后" (Later) snooze deadline (epoch ms); 0 = not snoozed */
  snoozedUntil: number;
}

/** Whether the prompt bar should be shown right now */
export function shouldPromptUpdate(state: UpdatePromptState): boolean {
  // Either source suffices: on the normal path the new version sits in
  // waiting; on the uncontrolled path the new version already took over but
  // the page hasn't reloaded. They're mutually exclusive (whether the page is
  // controlled is fixed at registration), so they never stack
  return (
    (state.needRefresh || state.claimedByNewSw) &&
    !state.alreadyApplied &&
    state.snoozedUntil === 0
  );
}

/**
 * How the snooze ends:
 * - `pending`: not snoozed, or not due yet; do nothing;
 * - `prompt`: due, and the new version is still in waiting — prompt again;
 * - `drop`: due but waiting is empty — the update landed within the half hour
 *   (another tab clicked "立即更新" (Update now), or every page was closed once
 *   and the waiting SW took over by itself); stop here for this round and
 *   wait for the next version to install.
 *
 * On the `claimedByNewSw` path there's no waiting to check, so the `drop`
 * criterion doesn't apply at all: the old bundle in the page won't swap
 * itself out after half an hour; only a reload does. So when due it's always
 * `prompt` — missing this branch shows up as "after one Later, never prompted
 * again", reproducing only on hard-reloaded pages.
 */
export type SnoozeOutcome = 'pending' | 'prompt' | 'drop';

export function settleSnooze(input: {
  now: number;
  /** Snooze deadline (epoch ms); 0 = not snoozed */
  snoozedUntil: number;
  /**
   * Whether registration.waiting still holds the new version waiting to take
   * over
   */
  hasWaitingWorker: boolean;
  /**
   * The page was taken over directly by the new version (see
   * UpdatePromptState.claimedByNewSw)
   */
  claimedByNewSw: boolean;
}): SnoozeOutcome {
  if (input.snoozedUntil === 0) return 'pending';
  if (input.now < input.snoozedUntil) return 'pending';
  if (input.claimedByNewSw) return 'prompt';
  return input.hasWaitingWorker ? 'prompt' : 'drop';
}
