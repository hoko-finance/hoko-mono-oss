import type { TodayPnlView } from '@hoko/schemas';
// Relative path rather than the `@/` alias: pure functions imported directly
// by unit tests (same reason as perp-format.ts)
import { joinSep, t } from '../i18n';
import { fmtSignedUsd } from './perp-format';
import { fmtClock } from './time-format';

/**
 * Display for the today's-PnL card (#230). The number is computed on the server
 * (`portfolio.todayPnl`, definition in apps/api's lib/today-pnl.ts); this only
 * makes clear "what was counted and what wasn't".
 *
 * Three things must be written on the card rather than hidden:
 * - **Start time**: the day boundary is the "first fully successful round of
 *   the day", not necessarily midnight;
 * - **Whether deposits/withdrawals were deducted**: if deducted with a net
 *   inflow, show the amount (users can match it against their own transfer
 *   records); if not (an exchange with accounts doesn't have the transfer
 *   ledger wired up yet, or this round's query failed), write "未扣除" (not
 *   deducted) — after a same-day deposit that number is wrong, and it looks
 *   exactly like when it's right;
 * - **Which accounts weren't counted**: newly bound today / unbound today /
 *   unavailable this round, in the ⓘ.
 */
export interface TodayPnlDisplay {
  /**
   * Signed USD string when there is a number (two decimals from the server);
   * otherwise absent and the page shows `—`
   */
  pnlUsd?: string;
  /** Subtitle always shown on the card */
  note?: string;
  /** Extra notes in the ⓘ (accounts not counted) */
  tip?: string;
}

export function todayPnlDisplay(
  view: TodayPnlView | undefined,
): TodayPnlDisplay {
  // Request not back yet (or an old api doesn't send this field): no subtitle,
  // to avoid flashing error copy
  if (!view) return {};
  if (view.status === 'no_baseline')
    return { note: t('positions-todays-baseline-not-captured-yet') };
  if (view.status === 'no_live') {
    return { note: t('positions-live-account-unavailable-not-calculated') };
  }
  const time = fmtClock(view.sinceTs);
  const net = view.transfers.known ? Number(view.transfers.netUsd) : undefined;
  const note = !view.transfers.known
    ? t('positions-since-time-todays-deposits-withdrawals-not', { time })
    : net !== undefined && net !== 0
      ? t('positions-since-time-adjusted-amount-net-transfers', {
          time,
          amount: fmtSignedUsd(net),
        })
      : t('positions-since-time', { time });
  const { added, removed, failed } = view.excluded;
  const tips = [
    added > 0
      ? t('positions-added-account-linked-today-not-included', { added })
      : null,
    removed > 0
      ? t('positions-removed-account-unlinked-today-not-included', { removed })
      : null,
    failed > 0
      ? t('positions-missing-account-unavailable-not-included', {
          missing: failed,
        })
      : null,
  ].filter((v): v is string => v !== null);
  return {
    pnlUsd: view.pnlUsd,
    note,
    ...(tips.length ? { tip: tips.join(joinSep()) } : {}),
  };
}
