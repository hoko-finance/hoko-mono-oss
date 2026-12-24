import { cn, Popover, PopoverContent, PopoverTrigger } from '@hoko/ui';
import { useEffect, useState } from 'react';
import { InfoTip } from '@/components/stat-row';
import { StatusBarBrand } from '@/components/status-bar-brand';
import { StatusBarClock } from '@/components/status-bar-clock';
import { StatusBarLinks } from '@/components/status-bar-links';
import { StatusBarMonitor } from '@/components/status-bar-monitor';
import { StatusBarVersion } from '@/components/status-bar-version';
import { StatusBarWatchlist } from '@/components/status-bar-watchlist';
import { marketWs } from '@/hooks/use-market-ws';
import { t } from '@/i18n';
import { exchangeName } from '@/lib/exchanges';
import {
  type ConnectionTone,
  fmtElapsed,
  groupFeeds,
  lastPushText,
  marketConnectionView,
  overCapText,
  STALE_AFTER_MS,
} from '@/lib/market-connection';
import { BRAND } from '@/lib/product-brand';
import { useMarketStore } from '@/stores/market';

/**
 * Desktop bottom status bar (#1852, epic #1858): answers "can I trust what
 * I'm looking at right now". Desktop only (`md:flex`) — small screens have
 * the bottom tab bar on that edge. Height is `--statusbar-h` (index.css),
 * which full-height layouts subtract; it stays visible when the top bar
 * auto-hides or the chart is expanded.
 *
 * Three slots so later issues drop in without re-laying the bar out:
 * left = product mark (#2351) and health of the data on screen, middle =
 * watchlist strip (#1855), right = platform monitor status (#1856),
 * version + clock (#1853) and the small links (#1857).
 */
export function StatusBar() {
  return (
    <footer
      data-app-statusbar=''
      // Tailwind 4's preflight leaves buttons on the default arrow cursor;
      // everything clickable down here (feed status, update, links menu,
      // watchlist chips, "+N") should read as clickable. Links already get
      // a pointer from their href. Hint triggers (monitor, version, clock)
      // keep their cursor-help: they only explain, a click does nothing
      className='fixed inset-x-0 bottom-0 z-30 hidden h-(--statusbar-h) border-border border-t bg-background pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-[11px] text-muted-foreground md:block [&_button:not(:disabled):not(.cursor-help)]:cursor-pointer'
    >
      {/* Same column as the top bar (App.tsx header: mx-auto max-w-360
          px-6 on desktop): the background and border run edge to edge, the
          content lines up with the nav above it — also when the perps page
          widens past 1440 for an expanded split chart, which the top bar
          doesn't follow either */}
      <div className='mx-auto flex h-full max-w-360 items-center gap-3 px-6'>
        <div className='flex shrink-0 items-center gap-1'>
          {/* Which product this is (#2351): before the feed status, so the
              mode reads first, then whether its data can be trusted */}
          <StatusBarBrand />
          <MarketFeedStatus />
          <PaperModeTag />
        </div>
        {/* Middle: watchlist strip (#1855); flex-1 + min-w-0 so it can shrink */}
        <div className='flex h-full min-w-0 flex-1 items-center'>
          <StatusBarWatchlist />
        </div>
        {/* Right: platform monitor (#1856), version + clock (#1853), small
            links (#1857) */}
        <div className='flex shrink-0 items-center gap-1'>
          <StatusBarMonitor />
          <StatusBarVersion />
          <StatusBarClock />
          <StatusBarLinks />
        </div>
      </div>
    </footer>
  );
}

/**
 * 「（paper模式）」 right after the connection status, always there on the
 * paper host: since 2026-12-08 its short name is "Hoko Terminal" like live,
 * so this line is what says, at a glance on every page, that nothing here is
 * a real order. Plain text, not part of the status button (its popover is
 * about the feed). Follows the trading mode, not the host (#2351):
 * `BRAND.paper` is `IS_PAPER_MODE` since #2347, so a live-host page switched
 * to paper shows it and switching back drops it. `paper` is a prop only so
 * tests can render both modes
 */
export function PaperModeTag({ paper = BRAND.paper }: { paper?: boolean }) {
  if (!paper) return null;
  return (
    <span className='whitespace-nowrap text-muted-foreground'>
      {t('paper-statusbar-mode')}
    </span>
  );
}

const DOT: Record<ConnectionTone, string> = {
  up: 'bg-success',
  warning: 'bg-warning',
  down: 'bg-destructive',
};

const TEXT: Record<ConnectionTone, string> = {
  up: 'text-muted-foreground',
  warning: 'text-warning',
  down: 'text-destructive',
};

/**
 * The bar's own 1s clock. Everything time-based (outage length, last push
 * age, channel list) is read from the store with getState() on this tick
 * rather than subscribed: lastPushAt changes on every 200ms flush, and a
 * subscription would re-render the bar at that rate for a number shown in
 * whole seconds. Not paused while hidden: nobody sees it then, and the
 * first frame back is already correct.
 */
function useNowTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function MarketFeedStatus() {
  // Subscribed so a status change shows at once, not up to a second later
  const status = useMarketStore((s) => s.wsStatus);
  const quota = useMarketStore((s) => s.wsQuota);
  const now = useNowTick();
  const { wsDownSince, wsConnectedAt, lastPushAt, channelAt } =
    useMarketStore.getState();
  const channels = marketWs.marketChannels();
  const view = marketConnectionView({
    status,
    downSince: wsDownSince,
    connectedAt: wsConnectedAt,
    lastPushAt,
    subscribed: channels.length,
    quota,
    now,
  });
  const feeds = groupFeeds(channels, channelAt);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label={`${t('shell-feed-market-data')}: ${view.label}${view.detail ? ` · ${view.detail}` : ''}`}
          className='flex h-5 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-accent hover:text-foreground'
        >
          <span
            className={cn('size-1.5 shrink-0 rounded-full', DOT[view.tone])}
          />
          <span className={cn('whitespace-nowrap', TEXT[view.tone])}>
            {view.label}
          </span>
          {view.detail && (
            <span className='whitespace-nowrap text-muted-foreground'>
              · {view.detail}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side='top'
        align='start'
        collisionPadding={12}
        className='w-72 p-3 text-xs'
      >
        {/* The polling fallback note sits behind an ⓘ on the title rather
            than as a footer line: it explains the panel as a whole and is
            read once, while the rows below are what's checked every time */}
        <div className='mb-2 flex items-center gap-1 font-medium'>
          {t('shell-feed-market-data')}
          <InfoTip
            adjacent
            text={
              <span className='block max-w-60'>
                {t('shell-feed-fallback-polling-hint')}
              </span>
            }
          />
        </div>
        {/* One row, not one per exchange: there is a single push connection
            (api /api/ws) and every exchange's channels ride on it */}
        <div className='flex items-start gap-2'>
          <span className='text-muted-foreground'>
            {t('shell-feed-connection')}
          </span>
          <span className='ml-auto flex flex-col items-end gap-0.5'>
            <span className='flex items-center gap-1.5'>
              <span className={cn('size-1.5 rounded-full', DOT[view.tone])} />
              <span className={TEXT[view.tone]}>{view.label}</span>
            </span>
            <span className='text-muted-foreground'>
              {lastPushText(lastPushAt, now)}
            </span>
          </span>
        </div>
        {quota?.full ? (
          <p className='mt-2 text-warning'>{overCapText(quota)}</p>
        ) : quota ? (
          <div className='mt-1.5 flex items-center gap-1'>
            <span className='text-muted-foreground'>
              {t('shell-feed-windows')}
            </span>
            <InfoTip
              adjacent
              text={
                <span className='block max-w-60'>
                  {t('shell-feed-windows-hint')}
                </span>
              }
            />
            <span
              className={cn(
                'ml-auto font-mono',
                quota.count >= quota.max && 'text-warning',
              )}
            >
              {quota.count} / {quota.max}
            </span>
          </div>
        ) : null}
        <div className='mt-2.5 border-border border-t pt-2.5'>
          <div className='mb-1.5 text-muted-foreground'>
            {t('shell-feed-page-feeds')}
          </div>
          {feeds.length === 0 ? (
            <div className='text-faint'>
              {t('shell-feed-page-has-no-live-feeds')}
            </div>
          ) : (
            <div className='flex flex-col gap-1'>
              {feeds.map((f) => (
                <div
                  key={`${f.exchange}:${f.env}`}
                  className='flex items-center gap-2'
                >
                  <span className='font-medium'>
                    {exchangeName(f.exchange)}
                  </span>
                  {f.env === 'demo' && (
                    <span className='text-warning'>{t('shell-demo')}</span>
                  )}
                  <span
                    className={cn(
                      'ml-auto whitespace-nowrap font-mono',
                      f.lastAt === undefined || now - f.lastAt > STALE_AFTER_MS
                        ? 'text-warning'
                        : 'text-muted-foreground',
                    )}
                  >
                    {f.lastAt === undefined
                      ? t('shell-feed-no-updates-yet')
                      : t('shell-feed-ago', {
                          dur: fmtElapsed(now - f.lastAt),
                        })}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
