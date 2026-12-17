import { displaySymbol } from '@hoko/schemas';
import {
  buttonVariants,
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ToggleGroup,
  ToggleGroupItem,
} from '@hoko/ui';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  Crosshair,
  LineChart,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExchangeConnectionAlert } from '@/components/exchange-connection-alert';
import { breadcrumbState } from '@/components/page-breadcrumb';
import { HOST, type HostSurface } from '@/host-edition';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  useActivityOpenOrders,
  useActivityTriggerOrders,
} from '@/lib/activity';
import {
  hasStopLoss,
  mostAtRisk,
  stopLossCoverage,
  summaryKeyOf,
} from '@/lib/dashboard-risk';
import {
  EQUITY_ERROR_LABEL,
  useAccountLimits,
  usePortfolio,
  usePositions,
} from '@/lib/exchange-accounts';
import { bindEntryLabel, EXCHANGES as EXCHANGE_META } from '@/lib/exchanges';
import {
  LoadErrorLine,
  PageLoadAlert,
  useReportLoadError,
} from '@/lib/load-errors';
import { useOpportunities, useTickers } from '@/lib/markets';
import { useOnboardingTasks } from '@/lib/onboarding';
import {
  fmtMarkPx,
  fmtPx,
  fmtSignedPnl,
  parseOptionSymbol,
} from '@/lib/option-format';
import { pnlRatio } from '@/lib/perp-format';
import { usePerpExchangeChoice } from '@/lib/perp-orders';
import { positionRowKey } from '@/lib/position-row-key';
import { excludedNote, usePositionsSummary } from '@/lib/positions';
import { usePriceAlertsStore } from '@/lib/price-alerts/store';
import { fmtPrice } from '@/lib/price-format';
import { todayPnlDisplay } from '@/lib/today-pnl';
import { useGoToTradePage } from '@/lib/trade-page-carry';
import { truncFixed, truncTo } from '@/lib/truncate';
import type { NoviceCarryState } from '@/pages/options-novice';
import type { PerpCarryState } from '@/pages/perps';

/**
 * Dashboard: account overview with risk figures, current positions, orders &
 * alerts, bound exchanges, markets and trade ideas. The no-API-bound empty
 * state is handled uniformly by the routing layer's RequireBinding.
 *
 * Layout (2026-12 rework, probe-checked at 375 / 768 / 834 / 1024 / 1194 /
 * 1280 / 1440 / 1920). The old desktop grid was three columns
 * `340px | 1fr | 340px` from 768 up: the two fixed columns plus gaps and
 * padding took 760px, and the middle `1fr` (min-content by default) was held
 * open by the positions table's unwrapped mono numbers, so iPads scrolled
 * sideways (≈ 409px too wide at 768). Now:
 * - one column below 1024 (two cards side by side from 768), a main column +
 *   300px side column from 1024 (340px from 1280);
 * - every track is `minmax(0, …)` and every card `min-w-0`, so content can't
 *   push the page wider than the viewport;
 * - cards lay themselves out by **their own width** (container queries,
 *   `@container`), not the viewport's: the same card sits in one column on a
 *   phone and in the main column on a desktop.
 * The hero, positions, markets and ideas are the same on phones as on
 * desktops; there are no separate mobile renderings any more.
 */

const EXCHANGE_NAMES: Record<string, string> = Object.fromEntries(
  EXCHANGE_META.map((e) => [e.id, e.name]),
);

/** USD amount display; undefined (that account's fetch failed) → "—" */
function fmtUsd(v: string | undefined, fractionDigits = 2): string {
  if (v === undefined) return '—';
  return `$${truncTo(Number(v), fractionDigits).toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}`;
}

type PortfolioData = ReturnType<typeof usePortfolio>['data'];

/**
 * Display basis for total assets: totalUsd sums only the accounts fetched
 * successfully, so when all accounts fail it's "0.00" — that's "summing zero
 * accounts", not "you only have $0", and must be shown as "—"; on partial
 * failure the total is shown as usual, with an ⓘ to the right of the amount
 * noting the basis is incomplete.
 */
function equityView(data: PortfolioData) {
  const accounts = data?.accounts ?? [];
  const missingCount = accounts.filter((a) => a.equityUsd === undefined).length;
  return {
    missingCount,
    allMissing: accounts.length > 0 && missingCount === accounts.length,
    // Accounts whose fetch failed still count as "bound": the binding still
    // exists, it just can't be reached right now, which shouldn't revert the
    // entry copy to "bind a new one"
    boundExchanges: accounts.map((a) => a.exchange),
  };
}

/**
 * Market overview: BTC/ETH spot + QQQ / XAU perps (Nasdaq-100 ETF and gold
 * contracts; on OKX they're QQQ-USDT-SWAP and XAU-USDT-SWAP), each cell on
 * the same "price + 24h change" basis.
 * A wrapping grid (2 per row, 4 once the card is wide enough) rather than the
 * old 3-per-screen carousel: paging a carousel by swipe is awkward on touch
 * screens, and the grid lets the phone layout show markets too.
 *
 * Card names aren't separate literals; they always come from the symbol via
 * displaySymbol (BTCUSDT / QQQUSDT), the same basis as the perps page; spot
 * vs perp is distinguished by the tag — don't stuff `-PERP` back into the
 * name.
 */
const MARKETS = [
  { symbol: 'BTC-USDT' },
  { symbol: 'ETH-USDT' },
  { symbol: 'QQQ-USDT-PERP', tag: t('order-perp') },
  { symbol: 'XAU-USDT-PERP', tag: t('order-perp') },
] as const;

const MARKET_SYMBOLS = MARKETS.map((m) => m.symbol);

// Trading entries (the row of buttons in the account overview).
// The two option entries pass the direction via route state, so the novice
// page opens directly on the matching call/put. A function of the host so a
// test can check both (#1926); the page evaluates it once
export function dashboardEntries(host: HostSurface = HOST) {
  return [
    {
      label: t('misc-options-buy-call'),
      to: '/options',
      state: { direction: 'call' } satisfies NoviceCarryState,
      cls: 'bg-up-muted text-up hover:bg-up-muted',
      icon: <ArrowUpRight size={15} />,
    },
    {
      label: t('misc-options-buy-put'),
      to: '/options',
      state: { direction: 'put' } satisfies NoviceCarryState,
      cls: 'bg-down-muted text-down hover:bg-down-muted',
      icon: <ArrowDownRight size={15} />,
    },
    {
      label: t('misc-perps-long-short'),
      to: '/perps',
      cls: '',
      icon: <LineChart size={15} />,
    },
    // The copy trading entry used to sit here permanently disabled ("Coming
    // soon"): it carried no information and took a slot in the row, the same
    // reason the top traders card is hidden. It comes back with the copy
    // trading module. Entries whose page this host redirects away are still
    // filtered, so a future entry follows the host rule automatically
  ].filter((e) => !host.hiddenPaths.has(e.to));
}

const ENTRIES = dashboardEntries();

/**
 * The "some accounts aren't in the total" notice: an ⓘ to the right of the
 * amount that expands on click.
 *
 * Why not a full-width warning: such a banner can only say "some account
 * failed", not which one or what's wrong, so users would still have to look
 * further down; and the errors that actually need action (IP not
 * whitelisted / key invalid / not supported yet) are already covered, with
 * remedies, in the persistent notice bar at the top of the dashboard. The
 * card's only remaining job is the single line "the total's basis is
 * incomplete", for which an ⓘ suffices — the per-exchange reasons land on
 * the matching rows of the exchange accounts card.
 *
 * Popover rather than Tooltip: touch screens have no hover.
 */
function ExcludedFromTotalHint({ missingCount }: { missingCount: number }) {
  return (
    <Popover>
      <PopoverTrigger
        type='button'
        aria-label={t('misc-accounts-excluded-from-total')}
        className='shrink-0 text-warning transition-colors hover:text-foreground'
      >
        <CircleAlert size={15} />
      </PopoverTrigger>
      <PopoverContent
        align='start'
        collisionPadding={12}
        className='w-auto max-w-64 p-2.5 text-[12px] text-warning'
      >
        {tNodes('misc-missingcount-account-failed-connect-excluded-from', {
          missingCount,
        })}
      </PopoverContent>
    </Popover>
  );
}

/**
 * The today's PnL line under total assets (#230). The same number and the
 * same wording as the assets page's "今日盈亏" (Today's PnL) card
 * (lib/today-pnl.ts), condensed to one line on the dashboard: number +
 * subtitle, with exclusion details written in place in the warning color.
 * With no number (no day-boundary snapshot yet today, no live account) the
 * whole line is omitted — a `—` plus an explanation on the dashboard is
 * noisier than showing nothing, and those cases are fully explained on the
 * assets page's card.
 */
function TodayPnlLine({ data }: { data: PortfolioData }) {
  const d = todayPnlDisplay(data?.todayPnl);
  if (d.pnlUsd === undefined) return null;
  const n = Number(d.pnlUsd);
  return (
    <div className='mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]'>
      <span className='text-muted-foreground'>{t('positions-todays-pnl')}</span>
      <span
        className={`font-mono font-semibold ${n >= 0 ? 'text-up' : 'text-down'}`}
      >
        {fmtSignedUsd(d.pnlUsd)}
      </span>
      {d.note && <span className='text-[11px] text-faint'>{d.note}</span>}
      {d.tip && <span className='text-[11px] text-warning'>{d.tip}</span>}
    </div>
  );
}

/** Shell shared by the cards: a heading row and the body */
function Card({
  title,
  action,
  className,
  children,
}: {
  title?: ReactNode;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={cn(
        'min-w-0 rounded-lg border border-input bg-card p-4 md:p-4.5',
        className,
      )}
    >
      {(title || action) && (
        <div className='mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2'>
          <h2 className='min-w-0 truncate font-semibold text-[14px] md:text-[15px]'>
            {title}
          </h2>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

// ---- Account overview: total equity + risk figures + trading entries ----

/**
 * Total equity (GET /exchange-accounts/portfolio): the left part of the
 * account overview. The per-exchange rows moved to their own card
 * (AccountsCard) so this part stays short on every width.
 */
function EquityBlock() {
  const { data, isPending, isError, refetch } = usePortfolio();
  const { missingCount, allMissing } = equityView(data);
  useReportLoadError('dash-equity', t('misc-total-equity'), {
    isError,
    refetch,
  });
  return (
    <div className='flex min-w-0 flex-col justify-center'>
      <div className='text-[12px] text-muted-foreground'>
        {t('misc-total-equity')}
      </div>
      <div className='mt-1 flex items-center gap-2'>
        <span
          className={`font-mono font-semibold text-[28px] leading-tight md:text-[30px] ${isPending ? 'animate-pulse text-faint' : ''}`}
        >
          {isPending
            ? '$--'
            : isError || allMissing
              ? '—'
              : fmtUsd(data.totalUsd)}
        </span>
        {!isError && !allMissing && missingCount > 0 && (
          <ExcludedFromTotalHint missingCount={missingCount} />
        )}
      </div>
      {!isError && <TodayPnlLine data={data} />}
      {isError ? (
        <LoadErrorLine
          className='mt-1.5 text-[12px]'
          label={t('misc-total-equity-unavailable-right-now')}
          onRetry={() => void refetch()}
        />
      ) : allMissing ? (
        /* Accounts exist, equity just wasn't fetched this round: not a load
           failure, not included in the top summary */
        <div className='mt-1.5 text-[12px] text-warning'>
          {t('misc-account-balances-not-available-yet')}{' '}
          <button
            type='button'
            onClick={() => refetch()}
            className='font-semibold underline underline-offset-2'
          >
            {t('shell-retry')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Kpi({
  label,
  value,
  sub,
  tone,
  icon,
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: 'up' | 'down';
  icon?: ReactNode;
}) {
  return (
    <div className='min-w-0 rounded-md bg-background/60 px-3 py-2.5'>
      <div className='flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground'>
        {icon}
        <span className='truncate'>{label}</span>
      </div>
      <div
        className={cn(
          'mt-0.5 truncate font-mono font-semibold text-[15px]',
          tone === 'up' && 'text-up',
          tone === 'down' && 'text-down',
        )}
      >
        {value}
      </div>
      {sub && (
        <div className='truncate text-[11px] text-faint' title={sub}>
          {sub}
        </div>
      )}
    </div>
  );
}

function signTone(v: string | undefined): 'up' | 'down' | undefined {
  if (v === undefined) return undefined;
  return Number(v) >= 0 ? 'up' : 'down';
}

/**
 * The four figures next to total equity.
 *
 * Unrealized PnL, stop-loss coverage and the nearest liquidation come from
 * `/positions/summary` — the assets page's source, with server-computed risk
 * (`lib/dashboard-risk.ts` says why nothing is recomputed). The position
 * count comes from the same list the positions card shows, so the two can't
 * disagree on one screen.
 */
function RiskKpis({ positions }: { positions: PositionsState }) {
  const summary = usePositionsSummary();
  const rows = summary.data?.positions ?? [];
  const known = summary.data !== undefined;
  const totals = summary.data?.totals;
  const coverage = stopLossCoverage(rows);
  const risky = mostAtRisk(rows);
  const listed = positions.isPending || positions.isError;
  const perps = positions.rows.filter((r) => r.marketType === 'perp').length;
  const options = positions.rows.filter(
    (r) => r.marketType === 'option',
  ).length;

  const slSub = !known
    ? undefined
    : coverage.missing[0]
      ? displaySymbol(coverage.missing[0].position.ref.symbol, {
          keepPerp: true,
        })
      : coverage.unknown > 0
        ? t('misc-v0-not-read', { v0: coverage.unknown })
        : coverage.perps > 0
          ? t('misc-every-perp-has-stop-loss')
          : t('misc-no-perp-positions');
  const liqPct = risky?.risk.liquidationDistancePct;

  return (
    <div className='grid min-w-0 flex-1 @xl:grid-cols-4 grid-cols-2 gap-2'>
      <Kpi
        label={t('positions-unrealized-pnl')}
        value={
          totals?.unrealizedPnlUsd === undefined
            ? '—'
            : fmtSignedUsd(totals.unrealizedPnlUsd)
        }
        tone={signTone(totals?.unrealizedPnlUsd)}
        // Live only; the coin-margined / demo exclusions are stated, same
        // as the assets page card (`excludedNote`)
        sub={excludedNote(totals)}
      />
      <Kpi
        label={t('positions-positions')}
        value={listed ? '—' : String(positions.rows.length)}
        sub={
          listed || HOST.perpsOnly
            ? undefined
            : t('misc-perps-v0-options-v1', { v0: perps, v1: options })
        }
      />
      <Kpi
        label={t('misc-without-stop-loss')}
        // Unknown rows are never counted as missing (three states, see
        // hasStopLoss); "0" only once every perp was read
        value={
          !known
            ? '—'
            : coverage.missing.length === 0 && coverage.unknown > 0
              ? '—'
              : String(coverage.missing.length)
        }
        sub={slSub}
        tone={coverage.missing.length > 0 ? 'down' : undefined}
        icon={
          <ShieldAlert
            size={11}
            className={coverage.missing.length > 0 ? 'text-down' : ''}
          />
        }
      />
      <Kpi
        label={t('misc-nearest-liquidation')}
        value={liqPct === undefined ? '—' : `${truncFixed(liqPct, 1)}%`}
        sub={
          risky
            ? displaySymbol(risky.position.ref.symbol, { keepPerp: true })
            : known
              ? t('misc-no-liquidation-price')
              : undefined
        }
        // Colored by the server's alert tier, never by our own thresholds
        // (positionRiskView.liquidationBucketPct)
        tone={
          risky?.risk.liquidationBucketPct !== undefined ? 'down' : undefined
        }
        icon={
          <Crosshair
            size={11}
            className={
              risky?.risk.liquidationBucketPct !== undefined ? 'text-down' : ''
            }
          />
        }
      />
    </div>
  );
}

/**
 * Account overview card. A container: equity, figures and entries go side by
 * side only when the card itself is wide (≥ 56rem), otherwise they stack.
 * `equity` is the live total or the host's own (`HOST.DashboardEquity`, the
 * paper wallet).
 */
function AccountHero({
  equity,
  positions,
}: {
  equity: ReactNode;
  positions: PositionsState;
}) {
  return (
    <section className='@container min-w-0 rounded-lg border border-input bg-card p-4 md:p-5'>
      <div className='flex @4xl:flex-row flex-col @4xl:items-stretch @4xl:gap-5 gap-4'>
        {equity && (
          <div className='@4xl:w-60 min-w-0 @4xl:shrink-0'>{equity}</div>
        )}
        <RiskKpis positions={positions} />
        <div
          className={cn(
            'grid @4xl:w-40 min-w-0 @4xl:shrink-0 @4xl:grid-cols-1 gap-2',
            ENTRIES.length === 3 ? 'grid-cols-3' : 'grid-cols-2',
          )}
        >
          {ENTRIES.map((e) => (
            <Link
              key={e.label}
              to={e.to}
              state={e.state}
              className={cn(
                buttonVariants({ variant: 'secondary' }),
                'h-auto min-h-10 min-w-0 @4xl:flex-1 gap-1 whitespace-normal px-2 py-2 text-center font-semibold text-[13px] leading-tight hover:brightness-108',
                e.cls,
              )}
            >
              <span className='shrink-0'>{e.icon}</span>
              <span className='min-w-0'>{e.label}</span>
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}

// ---- Beginner tasks ----

/**
 * The list order is the suggested onboarding order: bind → set up TP/SL →
 * then place the first order (strategy comes before trading so the user's
 * very first order carries risk control).
 * Completion is determined by GET /onboarding/tasks from the current DB
 * state, not hard-coded checkmarks; for binding and trading the server
 * counts live accounts only, demo trading practice doesn't tick them, and the
 * copy says "实盘" (live) to match that basis.
 * "了解小资金复利" (Learn small-account compounding) and "尝试跟单" (Try copy
 * trading) aren't listed yet: the matching course and copy trading module
 * aren't live.
 */
const TASKS = [
  {
    key: 'bindExchange',
    label: t('misc-sign-up-connect-live-api-key'),
    to: '/exchange-api',
  },
  {
    key: 'tpslTemplate',
    label: t('misc-set-up-tp-sl-strategy'),
    to: '/sl-tp-templates',
  },
  { key: 'firstTrade', label: t('misc-make-first-live-trade'), to: '/options' },
] as const;

/**
 * Beginner tasks as one strip above the account overview (it used to be a
 * desktop card plus a separate mobile banner). The three steps are listed
 * from 1024 up; below that only the progress and the next step.
 *
 * Not rendered while data isn't in (isPending), so users who are done don't
 * see "0/3" flash and vanish; and gone once all are ticked — for existing
 * users it's just noise. The completed state used to still be a clickable
 * link with no "next step" to go to, a misleading entry.
 */
function OnboardingStrip() {
  const { data, isPending } = useOnboardingTasks();
  const done = {
    bindExchange: data?.bindExchange ?? false,
    tpslTemplate: data?.tpslTemplate ?? false,
    firstTrade: data?.firstTrade ?? false,
  };
  const next = TASKS.find((task) => !done[task.key]);
  if (isPending || !next) return null;
  const doneCount = TASKS.filter((task) => done[task.key]).length;
  return (
    <section className='flex min-w-0 flex-col gap-2.5 rounded-lg border border-accent-border bg-accent px-4 py-3 md:flex-row md:items-center md:gap-4'>
      <div className='flex min-w-0 items-center gap-3'>
        <Sparkles size={16} className='shrink-0 text-accent-foreground' />
        <span className='shrink-0 font-semibold text-[13px] text-accent-foreground'>
          {tNodes('misc-getting-started-v0-v1', {
            v0: doneCount,
            v1: TASKS.length,
          })}
        </span>
        <span className='h-1 w-16 shrink-0 overflow-hidden rounded-full bg-background/60'>
          <span
            className='block h-full rounded-full bg-primary'
            style={{ width: `${(doneCount / TASKS.length) * 100}%` }}
          />
        </span>
      </div>
      <ol className='hidden min-w-0 flex-1 items-center gap-4 text-[12px] lg:flex'>
        {TASKS.map((task) => (
          <li
            key={task.key}
            className={cn(
              'truncate',
              done[task.key]
                ? 'text-muted-foreground line-through'
                : 'text-foreground',
            )}
          >
            {done[task.key] ? '✓ ' : '○ '}
            {task.label}
          </li>
        ))}
      </ol>
      <Link
        to={next.to}
        state={breadcrumbState({ label: t('shell-dashboard'), to: '/' })}
        className={cn(
          buttonVariants({ size: 'sm' }),
          'h-auto min-h-8 max-w-full shrink-0 self-start whitespace-normal py-1.5 text-[12px] md:ml-auto md:self-auto',
        )}
      >
        {next.label}
        <ChevronRight size={14} className='shrink-0' />
      </Link>
    </section>
  );
}

// ---- Current positions (real data from GET /exchange-accounts/positions)
// ----

/**
 * The list shows only the first N rows by default; see the rest in the
 * trading pages' positions panels
 */
const POSITION_ROWS = 5;

const MARKET_TYPE_LABELS: Record<string, string> = {
  perp: t('order-perp'),
  option: t('shell-options'),
  spot: t('order-spot'),
};

/**
 * Position size is in base units, spanning wide magnitudes (0.01 BTC ~
 * thousands of DOGE); at most 6 significant decimals
 */
function fmtQty(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return truncTo(n, 6).toLocaleString('en-US', { maximumFractionDigits: 6 });
}

/**
 * Mark price (USD-quoted instruments): fixed 4 decimals, matching the option
 * panel's fmtMarkPx
 */
function fmtUsdMark(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `$${truncTo(n, 4).toLocaleString('en-US', {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  })}`;
}

/** Signed PnL: +$34.20 / -$4.10 */
function fmtSignedUsd(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const abs = truncTo(Math.abs(n), 2).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? '-' : '+'}$${abs}`;
}

/**
 * ROE decimal → +12.34%; when unavailable (absent / division by zero)
 * returns null, and the caller decides the fallback
 */
function fmtRatio(v: number): string | null {
  if (!Number.isFinite(v)) return null;
  return `${v >= 0 ? '+' : '-'}${truncFixed(Math.abs(v * 100), 2)}%`;
}

/**
 * Flattens every bound account's positions into one table, sorted by
 * absolute unrealized PnL descending: the list shows only 5 rows by default,
 * so the positions moving most come first.
 */
function usePositionRows() {
  const { data, isPending, isError, refetch } = usePositions();
  useReportLoadError('dash-positions', t('positions-positions'), {
    isError,
    refetch,
  });
  const accounts = data?.accounts ?? [];
  const rows = accounts
    .flatMap((a) =>
      a.positions.map((p) => {
        // Option price/PnL units follow the settlement (coin-margined = the
        // underlying coin, USD-margined = USD), with the family judged from
        // the unified symbol (a first segment containing _USD = USD-margined),
        // same source as the option panel; perps/spot are quoted in USD, so
        // keep the $ display
        const opt =
          p.ref.marketType === 'option'
            ? parseOptionSymbol(p.ref.symbol)
            : null;
        const base = opt?.asset ?? p.ref.symbol.split('-')[0] ?? '';
        const pnl = Number(p.unrealizedPnl);
        // Premium paid. **Options only**: options have no leverage, so PnL ÷
        // premium is the ROE, and price and PnL share the settlement unit, so
        // the ratio is unit-independent. Perps must never take this path —
        // see below.
        const premium = Number(p.entryPrice) * Number(p.quantity);
        const ratio = Number(p.unrealizedPnlRatio);
        // Perps/spot: if upstream gave no ROE, compute "PnL ÷ margin"
        // ourselves, same basis as upstream
        const perpRatio = pnlRatio(p);
        return {
          // Includes margin mode: cross/isolated on the same side are two rows
          // (Issue #458, see positionRowKey)
          key: positionRowKey(a.accountId, p),
          // The same position's key in /positions/summary, where its risk
          // (liquidation distance, stop-loss legs) comes from
          summaryKey: summaryKeyOf(a.accountId, p),
          marketType: p.ref.marketType,
          // Clicking a row jumps to the trading page's positions panel
          // (#234). Spot has no trading page, so no jump
          ref:
            p.ref.marketType === 'perp' || p.ref.marketType === 'option'
              ? p.ref
              : null,
          // This page mixes options/perps/spot, so the -PERP suffix stays
          // (the perps panel is all perps, so its displaySymbol drops it);
          // only the dash between base and quote currency is removed
          symbol: displaySymbol(p.ref.symbol, { keepPerp: true }),
          // Per product requirements the direction text isn't shown; the tag
          // is just the leverage (not rendered at all without leverage)
          tag: p.leverage ? `${p.leverage}x` : null,
          long: p.side === 'long',
          up: pnl >= 0,
          // The sort weight is normalized to USD, so a coin-margined option's
          // 0.003 BTC isn't pushed below 300 USD to the bottom; when the
          // converted value is unavailable fall back to the raw value
          // (best-effort sort, no rows dropped for it)
          absPnl: Math.abs(Number(p.unrealizedPnlUsd ?? p.unrealizedPnl)),
          sub: [
            MARKET_TYPE_LABELS[p.ref.marketType] ?? p.ref.marketType,
            EXCHANGE_NAMES[a.exchange] ?? a.exchange,
          ].join(' · '),
          liquidationPrice: p.liquidationPrice
            ? fmtUsd(p.liquidationPrice)
            : null,
          qty: `${fmtQty(p.quantity)} ${base}`.trim(),
          entry: opt
            ? `${fmtPx(p.entryPrice)} ${opt.unit}`
            : fmtUsd(p.entryPrice),
          pnl: opt
            ? fmtSignedPnl(p.unrealizedPnl, opt.unit)
            : fmtSignedUsd(p.unrealizedPnl),
          // Mark price on the same basis as average entry price: options
          // carry the settlement unit, perps/spot are USD; fixed 4 decimals
          // (PRD definition, consistent with the option panel's fmtMarkPx)
          mark: opt
            ? `${fmtMarkPx(p.markPrice)} ${opt.unit}`
            : fmtUsdMark(p.markPrice),
          // ROE is always "PnL ÷ margin" (the number on the app's positions
          // page): prefer the exchange's unrealizedPnlRatio; when upstream
          // omits it, compute from marginUsed for perps (see pnlRatio in
          // lib/perp-format — the denominator must never become the entry
          // notional: that's fine for options but drops a leverage factor for
          // perps, so a 10x position shows +1.2% while the exchange shows
          // +12%, the root cause of "doesn't match the exchange").
          // Options still fall back to the premium basis (Deribit doesn't
          // provide this field; the premium is the margin).
          pnlPct: opt
            ? (fmtRatio(ratio) ?? fmtRatio(pnl / premium))
            : perpRatio !== undefined
              ? fmtRatio(perpRatio)
              : null,
        };
      }),
    )
    .sort((x, y) => y.absPnl - x.absPnl);

  return {
    rows,
    // Number of accounts whose fetch failed: the list may be incomplete and
    // must say so (empty list ≠ no positions)
    failedCount: accounts.filter((a) => a.error).length,
    isPending,
    isError,
    refetch,
  };
}

type PositionsState = ReturnType<typeof usePositionRows>;

/**
 * Unified copy for loading / failed / no positions. Returns null when there
 * are positions to show, but if some accounts also weren't fetched, returns a
 * "list may be incomplete" notice bar.
 */
function PositionsStatus({
  rows,
  failedCount,
  isPending,
  isError,
  refetch,
}: PositionsState) {
  if (isPending) {
    return (
      <div className='animate-pulse py-6 text-center text-[12px] text-faint'>
        {t('misc-loading-positions')}
      </div>
    );
  }
  if (isError) {
    return (
      <div className='py-6 text-center'>
        <LoadErrorLine
          label={t('positions-positions-unavailable-right-now')}
          onRetry={() => void refetch()}
        />
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <div className='py-6 text-center text-[12px] text-muted-foreground'>
        {failedCount > 0
          ? tNodes('misc-positions-failedcount-account-could-not-fetched', {
              failedCount,
              v1: (
                <button
                  type='button'
                  onClick={() => refetch()}
                  className='font-semibold text-warning underline underline-offset-2'
                >
                  {t('shell-retry')}
                </button>
              ),
            })
          : tNodes('misc-no-open-positions-v0', {
              v0: (
                <Link to={OPEN_TRADE_PATH} className='text-primary'>
                  {t('misc-open-trade')}
                </Link>
              ),
            })}
      </div>
    );
  }
  return failedCount > 0 ? (
    <div className='mb-2 text-[12px] text-warning'>
      {tNodes('misc-positions-failedcount-account-could-not-fetched-so', {
        failedCount,
      })}
    </div>
  ) : null;
}

/**
 * Where "no positions — open a trade" goes: the options page, or the perps
 * page on a host that trades perps only (the paper host, host-edition.tsx)
 */
const OPEN_TRADE_PATH = HOST.perpsOnly ? '/perps' : '/options';

type PositionRowData = PositionsState['rows'][number];

/**
 * One position row: clicking jumps to the matching trading page with the
 * contract, landing on the bottom panel's "当前仓位" (Current positions) tab
 * (#234).
 *
 * The dashboard **has no real order actions such as close** (decided in
 * #234): the aftermath of a close — what to do with TP/SL legs, partial
 * closes, IOC not fully filled, unknown acceptance results needing a
 * re-query — all lives in the trading page's order / position panels;
 * closing from here, the user couldn't see the terminal state (accepted ≠
 * filled); and the close entry stays only on the trading page, so two places'
 * confirmation copy, disabled conditions and error presentation can't drift
 * apart.
 */
function PositionRow({
  row,
  onOpen,
  className,
  children,
}: {
  row: PositionRowData;
  onOpen: ReturnType<typeof useGoToTradePage>;
  className: string;
  children: ReactNode;
}) {
  const { ref } = row;
  // Spot has no trading page to go to: it stays a display-only row rather
  // than a button that does nothing
  if (!ref) return <div className={className}>{children}</div>;
  return (
    <button
      type='button'
      onClick={() => onOpen(ref, { panel: 'positions' })}
      className={`${className} rounded-md transition-colors hover:bg-muted/50`}
    >
      {children}
    </button>
  );
}

function NoSlBadge() {
  return (
    <span className='inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-down-muted px-1 py-px font-sans text-[10px] text-down'>
      <ShieldAlert size={10} />
      {t('misc-no-sl')}
    </span>
  );
}

/**
 * Per-row risk joined from /positions/summary. The two lists refresh on their
 * own clocks (live fetch every 30s vs snapshot every 20s), so a row can be
 * missing on the summary side for a moment: it then shows no badge and only
 * the liquidation price, never a guess.
 */
function useRowRisk() {
  const { data } = usePositionsSummary();
  const byKey = new Map((data?.positions ?? []).map((r) => [r.key, r]));
  return (row: PositionRowData) => {
    const s = byKey.get(row.summaryKey);
    return {
      liqPct: s?.risk.liquidationDistancePct,
      danger: s?.risk.liquidationBucketPct !== undefined,
      noSl: s ? hasStopLoss(s) === false : false,
    };
  };
}

type PositionFilter = 'all' | 'perp' | 'option';

const POS_COLS =
  '@xl:grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.3fr)] @3xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.3fr)]';

/**
 * Current positions. One component for every width, three renderings picked
 * by the card's own width (container queries): two-line rows (< 36rem), a
 * 4-column table (36–48rem, size folded under the instrument), a 5-column
 * table (≥ 48rem).
 *
 * "管理全部 →" (Manage all →) isn't coming back: this card mixes perps and
 * options, so "all" has no single destination — clicking each row into the
 * matching trading page's positions panel is the management entry (#234).
 */
function PositionsCard({
  state,
  className,
}: {
  state: PositionsState;
  className?: string;
}) {
  const [filter, setFilter] = useState<PositionFilter>('all');
  const { rows, isPending, isError } = state;
  const filtered = rows.filter(
    (r) => filter === 'all' || r.marketType === filter,
  );
  const shown = filtered.slice(0, POSITION_ROWS);
  const goToTradePage = useGoToTradePage();
  const riskOf = useRowRisk();
  const head = 'text-[11px] text-faint';
  return (
    <section
      className={cn(
        '@container min-w-0 rounded-lg border border-input bg-card p-4 md:p-4.5',
        className,
      )}
    >
      <div className='mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2'>
        <h2 className='font-semibold text-[14px] md:text-[15px]'>
          {tNodes('misc-open-positions-v0', {
            v0: isPending || isError ? '' : ` (${rows.length})`,
          })}
        </h2>
        {/* A perps-only host has nothing to filter */}
        {!HOST.perpsOnly && rows.length > 0 && (
          <ToggleGroup
            type='single'
            size='sm'
            variant='outline'
            value={filter}
            onValueChange={(v) => v && setFilter(v as PositionFilter)}
          >
            <ToggleGroupItem value='all' className='h-7 px-2.5 text-[12px]'>
              {t('misc-all')}
            </ToggleGroupItem>
            <ToggleGroupItem value='perp' className='h-7 px-2.5 text-[12px]'>
              {t('order-perp')}
            </ToggleGroupItem>
            <ToggleGroupItem value='option' className='h-7 px-2.5 text-[12px]'>
              {t('shell-options')}
            </ToggleGroupItem>
          </ToggleGroup>
        )}
      </div>
      <PositionsStatus {...state} />
      {shown.length > 0 && (
        <div
          className={cn(
            '@xl:grid hidden gap-2 border-input border-b px-2 pb-2',
            POS_COLS,
          )}
        >
          <span className={head}>{t('misc-instrument')}</span>
          <span className={cn(head, '@3xl:block hidden text-right')}>
            {t('positions-position-size')}
          </span>
          <span className={cn(head, 'text-right')}>
            {t('perp-avg-entry-price')} / {t('positions-mark-price')}
          </span>
          <span className={cn(head, 'text-right')}>
            {t('misc-to-liquidation')}
          </span>
          <span className={cn(head, 'text-right')}>
            {t('misc-unrealized-pnl')}
          </span>
        </div>
      )}
      {shown.map((p, i) => {
        const risk = riskOf(p);
        const liq =
          risk.liqPct !== undefined ? `${truncFixed(risk.liqPct, 1)}%` : null;
        const liqTone = risk.danger ? 'text-down' : 'text-muted-foreground';
        const symbol = (
          <span className='flex min-w-0 items-center gap-1.5'>
            <span className='truncate font-semibold'>{p.symbol}</span>
            {p.tag && (
              <span
                className={cn(
                  'shrink-0 text-[10px]',
                  p.long ? 'text-up' : 'text-down',
                )}
              >
                {p.tag}
              </span>
            )}
            {risk.noSl && <NoSlBadge />}
          </span>
        );
        return (
          <PositionRow
            key={p.key}
            row={p}
            onOpen={goToTradePage}
            className={cn(
              'block w-full min-w-0 px-2 py-2.5 text-left',
              i < shown.length - 1 && 'border-border border-b',
            )}
          >
            {/* Narrow: two lines */}
            <span className='flex @xl:hidden min-w-0 flex-col gap-1'>
              <span className='flex min-w-0 items-center justify-between gap-2 font-mono text-[12px]'>
                {symbol}
                <span
                  className={cn(
                    'shrink-0 font-semibold',
                    p.up ? 'text-up' : 'text-down',
                  )}
                >
                  {p.pnl}
                </span>
              </span>
              <span className='flex min-w-0 items-center justify-between gap-2 text-[11px] text-muted-foreground'>
                <span className='truncate'>
                  {p.sub} · {p.qty}
                  {liq && (
                    <span className={risk.danger ? 'text-down' : ''}>
                      {' '}
                      · {t('misc-to-liquidation')} {liq}
                    </span>
                  )}
                </span>
                {p.pnlPct && (
                  <span
                    className={cn(
                      'shrink-0 font-mono',
                      p.up ? 'text-up' : 'text-down',
                    )}
                  >
                    {p.pnlPct}
                  </span>
                )}
              </span>
            </span>
            {/* Wide: table row */}
            <span
              className={cn(
                '@xl:grid hidden min-w-0 items-center gap-2 font-mono text-[12px]',
                POS_COLS,
              )}
            >
              <span className='min-w-0'>
                {symbol}
                <span className='block truncate font-sans text-[10px] text-faint'>
                  {p.sub}
                  <span className='@3xl:hidden'> · {p.qty}</span>
                </span>
              </span>
              <span className='@3xl:block hidden truncate text-right'>
                {p.qty}
              </span>
              <span className='min-w-0 text-right'>
                <span className='block truncate text-muted-foreground'>
                  {p.entry}
                </span>
                <span className='block truncate'>{p.mark}</span>
              </span>
              <span className='min-w-0 text-right'>
                <span className={cn('block truncate', liqTone)}>
                  {liq ?? (p.liquidationPrice ? '' : '—')}
                </span>
                {p.liquidationPrice && (
                  <span className='block truncate text-[10px] text-faint'>
                    {p.liquidationPrice}
                  </span>
                )}
              </span>
              <span
                className={cn(
                  'min-w-0 text-right',
                  p.up ? 'text-up' : 'text-down',
                )}
              >
                <span className='block truncate'>{p.pnl}</span>
                {p.pnlPct && (
                  <span className='block text-[10px]'>{p.pnlPct}</span>
                )}
              </span>
            </span>
          </PositionRow>
        );
      })}
      {filtered.length > POSITION_ROWS && (
        <div className='pt-3 text-center text-[11px] text-faint'>
          {tNodes('misc-showing-first-position-rows-v1', {
            POSITION_ROWS,
            v1: filtered.length,
          })}
        </div>
      )}
    </section>
  );
}

// ---- Orders & alerts ----

/** How many in-flight orders the card lists */
const ORDER_ROWS = 3;

/**
 * Orders & alerts: what is still waiting to happen. Three counts — resting
 * orders, conditional orders (TP/SL legs and plan orders, exchange and
 * platform side) and armed price alerts — plus the latest resting orders.
 *
 * Counts come from the same cross-product queries the trading panels use
 * (`lib/activity.ts`), so no number here can differ from the panel's badge.
 * Resting orders are page one (50, the server's default): past that the count
 * says "50+" rather than pretending to be complete. Price alerts are read from
 * the store the app-wide runtime already keeps loaded.
 *
 * Order rows jump to their trading page, whose bottom panel lands on
 * "当前委托" (Open orders) by default. "Distance to trigger" is not shown:
 * it needs each order's own exchange price, and this page only reads OKX
 * public tickers.
 */
function OrdersAlertsCard({ className }: { className?: string }) {
  const orders = useActivityOpenOrders();
  const triggers = useActivityTriggerOrders();
  const alerts = usePriceAlertsStore((s) =>
    s.loaded ? s.alerts.filter((a) => a.status === 'active').length : null,
  );
  const goToTradePage = useGoToTradePage();
  useReportLoadError('dash-orders', t('misc-orders-alerts'), {
    isError: orders.isError,
    refetch: orders.refetch,
  });
  const page = orders.data?.pages[0];
  const list = page?.orders ?? [];
  const latest = [...list]
    .sort((a, b) => b.createdTs - a.createdTs)
    .slice(0, ORDER_ROWS);
  const counts = [
    {
      label: t('misc-open-orders'),
      n: page ? `${list.length}${page.nextCursor ? '+' : ''}` : '—',
    },
    {
      label: t('misc-conditional-orders'),
      n: triggers.data
        ? String(
            triggers.data.exchangeSide.length +
              triggers.data.platformSide.length,
          )
        : '—',
    },
    {
      label: t('misc-price-alerts'),
      n: alerts === null ? '—' : String(alerts),
    },
  ];
  return (
    <Card title={t('misc-orders-alerts')} className={className}>
      <div className='grid grid-cols-3 gap-2'>
        {counts.map((c) => (
          <div
            key={c.label}
            className='min-w-0 rounded-md bg-background/60 px-2 py-2 text-center'
          >
            <div className='font-mono font-semibold text-[16px]'>{c.n}</div>
            <div className='truncate text-[11px] text-muted-foreground'>
              {c.label}
            </div>
          </div>
        ))}
      </div>
      <div className='mt-3 mb-1 text-[11px] text-faint'>
        {t('misc-latest-open-orders')}
      </div>
      {orders.isError ? (
        <LoadErrorLine
          className='py-2 text-[12px]'
          onRetry={() => void orders.refetch()}
        />
      ) : orders.isPending ? (
        <div className='animate-pulse py-2 text-[12px] text-faint'>…</div>
      ) : latest.length === 0 ? (
        <div className='py-2 text-[12px] text-muted-foreground'>
          {t('misc-no-open-orders')}
        </div>
      ) : (
        latest.map((o, i) => {
          const tradable =
            o.ref.marketType === 'perp' || o.ref.marketType === 'option';
          const body = (
            <>
              <span className='min-w-0 flex-1'>
                <span className='block truncate font-mono font-semibold text-[12px]'>
                  {displaySymbol(o.ref.symbol, { keepPerp: true })}
                </span>
                <span className='block truncate text-[10px] text-faint'>
                  {EXCHANGE_NAMES[o.ref.exchange] ?? o.ref.exchange} ·{' '}
                  {fmtQty(o.quantity)}
                </span>
              </span>
              <span className='shrink-0 text-right font-mono text-[12px]'>
                <span
                  className={cn(
                    'block',
                    o.side === 'buy' ? 'text-up' : 'text-down',
                  )}
                >
                  {o.side === 'buy' ? t('order-buy') : t('order-sell')}
                </span>
                <span className='block text-[10px] text-muted-foreground'>
                  {o.type === 'limit' && o.price
                    ? fmtPrice(o.price)
                    : t('order-market')}
                </span>
              </span>
            </>
          );
          const cls = cn(
            'flex w-full min-w-0 items-center gap-2 py-2 text-left',
            i < latest.length - 1 && 'border-border border-b',
          );
          return tradable ? (
            <button
              key={o.localOrderId}
              type='button'
              onClick={() => goToTradePage(o.ref)}
              className={cn(cls, 'rounded-md hover:bg-muted/50')}
            >
              {body}
            </button>
          ) : (
            <div key={o.localOrderId} className={cls}>
              {body}
            </div>
          );
        })
      )}
    </Card>
  );
}

// ---- Exchange accounts (GET /exchange-accounts/portfolio) ----

/**
 * The per-exchange rows that used to sit under the total. Same data source as
 * the total (one query), its own card so the overview stays short.
 */
function AccountsCard({ className }: { className?: string }) {
  const accountLimits = useAccountLimits();
  const { data } = usePortfolio();
  const { boundExchanges } = equityView(data);
  return (
    <Card title={t('misc-exchange-accounts')} className={className}>
      <div className='flex flex-col gap-2.5 text-[13px]'>
        {data?.accounts.map((a) => (
          <div
            key={a.accountId}
            className='flex min-w-0 items-center justify-between gap-2'
          >
            <span className='flex min-w-0 items-center gap-1.5'>
              {/* Connection failed (red) > key read-only (yellow) > OK
                  (green) */}
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  a.equityError
                    ? 'bg-destructive'
                    : a.readOnly
                      ? 'bg-warning'
                      : 'bg-success'
                }`}
              />
              <span className='shrink-0 text-muted-foreground'>
                {EXCHANGE_NAMES[a.exchange] ?? a.exchange}
              </span>
              {a.apiKeyMasked && (
                <span className='truncate font-mono text-[11px] text-faint'>
                  {a.apiKeyMasked}
                </span>
              )}
              {a.readOnly && (
                <span className='shrink-0 text-[11px] text-warning'>
                  {t('exchange-read-only')}
                </span>
              )}
              {a.simulated && (
                <span className='shrink-0 text-[11px] text-warning'>
                  {t('shell-demo')}
                </span>
              )}
            </span>
            {/* The failure reason lands right in this exchange's amount slot:
                it shares the EQUITY_ERROR_LABEL wording with the top bar
                connection tooltip and the exchange management page — the same
                problem can't be described three ways in three places */}
            {a.equityError ? (
              <span className='shrink-0 text-[12px] text-destructive'>
                {EQUITY_ERROR_LABEL[a.equityError]}
              </span>
            ) : (
              <span className='shrink-0 font-mono'>{fmtUsd(a.equityUsd)}</span>
            )}
          </div>
        ))}
      </div>
      {/* Goes to the "交易所 API 管理" (Exchange API management) list to pick
          an exchange (the trading pages' empty-state button uses the same
          entry).
          Once all are bound there's nothing "new" to bind, so the copy
          changes but the entry stays — unbind/rebind also go through here */}
      <Link
        to='/exchange-api'
        state={breadcrumbState({ label: t('shell-dashboard'), to: '/' })}
        className={cn(
          buttonVariants({ variant: 'outline', size: 'sm' }),
          'mt-3.5 h-auto min-h-8 w-full whitespace-normal border-dashed py-1.5 text-[12px] text-primary',
        )}
      >
        {bindEntryLabel(boundExchanges, accountLimits)}
      </Link>
    </Card>
  );
}

// ---- Market overview ----

/**
 * Price: decimals follow the instrument's tick size ($118,432.5 /
 * $3,512.34), the same basis as the perps page (lib/price-format). This card
 * only reads public market data and doesn't look up the instrument table, so
 * it uses that module's fallback ladder inferred from magnitude — if the two
 * pages showed the same BTC one digit apart, users would think they misread.
 */
function fmtMarketPrice(v: string | undefined): string {
  if (v === undefined) return '—';
  const s = fmtPrice(v);
  return s === '—' ? s : `$${s}`;
}

function fmtChangePct(v: string | undefined): {
  text: string;
  tone: 'up' | 'down' | 'muted';
} {
  const n = Number(v);
  if (v === undefined || !Number.isFinite(n))
    return { text: '—', tone: 'muted' };
  return {
    text: `${n >= 0 ? '+' : '-'}${truncFixed(Math.abs(n), 2)}%`,
    tone: n > 0 ? 'up' : n < 0 ? 'down' : 'muted',
  };
}

function MarketsCard({ className }: { className?: string }) {
  // Market data comes from OKX's public API, independent of API binding
  const { data, isError, refetch } = useTickers('okx', MARKET_SYMBOLS);
  useReportLoadError('dash-markets', t('misc-markets-glance'), {
    isError,
    refetch,
  });
  const bySymbol = new Map((data ?? []).map((item) => [item.symbol, item]));
  return (
    <section
      className={cn(
        '@container min-w-0 rounded-lg border border-input bg-card p-4 md:p-4.5',
        className,
      )}
    >
      <div className='mb-3 flex min-w-0 items-center justify-between gap-2'>
        <h2 className='truncate font-semibold text-[14px] md:text-[15px]'>
          {t('misc-markets-glance')}
        </h2>
        {isError ? (
          <LoadErrorLine
            className='text-[11px]'
            onRetry={() => void refetch()}
          />
        ) : (
          <span className='shrink-0 text-[11px] text-faint'>
            {t('misc-24h-change')}
          </span>
        )}
      </div>
      <div className='grid @lg:grid-cols-4 grid-cols-2 gap-2 font-mono'>
        {MARKETS.map((m) => {
          const tk = bySymbol.get(m.symbol)?.ticker;
          const change = fmtChangePct(tk?.change24hPct);
          return (
            <div
              key={m.symbol}
              className='min-w-0 rounded-md border border-input bg-background p-3'
            >
              <div className='flex min-w-0 items-baseline gap-1 font-sans text-[11px] text-muted-foreground'>
                <span className='truncate'>{displaySymbol(m.symbol)}</span>
                {'tag' in m && (
                  <span className='shrink-0 text-faint'>{m.tag}</span>
                )}
              </div>
              <div className='mt-1 truncate font-semibold text-[15px]'>
                {fmtMarketPrice(tk?.last)}
              </div>
              <div
                className={`mt-0.5 text-[11px] ${
                  change.tone === 'up'
                    ? 'text-up'
                    : change.tone === 'down'
                      ? 'text-down'
                      : 'text-muted-foreground'
                }`}
              >
                {change.text}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ---- Today's opportunities (real data from GET /markets/opportunities)
// ----

/** Signed percentage: +2.98% / -1.20% */
function fmtSignedPct(v: number): string {
  return `${v >= 0 ? '+' : '-'}${truncFixed(Math.abs(v), 2)}%`;
}

/**
 * Server-side rule scan with two rules: "期权稳健档候选" (option
 * conservative-tier candidate) (24h momentum sets the direction; the
 * conservative tier runs the novice matching pipeline for real numbers) and
 * "资金费率转负" (funding rate turned negative) (#220, see
 * FundingTurnedNegativeItem).
 * The cards are traffic entries: the option card carries the direction into
 * the novice page, where budget/expiry and other parameters are re-matched
 * against the user's own account environment; the funding rate card only
 * carries the contract into the perps page.
 */
/**
 * A perps-only host (the paper host) gets the funding ideas only: the
 * option candidates lead to a page it doesn't have
 */
export function hostOpportunities<T extends { kind: string }>(
  items: readonly T[],
  host: HostSurface = HOST,
): T[] {
  return items.filter(
    (o) => !host.perpsOnly || o.kind === 'funding_turned_negative',
  );
}

function OpportunitiesCard({ className }: { className?: string }) {
  const { data, isPending, isError, refetch } = useOpportunities();
  useReportLoadError('dash-opportunities', t('misc-todays-trade-ideas'), {
    isError,
    refetch,
  });
  const items = hostOpportunities(data ?? []);
  return (
    <Card title={t('misc-todays-trade-ideas')} className={className}>
      {isPending && (
        <div className='animate-pulse py-6 text-center text-[12px] text-faint'>
          {t('misc-scanning')}
        </div>
      )}
      {isError && (
        <div className='py-6 text-center'>
          <LoadErrorLine
            label={t('misc-opportunity-scan-unavailable-right-now')}
            onRetry={() => void refetch()}
          />
        </div>
      )}
      {!isPending && !isError && items.length === 0 && (
        <div className='py-6 text-center text-[12px] text-muted-foreground'>
          {t('misc-nothing-matches-today-check-back-later')}
        </div>
      )}
      {items.map((o, i) => {
        const gap = i < items.length - 1 ? 'mb-2' : '';
        if (o.kind === 'funding_turned_negative') {
          return (
            <FundingTurnedNegativeItem
              key={`${o.kind}:${o.underlying}`}
              item={o}
              className={gap}
            />
          );
        }
        const up = o.direction === 'up';
        return (
          <Link
            key={`${o.kind}:${o.underlying}`}
            to='/options'
            state={
              {
                direction: up ? 'call' : 'put',
                asset: o.underlying,
              } satisfies NoviceCarryState
            }
            className={`block rounded-md border border-input p-3 transition-colors hover:border-primary ${gap}`}
          >
            <div
              className={`font-semibold text-[12px] ${up ? 'text-up' : 'text-down'}`}
            >
              {tNodes('misc-v0-v1-steady-tier', {
                v0: o.underlying,
                v1: up ? t('order-call') : t('order-put'),
              })}
            </div>
            <div className='mt-1 text-[11px] text-muted-foreground'>
              {tNodes('misc-v0-option-needs-v2-move-break', {
                v0: o.days === 0 ? t('misc-expires-today') : `${o.days}D`,
                v1: up ? t('misc-up') : t('misc-down'),
                v2: fmtSignedPct(o.breakevenMovePct),
                v3:
                  o.impliedExpectedMovePct !== undefined &&
                  t('misc-implying-v0-move', {
                    v0: truncFixed(o.impliedExpectedMovePct, 2),
                  }),
              })}
            </div>
            <div className='mt-1 text-[10px] text-faint'>
              {tNodes('misc-based-last-24h-v0-data-from', {
                v0: fmtSignedPct(o.change24hPct),
              })}
            </div>
          </Link>
        );
      })}
    </Card>
  );
}

type FundingOpportunity = Extract<
  NonNullable<ReturnType<typeof useOpportunities>['data']>[number],
  { kind: 'funding_turned_negative' }
>;

/**
 * Funding rate (decimal) → signed percentage, truncated to 4 decimals:
 * -0.00002 → -0.0020%
 */
function fmtFundingPct(rate: string): string {
  const pct = Number(rate) * 100;
  if (!Number.isFinite(pct)) return '—';
  return `${pct >= 0 ? '+' : '-'}${truncFixed(Math.abs(pct), 4)}%`;
}

/**
 * A "now" that ticks once a minute. The countdown can't rely only on the
 * opportunity list's 60s polling: when the refetched data is unchanged,
 * react-query doesn't trigger a re-render, and "x 小时后结算" (settles in x
 * hours) would stay stuck at its first value
 */
function useMinuteNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * The second rule "资金费率转负" (funding rate turned negative) (#220): the
 * last settled rate ≥ 0 and the next predicted rate < 0.
 * Clicking lands on that contract on the perps page with the order exchange
 * switched to OKX (the data source), **with no preselected direction**: a
 * rate turning negative is a fact, not a conclusion that "you should go
 * long".
 */
function FundingTurnedNegativeItem({
  item,
  className,
}: {
  item: FundingOpportunity;
  className: string;
}) {
  const setPerpExchange = usePerpExchangeChoice();
  const now = useMinuteNow();
  const leftMin = Math.max(0, Math.floor((item.nextFundingTs - now) / 60_000));
  const settleIn =
    leftMin >= 60
      ? t('misc-settles-about-v0-h-v1-m', {
          v0: Math.floor(leftMin / 60),
          v1: leftMin % 60,
        })
      : t('misc-settles-about-v0-m', { v0: leftMin });
  return (
    <Link
      to='/perps'
      state={{ symbol: item.symbol } satisfies PerpCarryState}
      onClick={() => setPerpExchange('okx')}
      className={`block rounded-md border border-input p-3 transition-colors hover:border-primary ${className}`}
    >
      <div className='font-semibold text-[12px] text-down'>
        {t('misc-v0-funding-rate-turned-negative', { v0: item.underlying })}
      </div>
      <div className='mt-1 text-[11px] text-muted-foreground'>
        {t('misc-long-positions-receive-funding-mind-leverage')}
      </div>
      <div className='mt-1 text-[10px] text-faint'>
        {t('misc-basis-okx-v0-predicted-next-v1', {
          v0: displaySymbol(item.symbol, { keepPerp: true }),
          v1: fmtFundingPct(item.rate),
          v2: fmtFundingPct(item.lastSettledRate),
          v3: settleIn,
        })}
      </div>
    </Link>
  );
}

/* ---- Top traders ----
   The leaderboard depends on the copy trading module's (P1) return/drawdown
   computation and has no trustworthy data source yet; a whole Coming soon
   block taking a dashboard slot carries no information, so the card is
   hidden for now, to be restored together with the course banner below once
   copy trading launches.
function TradersCard() {
  return (
    <div className='flex-1 rounded-lg bg-card border border-input p-4.5'>
      <div className='mb-2.5 text-[15px] font-semibold'>热门交易员</div>
      <div className='py-6 text-center text-[12px] text-muted-foreground'>
        Coming soon
      </div>
    </div>
  );
}

// ---- Course banner ---- (learning center content isn't ready; hidden
// along with top traders for now)
function CourseBanner() {
  return (
    <Link
      to='/learn'
      className='block rounded-lg bg-accent border border-accent-border p-4 transition-colors hover:border-primary'
    >
      <div className='mb-1.5 text-[12px] font-semibold text-accent-foreground'>
        小资金复利 · 本周课程
      </div>
      <div className='text-[12px] text-muted-foreground'>
        为什么每笔只冒 1% 的险？→
      </div>
    </Link>
  );
}
*/

/**
 * The paper host's slots (host-edition.tsx): its equity is the one shared
 * wallet's, not a sum over its accounts (which would count the wallet once
 * per account), and in place of the exchange accounts card it shows the
 * wallet's balance / available / coins — it binds no exchange. Today's PnL
 * goes with the live equity block: it is the same per-account sum.
 */
const DashboardEquity = HOST.DashboardEquity;
const DashboardWallet = HOST.DashboardWallet;
/** The paper host's 「准备好实盘了吗？」 card (#1926); none on live */
const DashboardTop = HOST.DashboardTop;

export function DashboardPage() {
  const positions = usePositionRows();
  // Side cards wrapper: `contents` below 1024, so its cards join the page
  // grid (and its `order`), a flex column beside the main one from 1024
  const column = 'contents lg:flex lg:min-w-0 lg:flex-col lg:gap-4';
  return (
    <div className='mx-auto flex max-w-360 flex-col gap-3 px-4 py-4 md:gap-4 md:px-6 md:py-6'>
      {/* Exchange connection failures (the kinds the user must handle) → a
          persistent, dismissible notice at the top */}
      <ExchangeConnectionAlert />
      {/* Summary bar when multiple sections fail at once (not shown for a
          single failure; just the in-place line) */}
      <PageLoadAlert />
      {DashboardTop && <DashboardTop />}
      {/* Not on a host without live accounts (host-edition.tsx): every task
          is about a live key or a live trade */}
      {HOST.onboardingTasks && <OnboardingStrip />}
      <AccountHero
        equity={DashboardEquity ? <DashboardEquity /> : <EquityBlock />}
        positions={positions}
      />
      {/* Below 1024: one column, orders & accounts two-up from 768.
          From 1024: positions + markets | orders, accounts, ideas */}
      <div className='grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2 md:gap-4 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_340px]'>
        <div className={column}>
          <PositionsCard state={positions} className='order-1 md:col-span-2' />
          <MarketsCard className='order-4 md:col-span-2' />
        </div>
        <div className={column}>
          <OrdersAlertsCard className='order-2' />
          {DashboardWallet ? (
            <DashboardWallet className='order-3' />
          ) : (
            <AccountsCard className='order-3' />
          )}
          <OpportunitiesCard className='order-5 md:col-span-2' />
        </div>
      </div>
    </div>
  );
}
