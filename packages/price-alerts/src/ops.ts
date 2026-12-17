import type {
  PriceAlert,
  PriceAlertAnchor,
  PriceAlertLineTarget,
  PriceAlertPatch,
} from '@hoko/schemas';

/**
 * The state changes an alert goes through besides evaluation (#2025): what
 * an edit, a pause, a re-arm, a moved drawing and a recorded firing do to
 * the record. Phase 1 wrote them in the web store; phase 2 has api apply the
 * user's changes and engine record firings on the same server rows, so they
 * live here once — the details (a moved level re-arms, the count survives an
 * edit but not a re-arm) must not differ between the writers.
 *
 * Pure: each takes the current record and returns the next one, or `null`
 * when the change doesn't apply (nothing to write). Callers validate the
 * result against `priceAlert` before saving.
 */

const CLEARABLE = ['name', 'note', 'activeWindow', 'end'] as const;

/**
 * An edit. A new level or condition re-arms the alert (#2051, user ask: a
 * moved alert is judged on the new level from then on): `armedAt` lets the
 * cooldown forget earlier firings, and the per-bar mark goes, so the new
 * level may ring in the bar the old one rang in. The firing count stays —
 * "ends after N firings" doesn't restart because the level moved.
 *
 * `null` (or '') for `name`, `note`, `activeWindow`, `end` clears it;
 * absent leaves it.
 */
export function applyAlertPatch(
  a: PriceAlert,
  patch: PriceAlertPatch,
  now: number,
): PriceAlert {
  const merged = { ...a } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    merged[k] = v;
  }
  for (const k of CLEARABLE) {
    if (k in patch && !patch[k]) delete merged[k];
  }
  const next = merged as PriceAlert;
  const rearmed =
    JSON.stringify(next.target) !== JSON.stringify(a.target) ||
    next.condition !== a.condition;
  if (!rearmed) return next;
  const { lastBarStart: _, ...rest } = next;
  return { ...rest, armedAt: now };
}

export function pauseAlert(a: PriceAlert): PriceAlert | null {
  return a.status === 'active' ? { ...a, status: 'paused' } : null;
}

export function resumeAlert(a: PriceAlert): PriceAlert | null {
  return a.status === 'paused' ? { ...a, status: 'active' } : null;
}

/**
 * A fired or expired alert back to active. `triggeredAt` goes (it marks the
 * firing that ended the alert); `lastTriggeredAt` stays as history. A fresh
 * run (#2051): the count starts over, so "ends after N" means N more, and
 * the per-bar mark goes with it. Past its end time it would expire again at
 * once: the end has to move first (`null`).
 */
export function rearmAlert(a: PriceAlert, now: number): PriceAlert | null {
  if (a.status !== 'triggered' && a.status !== 'expired') return null;
  if (a.end?.kind === 'at' && now >= a.end.at) return null;
  const { triggeredAt: _t, lastBarStart: _b, triggerCount: _c, ...rest } = a;
  return { ...rest, status: 'active', armedAt: now };
}

/**
 * The alert's drawing moved or was edited: the line target takes the new
 * geometry (alerts follow the line, as on TradingView). `null` when the
 * alert isn't a line or the geometry is unchanged (an edit that only
 * restyled the drawing), so nobody writes for nothing. Not re-armed: the
 * user moved the drawing, not the alert, and phase 1 didn't either.
 */
export function moveLineAnchors(
  a: PriceAlert,
  anchors: PriceAlertAnchor[],
  extra: Partial<Pick<PriceAlertLineTarget, 'extend' | 'scale'>> = {},
): PriceAlert | null {
  if (a.target.kind !== 'line') return null;
  const target = { ...a.target, anchors, ...extra };
  if (JSON.stringify(target) === JSON.stringify(a.target)) return null;
  return { ...a, target };
}

/**
 * Records a firing on the **current** record — the one read under lock,
 * not the copy the evaluation ran on. Between the tick and the write the
 * user may have paused, edited, re-armed or deleted the alert, or (with two
 * evaluators) the same firing may already be recorded; the newer state
 * wins, and `null` means stay silent:
 * - not active (paused, done) → null: an alert the user just paused must
 *   not ring;
 * - moved after the tick (`armedAt` later than the firing) → null: that
 *   firing was for the old level;
 * - `every`: inside the cooldown of a firing already recorded → null;
 * - `perBar`: a firing already recorded in this bar → null.
 *
 * The count and "done" are recomputed from the current record rather than
 * copied from the evaluated one, so a stale copy can't undercount.
 */
export function recordAlertFiring(
  cur: PriceAlert,
  firing: {
    firedAt: number;
    /** `perBar` only: the open time of the bar the tick fell in */
    barStart?: number | undefined;
  },
): PriceAlert | null {
  if (cur.status !== 'active') return null;
  if ((cur.armedAt ?? 0) > firing.firedAt) return null;
  const f = cur.frequency;
  const last = cur.lastTriggeredAt;
  if (last !== undefined && last >= firing.firedAt) return null;
  if (
    f.kind === 'every' &&
    last !== undefined &&
    last >= (cur.armedAt ?? 0) &&
    firing.firedAt - last < f.cooldownSec * 1000
  ) {
    return null;
  }
  if (f.kind === 'perBar') {
    if (firing.barStart === undefined) return null;
    if (firing.barStart === cur.lastBarStart) return null;
  }
  const count = (cur.triggerCount ?? 0) + 1;
  const done =
    f.kind === 'once' || (cur.end?.kind === 'count' && count >= cur.end.count);
  return {
    ...cur,
    lastTriggeredAt: firing.firedAt,
    triggerCount: count,
    ...(f.kind === 'perBar' && firing.barStart !== undefined
      ? { lastBarStart: firing.barStart }
      : {}),
    ...(done ? { status: 'triggered', triggeredAt: firing.firedAt } : {}),
  };
}
