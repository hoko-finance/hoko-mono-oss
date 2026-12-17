import { cn } from '@hoko/ui';
import { Fragment } from 'react';
import { ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';

/**
 * Breakdown of "where the realized PnL comes from", shared by the perp and
 * option position tables.
 *
 * The breakdown is necessary, not a nice-to-have: on a position that has
 * **never been closed** this column is often negative too — the opening fee
 * has already been deducted — and without a breakdown the user sees a loss
 * with no source. (Verified on OKX options: a freshly opened position's
 * `realizedPnl` equals `-fee`.)
 *
 * ## "其他" (Other) is a residual, not a field
 * The total is always the exchange's `realizedPnl`; the difference between the
 * sum of the three parts and it is recorded as "其他" (Other). OKX's total also
 * includes liquidation penalties and settled gains; replacing the total with
 * the sum of the three would undercount the penalty on liquidated positions;
 * conversely, hiding the residual breaks the equation and users would think
 * the platform miscalculated.
 *
 * ## Why display format and "how small a residual counts as float noise" are
 * left to the caller
 * The two tables have different units: perps are in USDT printed to 4
 * decimals, options can be in BTC printed to 8. Printing coin-margined options
 * the perp way turns `-0.000003 BTC` into a column of `-0.0000`, and a 0.00005
 * residual threshold in BTC is four dollars — a residual that large would
 * instead be hidden as noise.
 */
export interface RealizedPnlRow {
  label: string;
  value: string | number;
  /**
   * Printed instead of the formatted value — for a part that isn't a number
   * (the review's "funding not included", #1286: showing 0 would assert the
   * position paid none)
   */
  display?: string;
}

/**
 * Everything in the breakdown: a few rows of numbers + the equation that says
 * "how to read this table"
 */
export interface RealizedPnlBreakdown {
  rows: RealizedPnlRow[];
  /**
   * Footnote of the popover / subtitle of the Sheet; whether the funding row
   * shows rewrites it
   */
  equation: string;
}

export interface RealizedPnlParts {
  closingPnl: string;
  funding: string;
  fee: string;
}

/**
 * Builds the breakdown **data** (not nodes): it has two differently shaped
 * outlets — on wide screens a hover popover (`Hint` on the value; that column
 * has no separate column label, the header is the label), on small screens a
 * bottom Sheet (the entry is on the label; the value cell is already the bold
 * main value, and adding an underline would read as "this number is
 * clickable"). Both must share one source — change the breakdown definition in
 * one and miss the other, and the two breakpoints tell different stories.
 *
 * Returns undefined when upstream gives no total or breakdown (old snapshots;
 * Deribit gives only the total), and callers then **omit the entry
 * entirely**: an entry that opens onto nothing is worse than no entry (same as
 * TpslSummary).
 */
export function realizedPnlBreakdown({
  total,
  parts,
  epsilon,
  dropZeroFunding,
}: {
  /**
   * The total the exchange gives (the caller decides whether to use the
   * native-currency or USD-converted one)
   */
  total: string | number | undefined;
  parts: RealizedPnlParts | undefined;
  /**
   * A residual below this omits the "其他" (Other) row — that's float noise,
   * not money. Use **half the last digit of the caller's display precision**
   * (perps print 4 decimals → 0.00005, options print 8 → 0.000000005): too
   * large hides real residuals, too small leaves a noise tail on every row.
   */
  epsilon: number;
  /**
   * Products whose funding fee is always 0 (options) hide that row, and the
   * equation is rewritten to two terms accordingly.
   * **Hide only 0**: leaving out a real funding fee breaks the equation on
   * the spot.
   */
  dropZeroFunding?: boolean;
}): RealizedPnlBreakdown | undefined {
  if (total === undefined || !parts) return undefined;
  const n = (v: string) => Number(v) || 0;
  const funding = n(parts.funding);
  const rest = Number(total) - (n(parts.closingPnl) + funding + n(parts.fee));
  const hideFunding = dropZeroFunding === true && funding === 0;
  return {
    rows: [
      { label: t('positions-realized-pnl'), value: total },
      { label: t('perp-closed-pnl'), value: parts.closingPnl },
      ...(hideFunding
        ? []
        : [
            {
              label: t('perp-funding'),
              value: parts.funding,
            } as RealizedPnlRow,
          ]),
      { label: t('order-fee'), value: parts.fee },
      ...(Math.abs(rest) >= epsilon
        ? [{ label: t('perp-other'), value: rest } as RealizedPnlRow]
        : []),
    ],
    equation: hideFunding
      ? t('perp-realized-pnl-closed-pnl-fees')
      : t('perp-realized-pnl-closed-pnl'),
  };
}

/**
 * Amount coloring: positive in the up color, negative in the down color, 0 in
 * the foreground color (these parts are always 0 on a fresh position; coloring
 * them all green would mislead)
 */
export function realizedRowTone(v: string | number): string {
  return Number(v) > 0 ? 'text-up' : Number(v) < 0 ? 'text-down' : '';
}

/**
 * How to print one amount cell: supplied by the caller per its table's units
 * (see the note at the top of this file)
 */
export type RealizedPnlFormat = (v: string | number) => string;

/**
 * The small table in the wide-screen hover popover (within `max-w-64`, hence
 * the compact layout)
 */
export function RealizedPnlHintBody({
  breakdown,
  format,
}: {
  breakdown: RealizedPnlBreakdown;
  format: RealizedPnlFormat;
}) {
  return (
    <span className='flex flex-col gap-2 font-sans text-[11px]'>
      <span className='grid grid-cols-[auto_auto] gap-x-6 gap-y-1'>
        {breakdown.rows.map((r) => (
          <Fragment key={r.label}>
            <span className='text-faint'>{r.label}</span>
            <span
              className={cn(
                'text-right font-mono',
                r.display === undefined
                  ? realizedRowTone(r.value)
                  : 'text-faint',
              )}
            >
              {r.display ?? format(r.value)}
            </span>
          </Fragment>
        ))}
      </span>
      <span className='border-input border-t pt-2 text-faint'>
        {breakdown.equation}
      </span>
    </span>
  );
}

/**
 * The small-screen bottom Sheet (a centered dialog on wide screens, see
 * ModalSheet).
 *
 * Same data as the hover popover, different layout: the Sheet has the full
 * screen width, so labels and amounts hug opposite edges, line spacing opens
 * up, and the equation moves under the title as a subtitle — here it explains
 * "how to read this table" rather than being a footnote. On phones this is
 * the only place the breakdown can be read (no hover), so it deserves the
 * room.
 */
export function RealizedPnlSheet({
  breakdown,
  format,
  notes,
  onClose,
}: {
  breakdown: RealizedPnlBreakdown;
  format: RealizedPnlFormat;
  /**
   * Footnotes under the rows (what the popover prints under the equation):
   * a conversion basis, "funding is counted on the position" (#1340)
   */
  notes?: readonly string[];
  onClose: () => void;
}) {
  return (
    <ModalSheet onClose={onClose} className='md:w-100'>
      <div className='flex flex-col gap-4 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='flex flex-col gap-1'>
          <div className='font-semibold text-base'>
            {t('positions-realized-pnl')}
          </div>
          <div className='text-[11px] text-muted-foreground'>
            {breakdown.equation}
          </div>
        </div>
        <div className='flex flex-col'>
          {breakdown.rows.map((r) => (
            <div
              key={r.label}
              className='flex items-center justify-between gap-4 py-2.5 text-sm'
            >
              <span className='text-muted-foreground'>{r.label}</span>
              <span
                className={cn(
                  'font-mono',
                  r.display === undefined
                    ? realizedRowTone(r.value)
                    : 'text-faint',
                )}
              >
                {r.display ?? format(r.value)}
              </span>
            </div>
          ))}
        </div>
        {notes?.length ? (
          <div className='flex flex-col gap-1 text-[11px] text-muted-foreground'>
            {notes.map((s) => (
              <span key={s}>{s}</span>
            ))}
          </div>
        ) : null}
      </div>
    </ModalSheet>
  );
}
