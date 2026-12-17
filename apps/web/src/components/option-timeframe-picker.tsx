import {
  type ChartInterval,
  chartIntervalMs,
  type ExchangeId,
  type OptionCandlePriceType,
  optionCandleIntervals,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { Check, ChevronDown, Pencil } from 'lucide-react';
import { useState } from 'react';
import { t } from '@/i18n';
import { useOptionPinnedTimeframes, useUiStore } from '@/stores/ui';
import { MODAL_BODY, ModalSheet } from './modal-sheet';
// One label for both charts' intervals: the option chart's own copy had
// already drifted from the perp one in English (`2H` vs `2h`)
import { timeframeLabel } from './perp-timeframe-picker';

/**
 * Intervals the option chart offers for this exchange and price basis: the
 * exchange's documented list (schemas' `optionCandleIntervals`) minus `3M`.
 * Vela derives a bar's duration from its timeframe string with a
 * case-insensitive `(\d+)(m|h|d|w)` and only knows a **bare** `M` as a
 * month, so `3M` would be drawn as 3-minute bars
 */
export function optionChartIntervals(
  exchange: ExchangeId,
  basis: OptionCandlePriceType,
): ChartInterval[] {
  return optionCandleIntervals(exchange, basis).filter((i) => i !== '3M');
}

/**
 * The interval to chart: the stored one when this exchange / basis has it,
 * else the nearest one not longer than it (OKX 2D → Deribit 1D, 1W → 1D),
 * else the shortest. Not written back: switching back to OKX restores the
 * user's choice, the same way the price basis does
 */
export function resolveOptionInterval(
  stored: string,
  list: readonly ChartInterval[],
): ChartInterval {
  const hit = list.find((i) => i === stored);
  if (hit) return hit;
  const want =
    stored in chartIntervalMs
      ? chartIntervalMs[stored as ChartInterval]
      : chartIntervalMs['1H'];
  let best: ChartInterval | undefined;
  for (const i of list) if (chartIntervalMs[i] <= want) best = i;
  return best ?? list[0] ?? '1H';
}

/**
 * Interval row of the option chart (modelled on OKX's mobile option page),
 * at the front of Vela's top bar on both layouts: the pinned intervals as
 * flat buttons, then "更多" opening a sheet (a centred dialog from md up)
 * with the pinned set and every interval, where the pinned set is edited.
 *
 * "All" is what the exchange documents for the current price basis
 * (`optionChartIntervals`): OKX trade price has 2D / 3D that its mark-price
 * candles lack, Deribit stops at 1D. Nothing is derived on the option chart.
 */
export function OptionTimeframePicker({
  value,
  onChange,
  intervals,
}: {
  value: ChartInterval;
  onChange: (tf: ChartInterval) => void;
  /** What this exchange / basis offers (`optionChartIntervals`) */
  intervals: readonly ChartInterval[];
}) {
  const storedPins = useOptionPinnedTimeframes();
  // Pins this exchange lacks stay stored but hidden; if none are left (all
  // pins were OKX-only), the first few it has stand in
  const shownPins = storedPins.filter((tf) => intervals.includes(tf));
  const pinned = shownPins.length ? shownPins : intervals.slice(0, 4);
  const setPinned = useUiStore((s) => s.setOptionPinnedTimeframes);
  const [sheet, setSheet] = useState(false);
  const [editing, setEditing] = useState(false);
  const offRow = !pinned.includes(value);

  const close = () => {
    setSheet(false);
    setEditing(false);
  };
  const pick = (tf: ChartInterval) => {
    onChange(tf);
    close();
  };
  const togglePin = (tf: ChartInterval) => {
    const on = pinned.includes(tf);
    // The row never goes empty: the last pinned interval can't be removed
    if (on && pinned.length === 1) return;
    // Edit against the stored set, so pins for another exchange survive
    const base = shownPins.length ? storedPins : [...storedPins, ...pinned];
    const next = on ? base.filter((x) => x !== tf) : [...base, tf];
    setPinned([...new Set(next)]);
  };

  const flat = (active: boolean) =>
    cn(
      'tap-h shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px]',
      active
        ? 'bg-secondary font-semibold text-foreground'
        : 'text-muted-foreground hover:text-foreground',
    );
  const cell = (active: boolean) =>
    cn(
      'tap-h flex items-center justify-center gap-1 rounded-md border py-2 text-sm',
      active
        ? 'border-foreground font-semibold text-foreground'
        : 'border-transparent bg-secondary text-muted-foreground',
    );

  return (
    <>
      <div className='flex min-w-0 items-center gap-0.5'>
        {pinned.map((tf) => (
          <button
            key={tf}
            type='button'
            aria-pressed={value === tf}
            onClick={() => onChange(tf)}
            className={flat(value === tf)}
          >
            {timeframeLabel(tf)}
          </button>
        ))}
        <button
          type='button'
          aria-haspopup='dialog'
          aria-expanded={sheet}
          onClick={() => setSheet(true)}
          // An interval picked from the sheet that isn't pinned shows here,
          // highlighted, so the row still says what the chart is on
          className={cn(flat(offRow), 'flex items-center gap-0.5')}
        >
          {offRow ? timeframeLabel(value) : t('option-tf-more')}
          <ChevronDown size={12} />
        </button>
      </div>
      {sheet && (
        <ModalSheet onClose={close} className='md:w-105'>
          <div className={MODAL_BODY}>
            <h3 className='font-semibold text-base'>{t('option-tf-pinned')}</h3>
            <div className='mt-3 grid grid-cols-4 gap-2'>
              {pinned.map((tf) => (
                <button
                  key={tf}
                  type='button'
                  onClick={() => pick(tf)}
                  className={cell(value === tf)}
                >
                  {timeframeLabel(tf)}
                </button>
              ))}
            </div>
            <div className='mt-5 flex items-center justify-between'>
              <h3 className='font-semibold text-base'>{t('option-tf-all')}</h3>
              <button
                type='button'
                onClick={() => setEditing((v) => !v)}
                className='tap-h flex items-center gap-1 text-muted-foreground text-sm hover:text-foreground'
              >
                {editing ? (
                  t('option-tf-done')
                ) : (
                  <>
                    {t('option-tf-edit')}
                    <Pencil size={14} />
                  </>
                )}
              </button>
            </div>
            {editing && (
              <p className='mt-1 text-faint text-xs'>
                {t('option-tf-edit-hint')}
              </p>
            )}
            <div className='mt-3 grid grid-cols-4 gap-2'>
              {intervals.map((tf) => {
                const on = pinned.includes(tf);
                return editing ? (
                  <button
                    key={tf}
                    type='button'
                    aria-pressed={on}
                    onClick={() => togglePin(tf)}
                    className={cell(on)}
                  >
                    {on && <Check size={14} />}
                    {timeframeLabel(tf)}
                  </button>
                ) : (
                  <button
                    key={tf}
                    type='button'
                    onClick={() => pick(tf)}
                    className={cell(value === tf)}
                  >
                    {timeframeLabel(tf)}
                  </button>
                );
              })}
            </div>
          </div>
        </ModalSheet>
      )}
    </>
  );
}
