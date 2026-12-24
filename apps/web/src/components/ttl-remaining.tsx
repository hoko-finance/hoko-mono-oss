import type { PerpPlanOrder } from '@hoko/schemas';
import { useEffect, useState } from 'react';
import { t } from '@/i18n';

/**
 * "有效期 N 分钟 / N 小时" (Valid for N min / N h) — whole hours collapse to
 * hours; don't print "有效期 120 分钟" (Valid for 120 min)
 */
export function ttlTotalText(ttlMinutes: number): string {
  return ttlMinutes % 60 === 0
    ? t('perp-v0-h-expiry', { v0: ttlMinutes / 60 })
    : t('perp-v0-min-expiry', { v0: ttlMinutes });
}

/**
 * The full explanation shown on hover/tap. **Attached by the caller**, not a
 * `title` hard-coded in `TtlRemaining`: wide-screen tables use `title`,
 * small-screen cards use `CardChip hint` (touch has no hover, so it goes
 * through the repo's own `Hint`, see components/hint.tsx). A hard-coded title
 * would stack two hints in one place on cards, and the touch one is the one
 * that can actually be opened.
 */
export function ttlHintText(ttlMinutes: number): string {
  return t('perp-v0-whatever-still-unfilled-expiry-cancelled', {
    v0: ttlTotalText(ttlMinutes),
  });
}

/**
 * `TtlRemaining`'s props for a plan order; undefined = no TTL. Its clock
 * starts at the ledger row, not at `createdTs` (the exchange's), so the start
 * is worked back from `expiresTs`
 */
export function planTtl(
  o: Pick<PerpPlanOrder, 'ttlMinutes' | 'expiresTs'>,
): { createdTs: number; ttlMinutes: number } | undefined {
  if (!o.ttlMinutes || !o.expiresTs) return undefined;
  return {
    createdTs: o.expiresTs - o.ttlMinutes * 60_000,
    ttlMinutes: o.ttlMinutes,
  };
}

/**
 * Remaining time of an order's TTL (the small bit of text on an open-order
 * row).
 *
 * ## Why the timer lives in this small component
 * Same reason as `useNowTick` in `sync-countdown.tsx`, and it matters even
 * more here: the callers are **every row of the table**. Lifting now into the
 * panel means one tick re-renders tens to hundreds of rows — just to
 * decrement one number. Each instance holds its own state, so a re-render
 * covers only itself.
 *
 * ## Why it ticks by minute, not by second
 * This cell answers "is there still time to change my mind", not a stopwatch
 * reading. At minute granularity the timer ticks every 30s (half a unit, so
 * the displayed value doesn't lag a whole minute); once in the last minute
 * the displayed value no longer changes, so instead of idling it **switches
 * to one final tick aimed at the moment of expiry**.
 *
 * That final tick can't be dropped (2026-09-18 re-review): dropping it
 * freezes the display at "剩 <1 分" (<1 min left), and since `left` is this
 * component's own state depending only on `expiresAt`, re-renders from panel
 * polling don't recompute it. An order that can't be canceled (account
 * disabled, exchange repeatedly rejecting the cancel) would then show
 * "剩 <1 分" (<1 min left) **forever** — precisely the scenario the
 * "到期待撤" (Expired, canceling) text below is written for.
 *
 * ## The base time is `createdTs`
 * Not `exchangeCreatedTs`. engine's TTL scan checks `orders.created_at`, and
 * the two time sources normally differ by some network/processing latency
 * (see `activityOrder.ttlMinutes`). Computing from the exchange's
 * registration time, an order with a 1-minute TTL would show "还剩 20 秒"
 * (20s left) when it has in fact already been canceled.
 */
export function TtlRemaining({
  createdTs,
  ttlMinutes,
}: {
  /**
   * Local persistence time (`activityOrder.createdTs`), i.e. the start of
   * the TTL clock
   */
  createdTs: number;
  ttlMinutes: number;
}) {
  const expiresAt = createdTs + ttlMinutes * 60_000;
  const [left, setLeft] = useState(() => expiresAt - Date.now());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const next = expiresAt - Date.now();
      setLeft(next);
      // Expired: the displayed value ("到期待撤" (Expired, canceling)) won't
      // change again; stop the timer
      if (next <= 0) return;
      // In the last minute the displayed value is always "剩 <1 分" (<1 min
      // left), so idling every 30s is pointless — sleep straight until the
      // moment of expiry and wake up exactly to switch to "到期待撤" (Expired,
      // canceling)
      timer = setTimeout(tick, next <= 60_000 ? next : 30_000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [expiresAt]);

  /**
   * After expiry still print "到期待撤" (Expired, canceling) rather than let it
   * vanish: the cancel takes engine's next scan (5s) plus one exchange round
   * trip, and meanwhile the row is still in the list. Printing "剩 0 分"
   * (0 min left) would look stuck, and printing nothing would make the
   * "有效期" (TTL) promise disappear out of nowhere at the last moment.
   */
  return (
    <>
      {left <= 0
        ? t('perp-expired-cancelling')
        : left <= 60_000
          ? t('perp-1-min-left')
          : t('perp-v0-min-left', { v0: Math.floor(left / 60_000) })}
    </>
  );
}
