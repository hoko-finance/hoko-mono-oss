import type { PositionHistoryRow } from '@hoko/schemas';
import { useState } from 'react';
import {
  closePnlNote,
  fmtBreakdownUsd,
  REVIEW_PNL_DP,
} from '@/components/close-pnl-value';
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
 * Realized PnL of a review **position** (#1286) and its breakdown: closing
 * PnL / fees / funding, the same breakdown component the position tables
 * use.
 *
 * Three funding states, each spelled out:
 * - known (exchange record or bill sum) — a number, 0 included: a perp that
 *   never crossed a settlement really paid 0, and the source is known;
 * - unknown (perp, nothing usable) — the row says "未计入" (not included) and
 *   the equation drops funding: printing 0 would assert "paid no funding";
 * - options — no funding concept; the row is hidden (`dropZeroFunding`).
 */
export function positionPnlBreakdown(
  r: PositionHistoryRow,
): RealizedPnlBreakdown | undefined {
  if (r.realizedPnlUsd === undefined || !r.pnlParts) return undefined;
  const known = realizedPnlBreakdown({
    total: r.realizedPnlUsd,
    parts: {
      closingPnl: r.pnlParts.closingPnl,
      fee: r.pnlParts.fee,
      funding: r.pnlParts.funding ?? '0',
    },
    // Half of the breakdown's last printed digit (4 decimals)
    epsilon: 0.00005,
    dropZeroFunding: r.marketType !== 'perp',
  });
  if (!known || r.fundingIncluded) return known;
  return {
    rows: known.rows.map((row) =>
      row.label === t('perp-funding')
        ? { ...row, display: t('positions-funding-not-included') }
        : row,
    ),
    equation: t('positions-realized-pnl-closed-pnl-fees-excludes-funding'),
  };
}

export { fmtBreakdownUsd };

/**
 * Converted coin-margined option PnL (#774). Closed in one step, the rate is
 * that close's (or settlement's) index price; across several it's the
 * weighted average the API computed, and must say so. Undefined when not
 * converted.
 */
export function positionPnlNote(r: PositionHistoryRow): string | undefined {
  if (r.realizedPnlUsd === undefined) return undefined;
  if (
    r.closes.length > 1 &&
    r.pnlCcy &&
    r.realizedPnlCcy !== undefined &&
    r.pnlUsdRate
  ) {
    return t('positions-converted-weighted-index-price-v0-original', {
      v0: fmtUsd(r.pnlUsdRate),
      v1: fmtCcyAmount(r.realizedPnlCcy, r.pnlCcy, { min: 4, max: 8 }),
    });
  }
  return closePnlNote({
    ...r,
    parts: r.closes.length,
    closeKind: r.closes.at(-1)?.closeKind ?? 'fill',
  });
}

/**
 * The PnL cell: the value, hover popover on desktop, a bottom Sheet on tap
 * where there's no hover (`sheet`) — same split as the perp positions table.
 * Unknown funding isn't flagged next to the value (it crowded the column);
 * the breakdown says "未计入" (not included) on its funding row.
 */
export function PositionPnlValue({
  r,
  sheet = false,
}: {
  r: PositionHistoryRow;
  sheet?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (r.realizedPnlUsd === undefined) return <>{t('positions-unattributed')}</>;
  const note = positionPnlNote(r);
  const value = `${note ? '≈' : ''}${fmtSignedUsd(r.realizedPnlUsd, REVIEW_PNL_DP)}`;
  const breakdown = positionPnlBreakdown(r);
  if (!breakdown) return note ? <Hint text={note}>{value}</Hint> : value;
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
        note ? (
          <span className='flex flex-col gap-2'>
            {body}
            <span className='font-sans text-[11px] text-faint'>{note}</span>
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
