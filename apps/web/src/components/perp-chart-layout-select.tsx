import { cn, Popover, PopoverContent, PopoverTrigger, Switch } from '@hoko/ui';
import { useId, useState } from 'react';
import { ChartLayoutIcon } from '@/components/chart-layout-icon';
import { ActionHint } from '@/components/hint';
import { InfoTip } from '@/components/stat-row';
import { t } from '@/i18n';
import {
  CHART_GRIDS,
  type ChartGrid,
  type ChartGridDef,
} from '@/lib/vela/chart-grids';
import type { LayoutSync } from '@/lib/vela/chart-layout-sync';

/** The menu's rows: layouts grouped by how many charts they show, 1–6 */
const ROWS: readonly [number, readonly ChartGridDef[]][] = [
  1, 2, 3, 4, 5, 6,
].map((n) => [n, CHART_GRIDS.filter((g) => g.names.length === n)]);

/**
 * The basic chart's split layout menu (#1689, #1698): TradingView's layout
 * popover — one row per chart count, each row that count's layouts as
 * icons drawn from their geometry, the current one highlighted. Desktop
 * toolbar only — the small-screen chart stays one chart. The trigger is the
 * current layout's icon alone, the size of the toolbar's other icons.
 * Under the icons, "Sync in layout" (#1717)
 */
export function ChartLayoutSelect({
  value,
  onChange,
  sync,
  onSyncChange,
}: {
  value: ChartGrid;
  onChange: (v: ChartGrid) => void;
  sync: LayoutSync;
  onSyncChange: (v: LayoutSync) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ActionHint text={t('perp-chart-layout-hint')}>
        <PopoverTrigger asChild>
          <button
            type='button'
            aria-label={t('perp-chart-layout')}
            className='flex shrink-0 items-center rounded p-0.5 text-muted-foreground hover:text-foreground data-[state=open]:text-foreground'
          >
            <ChartLayoutIcon grid={value} className='size-3' />
          </button>
        </PopoverTrigger>
      </ActionHint>
      <PopoverContent align='end' className='w-auto p-2'>
        <ChartLayoutGrid
          value={value}
          onPick={(g) => {
            setOpen(false);
            if (g !== value) onChange(g);
          }}
        />
        <ChartLayoutSyncSection value={sync} onChange={onSyncChange} />
      </PopoverContent>
    </Popover>
  );
}

/** The popover's body: the rows of layout icons */
export function ChartLayoutGrid({
  value,
  onPick,
}: {
  value: ChartGrid;
  onPick: (v: ChartGrid) => void;
}) {
  return (
    <div className='flex flex-col gap-1'>
      {ROWS.map(([n, grids]) => (
        <div key={n} className='flex items-center gap-1'>
          <span className='w-3 shrink-0 text-center text-[11px] text-muted-foreground tabular-nums'>
            {n}
          </span>
          {grids.map((g) => (
            // No hover hint (#1702): the icon already is the layout, and a
            // hint popping over the neighbouring icons got in the way while
            // the pointer moved across the row. The name stays for readers
            <button
              key={g.id}
              type='button'
              aria-label={t(g.label)}
              aria-pressed={g.id === value}
              onClick={() => onPick(g.id)}
              className={cn(
                'rounded p-1 text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
                g.id === value && 'bg-secondary text-foreground',
              )}
            >
              <ChartLayoutIcon grid={g.id} className='size-5' />
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

/** The section's rows, in TradingView's order */
const SYNC_ROWS = [
  {
    key: 'crosshair',
    label: 'perp-chart-layout-sync-crosshair',
    help: 'perp-chart-layout-sync-crosshair-hint',
  },
  {
    key: 'dateRange',
    label: 'perp-chart-layout-sync-date-range',
    help: 'perp-chart-layout-sync-date-range-hint',
  },
] as const;

/**
 * "Sync in layout" (#1717, Discussion #1716, after TradingView's layout
 * popover): crosshair and date range across the cells. Only these two:
 * the cells always show the page's contract, drawings always sync, and
 * interval / time sync are not built. Editable on a one-chart layout too —
 * the switches apply once the chart is split, so there is nothing to explain
 * there. The popover stays open on a toggle (unlike a layout pick): both
 * switches are often set together
 */
export function ChartLayoutSyncSection({
  value,
  onChange,
}: {
  value: LayoutSync;
  onChange: (v: LayoutSync) => void;
}) {
  const id = useId();
  return (
    <div className='mt-2 border-border border-t pt-2'>
      <div className='px-1 pb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wide'>
        {t('perp-chart-layout-sync')}
      </div>
      {SYNC_ROWS.map((row) => (
        <div
          key={row.key}
          className='flex items-center justify-between gap-4 px-1 py-1'
        >
          <div className='flex min-w-0 items-center gap-0.5'>
            <label htmlFor={`${id}-${row.key}`} className='min-w-0 text-xs'>
              {t(row.label)}
            </label>
            <InfoTip text={t(row.help)} adjacent />
          </div>
          <Switch
            id={`${id}-${row.key}`}
            size='sm'
            checked={value[row.key]}
            onCheckedChange={(on) => onChange({ ...value, [row.key]: on })}
          />
        </div>
      ))}
    </div>
  );
}
