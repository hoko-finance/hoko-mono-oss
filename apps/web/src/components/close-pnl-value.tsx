import type { PositionCloseRow } from '@hoko/schemas';
import { useState } from 'react';
import { Hint } from '@/components/hint';
import {
  type RealizedPnlBreakdown,
  RealizedPnlHintBody,
  RealizedPnlSheet,
  realizedPnlBreakdown,
} from '@/components/realized-pnl';
import { t } from '@/i18n';
import { fmtCcyAmount, fmtSignedUsd, fmtUsd } from '@/lib/perp-format';

/**
 * Converted PnL must say "at which moment's index price, and what the
 * original value was" (#774). Not converted (native USD, or unattributable)
 * returns undefined.
 */
export function closePnlNote(r: PositionCloseRow): string | undefined {
  if (r.realizedPnlUsd === undefined) return undefined;
  if (!r.pnlCcy || r.realizedPnlCcy === undefined || !r.pnlUsdRate) {
    return undefined;
  }
  return t(
    r.closeKind === 'settlement'
      ? 'positions-converted-index-price-settlement-v0-original'
      : 'positions-converted-index-price-close-v0-original',
    {
      v0: fmtUsd(r.pnlUsdRate),
      v1: fmtCcyAmount(r.realizedPnlCcy, r.pnlCcy, { min: 4, max: 8 }),
    },
  );
}

/** Decimals of the review's realized PnL column (positions and their closes) */
export const REVIEW_PNL_DP = 5;

/**
 * Breakdown amounts: 4 decimals, so funding tails don't print as 0.00.
 * Lives here rather than in review-pnl.tsx because that file imports this
 * one (an import the other way would be a cycle).
 */
export const fmtBreakdownUsd = (v: string | number) =>
  fmtCcyAmount(v, 'USD', { min: 4, max: 8 });

/**
 * Breakdown of **one close** (#1340): closing PnL / fee. The row carries the
 * net amount (`realizedPnlUsd`, fee already deducted) and the fee magnitude
 * of its closing fills (`feeUsd`), so the gross is derived — no API change.
 *
 * No funding row, deliberately. Funding exists only per **position**
 * (the exchange's per-position total, or the bill sum over the holding
 * window); splitting it over single closes by quantity or time would be a
 * guess, and this repo never guesses funding (it would read as "this close
 * paid that much"). The perp popover instead says it is counted on the
 * position row. Undefined without a fee: a popover showing a 0 fee would
 * assert the close was free.
 */
export function closePnlBreakdown(
  r: PositionCloseRow,
): RealizedPnlBreakdown | undefined {
  if (r.realizedPnlUsd === undefined || r.feeUsd === undefined) {
    return undefined;
  }
  const fee = Number(r.feeUsd);
  return realizedPnlBreakdown({
    total: r.realizedPnlUsd,
    parts: {
      closingPnl: String(Number(r.realizedPnlUsd) + fee),
      fee: String(-fee),
      funding: '0',
    },
    // Half of the breakdown's last printed digit (4 decimals)
    epsilon: 0.00005,
    dropZeroFunding: true,
  });
}

/**
 * PnL value on a review close row. Coin-margined option PnL is USD
 * converted at the index price at close (or at settlement, if settled)
 * (#774), **not a dollar figure from the exchange** — prefixed with `≈` and
 * a note stating the rate and original value, so it isn't read as the same
 * thing as native USD PnL. Unattributable rows say so explicitly instead of
 * showing 0. Same precision as the position row above it (`REVIEW_PNL_DP`).
 *
 * With a fee the value also opens the closing PnL / fee breakdown: hover
 * popover on desktop, a bottom Sheet on tap where there's no hover
 * (`sheet`) — the same split as the position row (`PositionPnlValue`).
 */
export function ClosePnlValue({
  r,
  sheet = false,
}: {
  r: PositionCloseRow;
  sheet?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (r.realizedPnlUsd === undefined) return <>{t('positions-unattributed')}</>;
  const note = closePnlNote(r);
  const value = `${note ? '≈' : ''}${fmtSignedUsd(r.realizedPnlUsd, REVIEW_PNL_DP)}`;
  const breakdown = closePnlBreakdown(r);
  if (!breakdown) return note ? <Hint text={note}>{value}</Hint> : value;
  const fundingNote =
    r.marketType === 'perp'
      ? t('positions-funding-counted-on-position')
      : undefined;
  const notes = [fundingNote, note].filter((s): s is string => Boolean(s));
  const body = (
    <RealizedPnlHintBody breakdown={breakdown} format={fmtBreakdownUsd} />
  );
  if (sheet) {
    return (
      <>
        <button
          type='button'
          className='tap-area underline decoration-faint decoration-dotted underline-offset-4'
          onClick={() => setOpen(true)}
        >
          {value}
        </button>
        {open && (
          <RealizedPnlSheet
            breakdown={breakdown}
            format={fmtBreakdownUsd}
            notes={notes}
            onClose={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  return (
    <Hint
      className='underline decoration-faint decoration-dotted underline-offset-4'
      text={
        notes.length ? (
          <span className='flex flex-col gap-2'>
            {body}
            {notes.map((s) => (
              <span key={s} className='font-sans text-[11px] text-faint'>
                {s}
              </span>
            ))}
          </span>
        ) : (
          body
        )
      }
    >
      {value}
    </Hint>
  );
}
