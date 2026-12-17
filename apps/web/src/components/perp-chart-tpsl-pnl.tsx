import { cn } from '@hoko/ui';
import { type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '@/i18n';
import type { PriceLevel } from '@/lib/chart-overlays';
import { ladderPreviewText } from '@/lib/ladder-preview';
import { fmtSignedUsd } from '@/lib/perp-format';
import { fmtPrice } from '@/lib/price-format';
import { truncFixed } from '@/lib/truncate';
import type { LabelAnchor } from '@/lib/vela/perp-vela-chart';

/**
 * Estimated-PnL popover for TP/SL lines (#1044, decision #1035 item 2): the
 * label shows the figure **without** fees; hovering the price tag shows
 * this popover listing "不含手续费 / 预估平仓
 * 手续费 / 扣除后" (Excl. fees / Est. closing fee / After fees). The numbers
 * are computed in chart-overlays' estimateTpslPnl; this only displays them.
 *
 * The popover sits next to the price tag, mounted on body (fixed), outside
 * the chart's pointer path (`pointer-events: none`), and hides when the
 * pointer leaves the tag. Touch has no hover: a tap on the tag opens the tap
 * menu (perp-chart-tap-menu), which shows the same rows (TpslPnlRows).
 */
export function useChartTpslPnl(
  protection: readonly PriceLevel[],
  tick: string | undefined,
): {
  hover: (key: string | undefined, anchor?: LabelAnchor) => void;
  popover: ReactNode;
} {
  const [shown, setShown] = useState<{
    key: string;
    anchor: LabelAnchor;
  } | null>(null);
  const level = shown
    ? protection.find((l) => l.key === shown.key && l.est)
    : undefined;

  const has = (key: string) => protection.some((l) => l.key === key && l.est);
  const hover = (key: string | undefined, anchor?: LabelAnchor) =>
    setShown((s) => {
      if (!key || !anchor || !has(key)) return s === null ? s : null;
      return s?.key === key ? s : { key, anchor };
    });

  const popover =
    shown && level?.est
      ? createPortal(
          <TpslPnlCard level={level} anchor={shown.anchor} tick={tick} />,
          document.body,
        )
      : null;
  return { hover, popover };
}

function TpslPnlCard({
  level,
  anchor,
  tick,
}: {
  level: PriceLevel;
  anchor: LabelAnchor;
  tick: string | undefined;
}) {
  if (!level.est) return null;
  return (
    <PriceTagPopover anchor={anchor}>
      <TpslPnlRows level={level} tick={tick} />
    </PriceTagPopover>
  );
}

/**
 * The card beside a line's price tag: above the tag with right edges aligned
 * (the tag is drawn on the chart's right side), below it when too close to
 * the viewport top. Fixed, outside the chart's pointer path, so it never
 * steals the hover that shows it. Shared by #1044's TP/SL popover and the
 * draft SL's cost popover (#1826) so the two read as one family
 */
export function PriceTagPopover({
  anchor,
  children,
}: {
  anchor: LabelAnchor;
  children: ReactNode;
}) {
  const below = anchor.top < 140;
  return (
    <div
      role='tooltip'
      className='pointer-events-none fixed z-50 w-64 rounded-md border border-border bg-popover p-2.5 text-[11px] text-popover-foreground shadow-lg'
      style={{
        right: Math.max(8, window.innerWidth - anchor.right),
        ...(below
          ? { top: anchor.bottom + 6 }
          : { bottom: window.innerHeight - anchor.top + 6 }),
      }}
    >
      {children}
    </div>
  );
}

/**
 * One "label …… amount" row of these popovers. `tone`: the amount colored
 * by its sign (PnL), else plain (fees)
 */
export function EstRow({
  label,
  value,
  strong = false,
  tone = false,
}: {
  label: string;
  value: number;
  strong?: boolean;
  tone?: boolean;
}) {
  return (
    <div className='flex items-baseline justify-between gap-6'>
      <span className='text-muted-foreground'>{label}</span>
      <span
        className={cn(
          'font-mono',
          strong && 'font-semibold',
          tone && (value > 0 ? 'text-up' : value < 0 ? 'text-down' : ''),
        )}
      >
        {fmtSignedUsd(value)}
      </span>
    </div>
  );
}

/** "0.06%": a fee rate as the popovers show it */
export function feeRateText(rate: number): string {
  return `${truncFixed(rate * 100, 3)}%`;
}

/**
 * Popover content (title + Excl. fees / Est. closing fee / After fees +
 * note). The small-screen menu from tapping a TP/SL price tag (#1050) also
 * shows these three rows — same component
 */
export function TpslPnlRows({
  level,
  tick,
}: {
  level: PriceLevel;
  tick: string | undefined;
}) {
  const est = level.est;
  if (!est) return null;
  const rate = feeRateText(est.feeRate);
  return (
    <>
      <div className='mb-1.5 font-medium'>
        {t('perp-chart-tpsl-pnl-title', {
          price: fmtPrice(level.price, tick),
        })}
      </div>
      <div className='flex flex-col gap-1'>
        <EstRow label={t('perp-chart-tpsl-pnl-gross')} value={est.gross} tone />
        <EstRow
          label={t('perp-chart-tpsl-pnl-fee', { rate })}
          value={-est.fee}
        />
        <EstRow
          label={t('perp-chart-tpsl-pnl-net')}
          value={est.net}
          strong
          tone
        />
      </div>
      <div className='mt-1.5 text-[10px] text-faint leading-snug'>
        {est.feeDefault ? `${t('perp-chart-tpsl-pnl-default-fee')} ` : ''}
        {t('perp-chart-tpsl-pnl-slippage')}
      </div>
      {level.ladderNext ? (
        // The ladder's next move (#2244): where this stop goes after the
        // next TP — the line itself is drawn faint on the chart
        <div className='mt-1.5 border-border border-t pt-1.5 text-warning leading-snug'>
          {ladderPreviewText(level.ladderNext, tick)}
        </div>
      ) : null}
    </>
  );
}
