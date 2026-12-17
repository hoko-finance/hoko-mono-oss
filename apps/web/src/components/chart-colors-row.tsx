import { ColorPicker, cn } from '@hoko/ui';
import { Palette } from 'lucide-react';
import { InfoTip } from '@/components/stat-row';
import { type MessageKey, t } from '@/i18n';
import {
  CHART_COLOR_PRESETS,
  CHART_UP_DOWN_MODES,
  type ChartUpDownMode,
} from '@/lib/chart-up-down';
import { updateChartColors, useChartUpDown } from '@/stores/chart-colors';

const UP_DOWN_LABEL = {
  'green-up': 'shell-chart-green-up',
  'red-up': 'shell-chart-red-up',
  custom: 'shell-chart-custom',
} as const satisfies Record<ChartUpDownMode, MessageKey>;

/**
 * Up / down colors, site-wide (lib/chart-up-down.ts): the theme's green-up,
 * the same pair swapped (red-up), or two picked colors — for the charts
 * (Vela + TradingView) and every up / down color on the page. Follows the
 * account (`colors:v1`, stores/chart-colors.ts) and applies live (no
 * reload); the swatches next to each choice show what it will draw.
 *
 * Kept in step both ways with the charts' own settings dialogs: an edit
 * there is mapped back onto this setting (lib/vela/candle-colors.ts,
 * lib/tv/candle-colors.ts)
 */
/** Palette icon (17px) + the row's gap-3: where the label text starts */
const INDENT = 'pl-[29px]';

export function ChartColorsRow() {
  const pref = useChartUpDown();
  const set = updateChartColors;
  // Swatches per mode. Preset modes use the fixed success / destructive
  // tokens (the theme's own pair, light or dark): `--up` / `--down` already
  // carry the current choice, so green-up's swatch would show red-up's
  const swatch = (mode: ChartUpDownMode) =>
    mode === 'custom'
      ? [pref.up, pref.down]
      : mode === 'red-up'
        ? ['var(--destructive)', 'var(--success)']
        : ['var(--success)', 'var(--destructive)'];
  return (
    <div className='border-border border-t px-4 py-3.5'>
      {/* The long "applies site-wide" note sits behind the ⓘ (hover / tap);
          the choices and pickers below start where the label starts, past
          the 17px icon + gap-3 (INDENT) */}
      <div className='flex min-w-0 items-center gap-3'>
        <Palette size={17} className='shrink-0 text-primary' />
        <div className='flex min-w-0 items-center gap-1.5'>
          <span className='font-medium text-sm'>
            {t('shell-chart-candle-colors')}
          </span>
          <InfoTip text={t('shell-chart-candle-colors-desc')} />
        </div>
      </div>
      <div className={cn('mt-2.5', INDENT)}>
        <div className='inline-flex items-center gap-0.5 rounded-lg border border-input bg-background p-0.5'>
          {CHART_UP_DOWN_MODES.map((m) => {
            const [up, down] = swatch(m);
            return (
              <button
                key={m}
                type='button'
                aria-pressed={m === pref.mode}
                onClick={() => set({ mode: m })}
                className={cn(
                  'inline-flex min-h-7 pointer-coarse:min-h-9 items-center gap-1.5 rounded-[6px] px-2.5 text-xs transition-colors',
                  m === pref.mode
                    ? 'bg-secondary font-semibold text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span aria-hidden className='flex gap-0.5'>
                  <span
                    className='h-3 w-1.5 rounded-[1px]'
                    style={{ background: up }}
                  />
                  <span
                    className='h-3 w-1.5 rounded-[1px]'
                    style={{ background: down }}
                  />
                </span>
                {t(UP_DOWN_LABEL[m])}
              </button>
            );
          })}
        </div>
      </div>
      {pref.mode === 'custom' ? (
        <div
          className={cn(
            'mt-3 flex flex-wrap items-center gap-x-4 gap-y-2',
            INDENT,
          )}
        >
          <div className='flex items-center gap-2 text-muted-foreground text-xs'>
            {t('shell-chart-up-color')}
            <ColorPicker
              label={t('shell-chart-up-color')}
              value={pref.up}
              presets={CHART_COLOR_PRESETS}
              // A picked side replaces its border / wick too (a chart's
              // dialog may have set them apart)
              onChange={(up) =>
                set({ up, borderUp: undefined, wickUp: undefined })
              }
            />
          </div>
          <div className='flex items-center gap-2 text-muted-foreground text-xs'>
            {t('shell-chart-down-color')}
            <ColorPicker
              label={t('shell-chart-down-color')}
              value={pref.down}
              presets={CHART_COLOR_PRESETS}
              onChange={(down) =>
                set({ down, borderDown: undefined, wickDown: undefined })
              }
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
