import { useEffect, useState } from 'react';
import { Hint } from '@/components/hint';
import { t } from '@/i18n';
import { fmtHms } from '@/lib/display-time';

/**
 * The "下次自动更新" (Next auto-update) countdown in the panel header (shared
 * by the option and perp activity panels).
 *
 * This used to read "更新于 x 秒前" (Updated x seconds ago). That speaks of the
 * past: after reading "37 秒前" (37 seconds ago) users still had to guess
 * "will it update by itself at all, and when", so many went straight to
 * tapping "同步" (Sync) — an action that would have happened automatically
 * anyway. The countdown restates the same information in the future tense: a
 * moving number shows auto-update is alive; its size shows how long to wait.
 *
 * ## The cycle is an estimate, not a promise
 *
 * One refresh is made of two parts: the server's read endpoint, on finding the
 * snapshot older than 20s, pushes a reconciliation round with the exchange in
 * the background (`STALE_AFTER_MS` in
 * apps/api/src/lib/{option,perp}-activity.ts), while the panel polls the local
 * snapshot every 10s (`LIVE_QUERY` in lib/activity.ts). So a new `syncedAt`
 * reaches the UI somewhere within [syncedAt+20s, syncedAt+30s].
 *
 * Use the upper bound 30s: too large only makes the number occasionally jump
 * from 5 back to 30 (looks like "it updated early"); too small means waiting
 * several seconds at 0 every round. The two constants live on the backend and
 * frontend respectively; changing either one means changing this too — there
 * is no compile-time constraint between them, hence naming them here.
 */
const SYNC_CYCLE_MS = 30_000;

/**
 * Stall check: once more than two cycles pass without a new `syncedAt`, stop
 * saying "更新中…" (Updating…). When sync keeps failing `syncedAt` never moves,
 * and a header forever stuck at "更新中…" (Updating…) is a lie; fall back to
 * "更新于 x 前" (Updated x ago) — exactly when users need to know how stale the
 * data they're looking at is.
 */
const STALLED_AFTER_MS = SYNC_CYCLE_MS * 2;

/**
 * "x 秒前 / x 分钟前" (x seconds / minutes ago): an absolute timestamp means
 * nothing here; what users judge is freshness
 */
export function fmtAgo(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return t('perp-sec-ago', { sec });
  const min = Math.round(sec / 60);
  if (min < 60) return t('perp-min-min-ago', { min });
  return t('misc-v0-h-ago', { v0: Math.round(min / 60) });
}

/**
 * "更新于" (Updated at) in the hover hint gives only h:m:s: sync staleness is
 * measured in minutes, and the date is almost always today
 */
export function fmtClock(ts: number): string {
  return fmtHms(ts);
}

/**
 * The current time, ticking every second.
 *
 * Deliberately kept inside this small component rather than lifted into the
 * panel: one panel render is tens to hundreds of table rows, and re-rendering
 * it every second just to decrement one number is the only performance
 * problem this change could introduce.
 *
 * Doesn't pause on `document.hidden`: while the page is hidden react-query
 * also stops polling, so after the countdown hits zero it falls through to
 * "更新中…" (Updating…) and then "更新于 x 前" (Updated x ago), corrected by the
 * refetch on refocus when back in the foreground — this degradation is itself
 * honest, whereas pausing on visibility would freeze the countdown entirely in
 * embedded preview environments where "the tab is always hidden" (exactly
 * what local verification needs to see).
 */
function useNowTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * Header update status: countdown / updating / "更新于 x 前" (Updated x ago)
 * after stalling / not yet synced.
 * `syncing` is the path where the user tapped the "同步" (Sync) button — that
 * manual round is genuinely in flight and takes precedence over the countdown.
 */
export function SyncCountdown({
  syncedAt,
  syncing,
  className,
}: {
  syncedAt?: number;
  syncing: boolean;
  className?: string;
}) {
  const now = useNowTick();
  if (syncedAt === undefined) {
    return <span className={className}>{t('perp-not-synced-yet')}</span>;
  }
  // Clamp the upper bound to one cycle: `syncedAt` is server time and `now` is
  // local time; if the user's clock is a few minutes slow the difference comes
  // out as hundreds of seconds and the countdown shows an obviously absurd
  // number (the old "x 秒前" (x seconds ago) under the same skew only looked a
  // bit older, nothing outrageous). Clamped, the worst case is reaching zero
  // early.
  const left = Math.min(
    Math.ceil((syncedAt + SYNC_CYCLE_MS - now) / 1000),
    SYNC_CYCLE_MS / 1000,
  );
  const stalled = now - syncedAt >= STALLED_AFTER_MS;
  const label =
    !syncing && left > 0
      ? t('perp-updates-sec', { sec: left })
      : stalled && !syncing
        ? t('perp-updated-v0', { v0: fmtAgo(syncedAt) })
        : t('perp-updating');
  return (
    // The absolute time doesn't take layout space, but is still needed when
    // investigating "when exactly is this data from": tucked into the hint
    <Hint
      text={t('perp-updated-v0', { v0: fmtClock(syncedAt) })}
      className={className}
    >
      {label}
    </Hint>
  );
}
