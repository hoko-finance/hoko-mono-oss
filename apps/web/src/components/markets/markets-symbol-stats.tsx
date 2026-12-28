import type { ExchangeId } from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { type ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '@/i18n';
import { marketsTicker } from '@/lib/markets/ticker';
import {
  type MarketStats,
  statsAt,
  statsOfTicker,
  useExtraVenueStats,
} from '@/lib/markets/venue-stats';
import { useWindowTicker } from '@/lib/markets/window-ticker';
import { useMarketsTitleQuote } from '@/lib/markets/window-title';
import { fmtCompactUsd, fmtPct } from '@/lib/perp-format';
import { fmtPrice } from '@/lib/price-format';
import {
  mountStatuslineStats,
  type StatuslineStats,
} from '@/lib/vela/statusline-stats';

type Tick = string | number | undefined;

/**
 * `BTCUSDT.P $82.9亿 +1.25% 持仓 $45亿`: 24h turnover, price change and open
 * interest; what isn't known is left out. Only the second amount is labelled:
 * a browser tab has room for a few words. With none of them known (a stock or
 * forex window, a venue that can't be reached) the price stands in
 */
export function titleQuote(
  ticker: string,
  stats: MarketStats | undefined,
  tick: Tick,
): string {
  const { last, turnover24h, changePct, openInterest } = stats ?? {};
  const figures = [
    turnover24h !== undefined && fmtCompactUsd(turnover24h),
    changePct !== undefined && fmtPct(changePct),
    openInterest !== undefined &&
      t('markets-title-open-interest', { v0: fmtCompactUsd(openInterest) }),
  ].filter(Boolean);
  if (figures.length === 0 && last !== undefined)
    figures.push(fmtPrice(last, tick));
  return [ticker, ...figures].join(' ');
}

/** The chart as this reads it (Vela's `ChartCell`) */
export interface StatsCell {
  chart: {
    on(event: 'bar', fn: (bar: { close: number }) => void): () => void;
    symbolFacts(): { mintick?: number | undefined } | null;
    replay: { state: { active: boolean } };
  };
}

/**
 * One 「行情」 window's contract at a glance: 24h turnover with the price
 * change after it, and open interest, under its status line (the price is
 * already in that line); for the active window the same figures in the page
 * title.
 *
 * Our own venues' come from their ticker. For the extra ones the price is
 * the chart's own latest candle, which moves with every trade while their
 * 24h figures are polled. A market-data window (stocks, forex…) has no 24h
 * figures — no line, and only its price in the title.
 */
export function MarketsSymbolStats({
  cell,
  venue,
  own,
  symbol,
  simulated,
  tick,
  active,
  settled,
}: {
  cell: StatsCell;
  /** Exchange or market-data class */
  venue: string;
  /** The venue when it is one we have tickers of */
  own: ExchangeId | undefined;
  symbol: string;
  simulated: boolean;
  tick: string | undefined;
  /** The window the title speaks of */
  active: boolean;
  /** Its candles are this contract's, not the one's before */
  settled: boolean;
}) {
  const ticker = useWindowTicker(own, simulated, symbol, active);
  const extra = useExtraVenueStats(
    own ? undefined : (venue as ExchangeId),
    symbol,
    active,
  );
  const close = useLatestClose(cell, !own && settled);
  const stats = own ? ticker && statsOfTicker(ticker) : statsAt(extra, close);
  const priceTick = tick ?? cell.chart.symbolFacts()?.mintick;

  useMarketsTitleQuote(
    active
      ? titleQuote(marketsTicker(venue, symbol), stats, priceTick)
      : undefined,
  );

  const row = useStatsRow(cell);
  // A stock window knows only its price, which the status line has
  const known =
    stats !== undefined &&
    (stats.changePct ?? stats.turnover24h ?? stats.openInterest) !== undefined;
  // After every render: the figures' width decides how many there is room for
  useLayoutEffect(() => {
    row?.setShown(known);
    row?.trim();
  });
  if (!row || !known) return null;
  return createPortal(<StatsItems stats={stats} />, row.el);
}

export function StatsItems({ stats }: { stats: MarketStats }) {
  const { changePct, turnover24h, openInterest } = stats;
  return (
    <>
      {turnover24h !== undefined || changePct !== undefined ? (
        <Item
          {...(turnover24h !== undefined
            ? { label: t('markets-search-turnover-24h') }
            : {})}
        >
          {turnover24h !== undefined ? fmtCompactUsd(turnover24h) : null}
          {changePct !== undefined ? (
            <span
              className={cn(
                turnover24h !== undefined && 'ml-1',
                changePct >= 0 ? 'text-up' : 'text-down',
              )}
            >
              {fmtPct(changePct)}
            </span>
          ) : null}
        </Item>
      ) : null}
      {openInterest !== undefined ? (
        <Item label={t('markets-stats-open-interest')}>
          {fmtCompactUsd(openInterest)}
        </Item>
      ) : null}
    </>
  );
}

function Item({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <span className='text-muted-foreground text-xs'>
      {label ? <span className='mr-1'>{label}</span> : null}
      <span className='font-medium text-foreground'>{children}</span>
    </span>
  );
}

function useStatsRow(cell: StatsCell): StatuslineStats | null {
  const [row, setRow] = useState<StatuslineStats | null>(null);
  useLayoutEffect(() => {
    const mounted = mountStatuslineStats(cell);
    setRow(mounted);
    return () => mounted?.dispose();
  }, [cell]);
  return row;
}

/** The newest candle's close. A replay's candles are the past: not taken */
function useLatestClose(cell: StatsCell, on: boolean): number | undefined {
  const [close, setClose] = useState<number>();
  useEffect(() => {
    setClose(undefined);
    if (!on) return;
    return cell.chart.on('bar', (bar) => {
      if (!cell.chart.replay.state.active) setClose(bar.close);
    });
  }, [cell, on]);
  return close;
}
