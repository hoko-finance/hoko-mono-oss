import type { OptionPanelPosition } from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { t } from '@/i18n';
import { truncFixed } from '@/lib/truncate';

/**
 * Return-rate explanation: the formula + "how much after fees". Same
 * approach as the perp table, but the **denominator differs**, so that
 * side's copy can't be reused.
 *
 * The denominator is the **opening premium** (avg price × position size),
 * not margin: buy-to-open option positions don't tie up margin at all (on
 * OKX demo trading, four long positions all had `imr` 0), so using margin
 * as the denominator divides by zero. On those four positions,
 * `upl ÷ (avgPx × size)` matched the exchange's `uplRatio` digit for digit
 * (0.2894914266 / 0.2667670993 / 0.218877367 / 0.1991971171), hence this
 * wording. **The seller side (premium received, margin tied up) is
 * untested** — the demo account at hand is an acctLv=1 cash account that
 * can't open short option positions, so the copy and the after-fee
 * **figure below are buyer-only**, with no claim about the seller's
 * denominator (only that the number comes from the exchange).
 * Deribit doesn't provide this number; that cell is always "—".
 *
 * Its own file rather than inside `option-activity-panel.tsx`: the
 * denominator needs a component-level regression lock (see the same-named
 * `.test.tsx`), and importing the whole six-thousand-line panel into a test
 * would drag in the api client, router and stores with it.
 *
 * The after-fee tier works as for perps (the exchange's return rate is
 * gross; fees are already deducted from the account but not in that
 * percentage); the fee is the one from the realized PnL breakdown — money
 * actually deducted. Closing will charge another fee, which hasn't happened
 * yet and isn't estimated. When the breakdown is unavailable (Deribit) or
 * the opening premium can't be computed, the whole block is omitted,
 * leaving just the formula.
 */
export function OptionRatioHintBody({
  position: p,
  entryPremium,
  format,
}: {
  position: OptionPanelPosition;
  /**
   * Opening premium = avg price × position size, same source as the row's
   * cell
   */
  entryPremium: number;
  /**
   * How amounts print: same as the breakdown popover (see fmtPart,
   * **includes the settlement-currency unit**)
   */
  format: (v: string | number) => string;
}) {
  const ratio = Number(p.unrealizedPnlRatio);
  const fee = Number(p.realizedPnlParts?.fee);
  /**
   * **Buyer side only** (`side === 'long'`, buy-to-open, premium paid).
   *
   * The denominator was established by testing: on four long positions
   * `upl ÷ opening premium` matched the exchange's `uplRatio` digit for
   * digit. A sell-to-open position ties up margin and the premium is a small
   * amount received, so that ratio's denominator is almost certainly not the
   * opening premium — using it to fold in fees would inflate this tier
   * several-fold, printing a percentage with no basis.
   *
   * Restrained copy with the number still computed would contradict itself:
   * the line above already says "买入开仓付出的那笔钱" (the amount paid to
   * buy-to-open), so the same formula can't be applied to seller positions
   * here. The seller-side denominator is untested (the demo account at hand
   * is an acctLv=1 cash account that can't open option shorts), so it's
   * **not computed** — open it up once an acctLv≥2 demo key has tested it;
   * don't write a guessed formula on the theory that "it should be margin".
   */
  const net =
    p.side === 'long' &&
    Number.isFinite(ratio) &&
    p.unrealizedPnlRatio !== undefined &&
    Number.isFinite(fee) &&
    fee !== 0 &&
    entryPremium > 0
      ? ratio + fee / entryPremium
      : undefined;
  return (
    <span className='flex flex-col gap-2 font-sans text-[11px]'>
      <span>
        {p.side === 'long'
          ? t('option-roe-unrealized-pnl-entry-premium')
          : // Seller side: denominator untested, only state the number's
            // **origin** — it comes from the exchange and matches the figure
            // on the exchange App's position page; no formula invented here
            t('option-roe-comes-from-exchange-matches-figure')}
      </span>
      {net !== undefined && (
        <>
          <span className='grid grid-cols-[auto_auto] gap-x-6 gap-y-1 border-input border-t pt-2'>
            <span className='text-faint'>{t('perp-after-fees')}</span>
            <span
              className={cn(
                'text-right font-mono',
                net >= 0 ? 'text-up' : 'text-down',
              )}
            >
              {`${net >= 0 ? '+' : '-'}${truncFixed(Math.abs(net * 100), 2)}%`}
            </span>
            <span className='text-faint'>{t('positions-net-fees')}</span>
            <span className='text-right font-mono text-down'>
              {format(fee)}
            </span>
          </span>
          <span className='text-faint'>
            {t('perp-these-fees-actually-charged-opening-any')}
          </span>
        </>
      )}
    </span>
  );
}
