import type { ExchangeId, Ticker } from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { ChevronLeft, Star, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useCloseOnBack } from '@/hooks/use-close-on-back';
import { t } from '@/i18n';
import {
  enterLandscape,
  exitLandscape,
  fakeLandscape,
  isRealPhone,
  type LandscapeResult,
  shouldExitOnPortrait,
  shouldRevertOnFullscreenChange,
} from '@/lib/landscape';
import {
  fmtCompactSize,
  fmtCompactUsd,
  fmtPct,
  parsePerpSymbol,
} from '@/lib/perp-format';
import {
  PERIODS,
  type PeriodKey,
  periodChanges,
  usePerpDailyCandles,
} from '@/lib/perp-period-changes';
import { fmtPrice } from '@/lib/price-format';
import { usePerpWatchlist, useTogglePerpWatch } from '@/lib/user-preferences';
import { ModalSheet, ModalSheetHost } from './modal-sheet';
import { PerpChartPanel } from './perp-chart-panel';
import { PerpSymbolPicker } from './perp-symbol-picker';

/**
 * Small-screen perp chart page (#609): opened by the candle button on the
 * ticker bar, a full-page ModalSheet.
 *
 * Portrait: top bar (back / contract dropdown / watchlist) → basic info →
 * chart → period change → bottom "交易" (Trade).
 * Landscape (the expand button at the right end of the chart toolbar): one
 * compact row of contract and 24h stats + the full chart.
 *
 * **The chart must be the same React node in both layouts**: moving it
 * makes React unmount and rebuild, reloading the whole chart and losing
 * drawings and indicators. So the layout is written as fixed "slots", each
 * either rendered or null, with the chart slot always at the same index.
 * (This constraint dates from the TradingView iframe era and still holds
 * after switching to Vela: rebuild = refetch data, lose drawings.)
 *
 * The chart is always Vela (PerpChartPanel's `sheet` variant): no
 * TradingView even in the hosted edition — the desktop "基础图表 /
 * TradingView" (Basic chart / TradingView) switch stays, small screens
 * have only this one (user request on 2026-10-15, #949).
 */
export function PerpChartSheet({
  exchange,
  simulated,
  symbol,
  onSymbolChange,
  tick,
  ticker,
  turnover24h,
  onClose,
}: {
  exchange: ExchangeId | undefined;
  simulated: boolean | undefined;
  symbol: string;
  /**
   * Same selected contract as the page: switching here means closing back
   * to the order page shows this contract too
   */
  onSymbolChange: (symbol: string) => void;
  tick: string | undefined;
  ticker: Ticker | undefined;
  /**
   * Turnover already computed by the page ("given by Bitget, approximated as
   * volume × price for OKX"); not recomputed here
   */
  turnover24h: number;
  onClose: () => void;
}) {
  // The edge swipe / system back closes this page, not the perp route
  useCloseOnBack(onClose);
  const [landscape, setLandscape] = useState(false);
  /**
   * Portrait "taller chart" (2026-11-25, after TradingView mobile): toggled
   * from the chart's time axis corner; drops the stats block, the period
   * change row and the bottom "交易" (Trade) bar so the candles get their
   * height (2026-12-12: the Trade bar too). The top bar (back, contract,
   * star) stays — it's how you leave. Per visit, not persisted; landscape
   * ignores it (already full-screen)
   */
  const [tall, setTall] = useState(false);
  /**
   * The platform won't rotate the screen (iPhone): after switching to the
   * landscape layout, fake-rotate with CSS (#628)
   */
  const [manualRotate, setManualRotate] = useState(false);
  /**
   * enterLandscape in flight: a fullscreenchange during this period is us
   * exiting fullscreen, not a user gesture (#619)
   */
  const enteringRef = useRef(false);
  const portrait = usePortrait();
  const viewport = useViewportSize();
  /**
   * CSS fake rotation (#628): the platform won't rotate and the viewport is
   * still portrait. What rotates is the whole Sheet panel: width/height
   * swapped, rotated -90° around the top-left, then translated back into
   * the viewport; the content's "up" points to the physical left, so
   * turning the phone 90° clockwise (top to the right) faces it upright.
   * The chart's (Vela, same document) pointer coordinates are converted
   * back to the pre-rotation frame by lib/vela/rotated-frame.ts (without
   * conversion everything is misaligned, #949); back when TradingView was
   * in an iframe, the browser did the inverse mapping for it (device tests
   * in lib/landscape.ts). Radix overlays in the same document still don't
   * work, so the compact bar's contract dropdown becomes static text.
   * Safe areas rotate too: content right = physical top (notch / Dynamic
   * Island), content left = physical bottom (Home indicator).
   */
  const fake = fakeLandscape({
    landscape,
    result: manualRotate ? 'manual' : landscape ? 'locked' : undefined,
    portrait,
  });
  /**
   * In fake landscape, sheets opened from the chart (the ⊕ menu, the pick
   * confirm, price-tag menus) portal into the rotated panel so they turn
   * with it (see ModalSheetHost)
   */
  const [sheetHost, setSheetHost] = useState<HTMLDivElement | null>(null);

  /**
   * Once a real landscape viewport has been seen in landscape mode
   * (rotation lock off, phone physically turned), turning back to portrait
   * exits landscape (#633); otherwise as soon as `portrait` is true again
   * the fake rotation reapplies, and held upright it shows sideways. Reset
   * on entering landscape.
   */
  const sawRealLandscapeRef = useRef(false);
  useEffect(() => {
    if (!landscape) {
      sawRealLandscapeRef.current = false;
      return;
    }
    if (!portrait) {
      sawRealLandscapeRef.current = true;
      return;
    }
    if (
      shouldExitOnPortrait({
        landscape,
        portrait,
        sawRealLandscape: sawRealLandscapeRef.current,
      })
    ) {
      setLandscape(false);
      setManualRotate(false);
      void exitLandscape();
    }
  }, [landscape, portrait]);
  // When a system gesture exits fullscreen (Android back / pull-down), the
  // landscape layout exits too
  useEffect(() => {
    if (!landscape) return;
    const onChange = () => {
      if (
        shouldRevertOnFullscreenChange({
          fullscreenElement: document.fullscreenElement,
          manualRotate,
          entering: enteringRef.current,
        })
      ) {
        setLandscape(false);
      }
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, [landscape, manualRotate]);

  // If landscape is still locked when the page closes, release it too
  // (otherwise the order page is still sideways)
  useEffect(
    () => () => {
      void exitLandscape();
    },
    [],
  );

  /**
   * Enter landscape. Call enterLandscape **synchronously**: the fullscreen
   * request needs this click's user activation (see lib/landscape.ts);
   * state switches first so the layout changes immediately, and the
   * orientation-lock hint is added once its result returns.
   */
  const toggleLandscape = () => {
    if (landscape) {
      setLandscape(false);
      setManualRotate(false);
      void exitLandscape();
      return;
    }
    setLandscape(true);
    // Narrow desktop window: only switch layout, don't touch orientation
    if (!isRealPhone()) return;
    enteringRef.current = true;
    void enterLandscape()
      .then((r: LandscapeResult) => setManualRotate(r === 'manual'))
      .finally(() => {
        enteringRef.current = false;
      });
  };

  const last = Number(ticker?.last);
  const up = Number(ticker?.change24hPct ?? 0) >= 0;
  const { base, quote } = parsePerpSymbol(symbol);
  const priceText = Number.isFinite(last) ? fmtPrice(last, tick) : '—';

  // Always Vela (no TradingView even in the hosted edition): the desktop
  // "基础图表 / TradingView" switch is untouched; small screens have only
  // this one. Overlays (fills, entry / liquidation price, order lines) are
  // fetched by the chart panel itself
  const chart = (
    <PerpChartPanel
      exchange={exchange}
      simulated={simulated}
      symbol={symbol}
      base={base}
      tick={tick}
      expanded={landscape}
      onToggleExpanded={toggleLandscape}
      variant='sheet'
      rotated={fake}
      // Touch long-press → ⊕ → resting order (#1161): this sheet only opens
      // over the perp page, whose order panel (margin mode, leverage, size
      // unit via the quick-trade bridge) stays mounted underneath. Fake
      // landscape too: the pointer coordinates are converted by
      // rotated-frame.ts, and the menu / confirm sheets portal into this
      // rotated panel (ModalSheetHost)
      limitOrders
      tall={{ on: tall, onToggle: () => setTall((v) => !v) }}
    />
  );

  return (
    <ModalSheet
      bare
      onClose={onClose}
      // Left/right safe areas (#619): index.css puts inset-left/right on
      // body, but ModalSheet is a portaled fixed layer and doesn't get
      // body's padding; in physical landscape on iPhone, the contract
      // dropdown and the chart's price axis sit under the notch / Dynamic
      // Island. In portrait both values are 0, no side effect.
      // Sizes avoid viewport units (#635): in an iOS home-screen PWA `100svh`
      // is shorter than the real viewport, so a bottom-pinned panel leaves a
      // gap at the top and fake landscape shows the tab bar at the physical
      // bottom. Portrait just fills the outer layer (it's `fixed inset-0`,
      // i.e. the real viewport); fake landscape writes the JS-measured
      // innerWidth / innerHeight as inline styles
      // hoko-no-touch-select: no iOS long-press selection / Look Up menu on
      // the price header and change row around the chart (#2099, index.css)
      className={cn(
        'hoko-no-touch-select max-h-none rounded-none border-0 md:max-h-none md:rounded-none',
        fake
          ? 'fixed top-0 left-0 origin-top-left pr-[env(safe-area-inset-top,0px)] pl-[env(safe-area-inset-bottom,0px)] [transform:rotate(-90deg)_translateX(-100%)]'
          : 'absolute inset-0 h-auto w-auto pr-[env(safe-area-inset-right,0px)] pl-[env(safe-area-inset-left,0px)]',
      )}
      style={fake ? { width: viewport.h, height: viewport.w } : undefined}
    >
      {/* Slot 0: portrait top bar */}
      {landscape ? null : (
        <div className='flex shrink-0 items-center gap-1 px-2 pt-[max(0.5rem,env(safe-area-inset-top))] pb-1'>
          <button
            type='button'
            onClick={onClose}
            aria-label={t('perp-back')}
            className='tap-area p-1.5 text-foreground'
          >
            <ChevronLeft size={20} />
          </button>
          <PerpSymbolPicker
            exchange={exchange}
            simulated={simulated}
            symbol={symbol}
            onSelect={onSymbolChange}
          />
          <WatchStar symbol={symbol} className='ml-auto' />
        </div>
      )}

      {/* Slot 1: portrait basic info / landscape compact bar */}
      {landscape ? (
        <div
          className={cn(
            'flex shrink-0 items-center gap-4 overflow-x-auto px-3 pb-1 text-[11px]',
            // In fake rotation content top = physical left, no notch; only
            // real landscape has a top safe area
            fake ? 'pt-1' : 'pt-[max(0.25rem,env(safe-area-inset-top))]',
          )}
        >
          {fake ? (
            // The dropdown is a Radix Popover portaled to body, positioned
            // against the unrotated viewport; in fake rotation it'd appear in
            // portrait orientation next to the sideways trigger. To switch
            // contracts, exit landscape first
            <span className='shrink-0 font-semibold text-foreground text-sm'>
              {t('perp-v0-perp', { v0: `${base}${quote}` })}
            </span>
          ) : (
            <PerpSymbolPicker
              exchange={exchange}
              simulated={simulated}
              symbol={symbol}
              onSelect={onSymbolChange}
            />
          )}
          <span className='flex shrink-0 flex-col leading-tight'>
            <span
              className={cn(
                'font-mono font-semibold text-base',
                up ? 'text-up' : 'text-down',
              )}
            >
              {priceText}
            </span>
            <span className={cn('font-mono', up ? 'text-up' : 'text-down')}>
              {fmtPct(ticker?.change24hPct)}
            </span>
          </span>
          <LandscapeStat
            label={t('perp-24h-high')}
            value={ticker?.high24h ? fmtPrice(ticker.high24h, tick) : '—'}
          />
          <LandscapeStat
            label={t('perp-24h-low')}
            value={ticker?.low24h ? fmtPrice(ticker.low24h, tick) : '—'}
          />
          <LandscapeStat
            label={t('perp-24h-volume-v0', { v0: base })}
            value={fmtCompactSize(ticker?.volume24h)}
          />
          <LandscapeStat
            label={t('perp-24h-turnover-v0', { v0: quote })}
            value={fmtCompactUsd(turnover24h, { symbol: false })}
          />
          <button
            type='button'
            onClick={toggleLandscape}
            aria-label={t('perp-exit-landscape')}
            className='tap-area ml-auto shrink-0 p-1.5 text-muted-foreground hover:text-foreground'
          >
            <X size={18} />
          </button>
        </div>
      ) : tall ? null : (
        <div className='flex shrink-0 items-start justify-between gap-3 px-4 pt-1 pb-3'>
          <div className='min-w-0'>
            <div className='text-[11px] text-muted-foreground'>
              {t('perp-last-price')}
            </div>
            <div
              className={cn(
                'font-mono font-semibold text-[28px] leading-tight',
                up ? 'text-up' : 'text-down',
              )}
            >
              {priceText}
            </div>
            <div className='mt-0.5 flex items-baseline gap-1.5 font-mono text-xs'>
              <span className='text-foreground'>
                {Number.isFinite(last) ? `$${fmtPrice(last, tick)}` : '—'}
              </span>
              <span className={up ? 'text-up' : 'text-down'}>
                {fmtPct(ticker?.change24hPct)}
              </span>
            </div>
            <div className='mt-0.5 text-[11px] text-muted-foreground'>
              {t('order-mark-price')}{' '}
              <span className='font-mono text-foreground'>
                {ticker?.markPrice ? fmtPrice(ticker.markPrice, tick) : '—'}
              </span>
            </div>
          </div>
          <dl className='grid shrink-0 grid-cols-[auto_auto] gap-x-3 gap-y-1 text-[11px]'>
            <InfoRow
              label={t('perp-24h-high')}
              value={ticker?.high24h ? fmtPrice(ticker.high24h, tick) : '—'}
            />
            <InfoRow
              label={t('perp-24h-low')}
              value={ticker?.low24h ? fmtPrice(ticker.low24h, tick) : '—'}
            />
            <InfoRow
              label={t('perp-24h-volume-v0', { v0: base })}
              value={fmtCompactSize(ticker?.volume24h)}
            />
            <InfoRow
              label={t('perp-24h-turnover-v0', { v0: quote })}
              value={fmtCompactUsd(turnover24h, { symbol: false })}
            />
          </dl>
        </div>
      )}

      {/* Slot 2: chart (at this index in both layouts, so it's never
          rebuilt) */}
      <div
        className={cn(
          'relative flex min-h-0 flex-1 flex-col border-border border-t',
          // Tall portrait has no Trade bar below to take the bottom safe
          // area: without this the time axis, and the collapse toggle in its
          // corner, sit under the iPhone Home indicator
          tall && !landscape && 'pb-[env(safe-area-inset-bottom,0px)]',
        )}
      >
        <ModalSheetHost.Provider value={fake ? sheetHost : null}>
          {chart}
        </ModalSheetHost.Provider>
      </div>

      {/* Slot 3: period change */}
      {landscape || tall ? null : (
        <PeriodRow
          exchange={exchange}
          simulated={simulated}
          symbol={symbol}
          last={last}
        />
      )}

      {/* Slot 4: fixed bottom "交易" (Trade); hidden in tall portrait */}
      {landscape || tall ? null : (
        // Bottom padding: the iPhone safe area is 34pt and the Home indicator
        // itself only takes the bottom ~13pt; pressing the button 12px into
        // the safe area still doesn't touch it (like system Apps' bottom
        // buttons); devices without a safe area keep at least 0.5rem
        <div className='shrink-0 border-input border-t px-4 pt-2 pb-[max(0.5rem,calc(env(safe-area-inset-bottom)-0.75rem))]'>
          <button
            type='button'
            onClick={onClose}
            className='h-11 w-full rounded-full bg-primary font-semibold text-primary-foreground text-sm hover:brightness-108'
          >
            {t('exchange-trade')}
          </button>
        </div>
      )}

      {/* Slot 5: where the chart's sheets portal in fake landscape */}
      <div ref={setSheetHost} className='contents' />
    </ModalSheet>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className='text-muted-foreground'>{label}</dt>
      <dd className='text-right font-mono text-foreground'>{value}</dd>
    </>
  );
}

function LandscapeStat({ label, value }: { label: string; value: string }) {
  return (
    <span className='flex shrink-0 flex-col leading-tight'>
      <span className='text-muted-foreground'>{label}</span>
      <span className='font-mono text-foreground'>{value}</span>
    </span>
  );
}

const PERIOD_LABELS: Record<PeriodKey, () => string> = {
  today: () => t('perp-today'),
  '7d': () => '7D',
  '30d': () => '30D',
  '90d': () => '90D',
  '180d': () => '180D',
};

function PeriodRow({
  exchange,
  simulated,
  symbol,
  last,
}: {
  exchange: ExchangeId | undefined;
  simulated: boolean | undefined;
  symbol: string;
  last: number;
}) {
  const dailyQ = usePerpDailyCandles(exchange, simulated, symbol);
  const changes = dailyQ.data ? periodChanges(dailyQ.data, last) : undefined;
  return (
    <div className='grid shrink-0 grid-cols-5 border-border border-t px-2 py-2.5 text-center'>
      {PERIODS.map((p) => {
        const v = changes?.[p.key];
        return (
          <div key={p.key} className='flex flex-col gap-0.5'>
            <span className='text-[11px] text-muted-foreground'>
              {PERIOD_LABELS[p.key]()}
            </span>
            <span
              className={cn(
                'font-mono text-xs',
                v === undefined
                  ? 'text-muted-foreground'
                  : v >= 0
                    ? 'text-up'
                    : 'text-down',
              )}
            >
              {v === undefined ? '—' : fmtPct(v * 100)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function WatchStar({
  symbol,
  className,
}: {
  symbol: string;
  className?: string;
}) {
  const watchlistQ = usePerpWatchlist();
  const toggle = useTogglePerpWatch();
  const starred = (watchlistQ.data?.symbols ?? []).includes(symbol);
  return (
    <button
      type='button'
      aria-pressed={starred}
      aria-label={
        starred ? t('perp-remove-from-watchlist') : t('perp-add-watchlist')
      }
      onClick={() => toggle.mutate({ symbol, starred: !starred })}
      className={cn(
        'tap-area p-1.5',
        starred ? 'text-warning' : 'text-muted-foreground',
        className,
      )}
    >
      <Star size={20} className={starred ? 'fill-current' : undefined} />
    </button>
  );
}

/**
 * Whether the device is upright right now (decides whether to show the
 * "turn your phone sideways" hint)
 */
/**
 * Real viewport size in pixels (#635). The fake-landscape panel's width and
 * height use it rather than `100svh / 100svw`: in an iOS home-screen PWA,
 * svh is shorter than the real viewport. `visualViewport` takes precedence
 * (more accurate with the keyboard / zoom); updated on resize and
 * orientationchange.
 */
function readViewportSize(): { w: number; h: number } {
  const vv = typeof visualViewport === 'undefined' ? null : visualViewport;
  return {
    w: Math.round(vv?.width ?? window.innerWidth),
    h: Math.round(vv?.height ?? window.innerHeight),
  };
}

function useViewportSize(): { w: number; h: number } {
  const [size, setSize] = useState(readViewportSize);
  useEffect(() => {
    const on = () => setSize(readViewportSize());
    window.addEventListener('resize', on);
    window.addEventListener('orientationchange', on);
    visualViewport?.addEventListener('resize', on);
    return () => {
      window.removeEventListener('resize', on);
      window.removeEventListener('orientationchange', on);
      visualViewport?.removeEventListener('resize', on);
    };
  }, []);
  return size;
}

function usePortrait(): boolean {
  const q = '(orientation: portrait)';
  const [portrait, setPortrait] = useState(
    () => typeof matchMedia === 'function' && matchMedia(q).matches,
  );
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setPortrait(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return portrait;
}
