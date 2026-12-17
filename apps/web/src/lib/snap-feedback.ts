/**
 * A light tap when a dragged chart line snaps onto a target (#2340): a TP
 * line or `+TP` drag landing within snap range of another tier, which turns
 * the release into a merge. The cue is the edge — once on entering a
 * target, again only on reaching a different one — not every move event
 * spent hovering over it.
 *
 * `at(target)` on each drag move with the snap target's key (undefined =
 * none); `reset()` when the drag ends or is cancelled, so the next drag
 * snapping onto the same tier taps again.
 */
export interface SnapFeedback {
  at(target: string | undefined): void;
  reset(): void;
}

export function createSnapFeedback(fire: () => void): SnapFeedback {
  let last: string | undefined;
  return {
    at(target) {
      if (target !== undefined && target !== last) fire();
      last = target;
    },
    reset() {
      last = undefined;
    },
  };
}
