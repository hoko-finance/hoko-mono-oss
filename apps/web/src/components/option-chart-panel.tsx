import {
  type ExchangeId,
  type OptionCandlePriceType,
  supportsOptionCandlePriceType,
} from '@hoko/schemas';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { lazy, type ReactNode, Suspense, useMemo, useState } from 'react';
import {
  OptionTimeframePicker,
  optionChartIntervals,
  resolveOptionInterval,
} from '@/components/option-timeframe-picker';
import { CandlePriceSelect } from '@/components/perp-candle-price-select';
import { useMediaQuery } from '@/hooks/use-media-query';
import { useOptionInstrument } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { useChartColors } from '@/lib/chart-theme';
import { exchangeName } from '@/lib/exchanges';
import { LoadErrorLine } from '@/lib/load-errors';
import type { OptionChartStatus } from '@/lib/vela/option-vela-chart';
import { useUiStore } from '@/stores/ui';

/**
 * Vela is ~1MB: loaded only when the "K 线" tab is opened, together with its
 * locale pack (Chinese only), which must be registered before the chart is
 * built — same arrangement as the perp chart panel.
 */
/** Small-screen indicator strip: reads Vela's registry, so it rides the same lazy split */
const OptionIndicatorBar = lazy(() =>
  import('@/lib/vela/option-indicator-bar').then((m) => ({
    default: m.OptionIndicatorBar,
  })),
);

const OptionVelaChart = lazy(() =>
  Promise.all([
    import('@/lib/vela/option-vela-chart'),
    import('@/lib/vela/locale').then((m) => m.loadVelaLocale()),
  ]).then(([m]) => ({ default: m.OptionVelaChart })),
);

/**
 * A stored price basis the exchange can't serve (mark on Deribit) is read as
 * last price; the stored choice is kept, so switching back to OKX shows mark
 * again
 */
export function effectiveOptionPriceType(
  exchange: ExchangeId,
  want: OptionCandlePriceType,
): OptionCandlePriceType {
  return supportsOptionCandlePriceType(exchange, want) ? want : 'last';
}

/** Dropdown order: mark first, it's the default and the useful one */
const OPTION_PRICE_TYPES = [
  'mark',
  'last',
] as const satisfies readonly OptionCandlePriceType[];

/**
 * The price-basis dropdown on its own, for hosts that show it outside the
 * chart's top bar (the small-screen chart sheet puts it on the market
 * summary, as the headline's label). Same store and options as the top-bar
 * one. `null` where the exchange has trade-price candles only (Deribit) —
 * the panel keeps its "trade price only" note in the top bar there.
 */
export function OptionCandlePriceSelect({
  exchange,
  className,
}: {
  exchange: ExchangeId;
  className?: string;
}) {
  const want = useUiStore((s) => s.optionCandlePriceType);
  const setPriceType = useUiStore((s) => s.setOptionCandlePriceType);
  if (!supportsOptionCandlePriceType(exchange, 'mark')) return null;
  return (
    <CandlePriceSelect
      value={effectiveOptionPriceType(exchange, want)}
      options={OPTION_PRICE_TYPES}
      onChange={(v) => {
        if (v === 'mark' || v === 'last') setPriceType(v);
      }}
      hint={t('option-chart-mark-price-tip')}
      className={className}
    />
  );
}

const CHART_H = 'h-[300px] md:h-[380px]';

/**
 * Keeps the "K 线" tab's chart alive while another tab (the order book) is
 * showing: mounted the first time the tab is opened (Vela is only fetched
 * then), hidden rather than unmounted afterwards.
 *
 * Unmounting destroyed the Vela workspace on every 盘口 ↔ K 线 switch: the
 * indicators and drawings the user had added were gone, and the first screen
 * was fetched again. The option chart has no persistence of its own (a
 * contract lives days; see option-vela-chart.tsx), so staying mounted is
 * what keeps them for as long as the user stays on the contract.
 *
 * While hidden the chart keeps polling its last bar at the visible rate, so
 * it is current the moment the tab is switched back — one request every few
 * seconds against the api's 3s head-page cache.
 */
export function OptionChartTab({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  if (!opened) return null;
  return <div hidden={!active}>{children}</div>;
}

/**
 * The last defined value: a contract (or environment) that goes missing for
 * a render or two — the option chain refetching, the quote row briefly
 * absent — keeps the chart on what it showed instead of tearing the
 * workspace down to the "pick a contract" state and rebuilding it. A real
 * deselection unmounts the whole card on the page, which resets this.
 */
export function useHeldValue<T>(value: T | undefined): T | undefined {
  const [held, setHeld] = useState(value);
  if (value !== undefined && value !== held) setHeld(value);
  return value ?? held;
}

/**
 * Pro options "K 线" tab body (#1369): interval + price basis toolbar and the
 * selected contract's Vela chart. Without a contract it's an empty state —
 * the chart is per contract, there's nothing meaningful to draw before a
 * strike and side are picked.
 */
export function OptionChartPanel(props: {
  exchange: ExchangeId;
  /** undefined while the account environment is still loading */
  simulated: boolean | undefined;
  symbol: string | undefined;
  /** Price step when the contract rules haven't arrived (fallbackPriceStep) */
  fallbackTick: number;
  /**
   * Chart height classes; the small-screen full-screen sheet passes a taller
   * one (the inline card keeps CHART_H)
   */
  heightClass?: string;
  /**
   * The host renders the price-basis dropdown itself
   * (OptionCandlePriceSelect); the top bar then leaves it out
   */
  priceSelectOutside?: boolean;
  /**
   * Classes for the panel's outer box. The phone chart sheet passes
   * `flex-1 flex-col` so the chart (heightClass `flex-1`) fills the sheet
   */
  className?: string;
}) {
  const { heightClass = CHART_H } = props;
  const symbol = useHeldValue(props.symbol);
  const simulated = useHeldValue(props.simulated);
  if (!symbol || simulated === undefined) {
    return (
      <div
        className={`flex items-center justify-center px-6 text-center text-muted-foreground text-xs ${heightClass}`}
      >
        {t('option-chart-pick-contract')}
      </div>
    );
  }
  return (
    <OptionChartBody
      {...props}
      symbol={symbol}
      simulated={simulated}
      heightClass={heightClass}
    />
  );
}

function OptionChartBody({
  exchange,
  simulated,
  symbol,
  fallbackTick,
  heightClass,
  priceSelectOutside = false,
  className,
}: {
  exchange: ExchangeId;
  simulated: boolean;
  symbol: string;
  fallbackTick: number;
  heightClass: string;
  priceSelectOutside?: boolean;
  className?: string | undefined;
}) {
  const colors = useChartColors();
  const storedTf = useUiStore((s) => s.optionChartTimeframe);
  const setTf = useUiStore((s) => s.setOptionChartTimeframe);
  const want = useUiStore((s) => s.optionCandlePriceType);
  const setPriceType = useUiStore((s) => s.setOptionCandlePriceType);
  const priceType = effectiveOptionPriceType(exchange, want);
  /** What this exchange serves for this basis; the stored choice maps into it */
  const intervals = useMemo(
    () => optionChartIntervals(exchange, priceType),
    [exchange, priceType],
  );
  const tf = resolveOptionInterval(storedTf, intervals);
  const markable = supportsOptionCandlePriceType(exchange, 'mark');
  const [status, setStatus] = useState<OptionChartStatus>('loading');
  /**
   * Phones get a compact chart: the top bar holds only the interval buttons
   * and the chart type (Indicators / undo / redo / screenshot gone, the
   * indicator strip below replaces Indicators), and no drawing rail. With
   * the full bar the interval buttons overlapped "Indicators" at 375px
   */
  const narrow = useMediaQuery('(max-width: 767px)');
  const [ws, setWs] = useState<VelaWorkspace | null>(null);
  /** Bumped by "重试" (Retry): remounts the chart for a fresh full load */
  const [attempt, setAttempt] = useState(0);
  const instrument = useOptionInstrument(exchange, symbol);
  const tick = instrument.data?.tickSize ?? String(fallbackTick);

  /**
   * Price basis, in Vela's top bar before undo (same row as "Indicators");
   * with the interval buttons at the bar's front, the panel needs no toolbar
   * row of its own
   */
  const priceControl = markable ? (
    <CandlePriceSelect
      value={priceType}
      options={OPTION_PRICE_TYPES}
      onChange={(v) => {
        if (v === 'mark' || v === 'last') setPriceType(v);
      }}
      hint={t('option-chart-mark-price-tip')}
      className='px-2.5 py-1 text-xs [&_svg]:size-3.5'
    />
  ) : (
    <span className='text-[11px] text-faint'>
      {t('option-chart-last-only-exchange', {
        exchange: exchangeName(exchange),
      })}
    </span>
  );

  return (
    <div className={className}>
      <div className={`relative ${heightClass}`}>
        <Suspense fallback={null}>
          <OptionVelaChart
            key={attempt}
            exchange={exchange}
            simulated={simulated}
            priceType={priceType}
            symbol={symbol}
            tick={tick}
            timeframe={tf}
            intervals={intervals}
            colors={colors}
            onTimeframeChange={setTf}
            onStatus={setStatus}
            topbarEnd={
              priceSelectOutside && markable ? undefined : priceControl
            }
            onWorkspace={setWs}
            compactTopbar={narrow}
            // Pinned intervals + "更多" (all of them, pins editable) on
            // both layouts; desktop had four fixed buttons
            topbarStart={
              <OptionTimeframePicker
                value={tf}
                onChange={setTf}
                intervals={intervals}
              />
            }
          />
        </Suspense>
        {status !== 'ready' && (
          <div className='pointer-events-none absolute inset-0 flex items-center justify-center'>
            {status === 'loading' || status === 'empty' ? (
              <span className='px-6 text-center text-muted-foreground text-xs'>
                {status === 'loading'
                  ? t('option-chart-loading')
                  : priceType === 'last'
                    ? t('option-chart-no-trades')
                    : t('option-chart-no-candles')}
              </span>
            ) : (
              <LoadErrorLine
                className='pointer-events-auto text-xs'
                onRetry={() => setAttempt((n) => n + 1)}
              />
            )}
          </div>
        )}
      </div>
      {narrow && ws && (
        <Suspense fallback={null}>
          <OptionIndicatorBar ws={ws} />
        </Suspense>
      )}
    </div>
  );
}
