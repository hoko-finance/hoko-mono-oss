import type { PerpOrderResult } from '@hoko/schemas';
import { toast } from 'react-toastify';
import { joinSep, t } from '@/i18n';
import { fmtSize } from '@/lib/perp-format';

/**
 * Ack toast after a regular order (limit / market) is accepted. Shared by the
 * order panel and the chart quick-order overlay (#1040): orders from the
 * overlay and from the panel are the same kind of order, so "已提交 / 已成交"
 * (submitted / filled) and the wording for unregistered protection legs must
 * be identical word for word.
 */
export function toastPerpPlaced(
  r: PerpOrderResult,
  {
    side,
    reducing,
    base,
  }: {
    side: 'buy' | 'sell';
    /** This order carries reduceOnly: buy closes a short, sell closes a long */
    reducing: boolean;
    base: string;
  },
): void {
  // With reduce-only, buy is **close short** and sell is close long: use the
  // two words on the button, otherwise "开空 已提交" (open short submitted)
  // makes people think they just reversed into a new position
  const head = t('perp-v0-v1-base-v3', {
    v0: reducing
      ? side === 'buy'
        ? t('perp-close-short')
        : t('perp-close-long')
      : side === 'buy'
        ? t('perp-open-long')
        : t('perp-open-short'),
    v1: fmtSize(r.quantity),
    base,
    v3: r.status === 'filled' ? t('perp-filled') : t('perp-submitted'),
  });
  const missing = r.tpsl?.attached.filter((l) => l.registered === false) ?? [];
  /**
   * Unregistered protection legs must go through error rather than success
   * with an extra sentence: this toast is the only real-time signal the user
   * will see, and "order placed but stop-loss not attached" is a state where
   * they need to **do something now** (cancel and re-place, or attach on the
   * exchange). Mixed into a green success toast, that half-sentence gets
   * skimmed as routine.
   *
   * Report only `registered === false` — unverified (absent) is not reported;
   * see perpTpslLeg.registered in schemas.
   */
  const platform = r.tpsl?.attached.some((l) => l.carrier === 'platform');
  /**
   * The TTL sentence reads the **ack** rather than the local ttlMinutes: what
   * actually applies is what the server stored (an idempotent replay returns
   * the previous order's value, which can differ from what's in the form now).
   * Fully filled orders don't mention it — "N 分钟未成交自动撤销" (auto-cancel
   * if unfilled within N minutes) is noise on a filled order, and users would
   * read it as "did it fill or not" (same trade-off as option
   * orderStatusLine).
   */
  const ttlNote =
    r.ttlMinutes && r.status !== 'filled'
      ? r.ttlMinutes % 60 === 0
        ? t('perp-cancelled-automatically-if-unfilled-after-v0', {
            v0: r.ttlMinutes / 60,
          })
        : t('perp-cancelled-automatically-if-unfilled-after-v0-min', {
            v0: r.ttlMinutes,
          })
      : '';
  if (missing.length) {
    toast.error(
      platform
        ? t('perp-head-but-hoko-side-protection-v1', {
            head,
            v1: missing
              .map((l) =>
                l.leg === 'takeProfit'
                  ? t('perp-take-profit')
                  : t('perp-stop-loss'),
              )
              .join(joinSep()),
          })
        : t('perp-head-but-exchange-did-not-register', {
            head,
            v1: missing
              .map((l) =>
                l.leg === 'takeProfit'
                  ? t('perp-take-profit')
                  : t('perp-stop-loss'),
              )
              .join(joinSep()),
          }),
    );
  } else {
    toast.success(
      `${head}${
        r.tpsl?.attached.length
          ? platform
            ? t('perp-tp-sl-monitored-fired-hoko-once')
            : t('perp-tp-sl-placed-together-order')
          : ''
      }${ttlNote}`,
    );
  }
}
