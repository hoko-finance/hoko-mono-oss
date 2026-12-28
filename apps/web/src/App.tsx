import Avatars from '@hoko/avatars';
import {
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Bell, Moon, Pin, Sun, User } from 'lucide-react';
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useMatch,
  useNavigate,
} from 'react-router-dom';
import { ToastContainer } from 'react-toastify';
import { AuthGate } from '@/components/auth-gate';
import { BindExchangeEmpty } from '@/components/bind-exchange-empty';
import { ClientVersionGate } from '@/components/client-version-gate';
import {
  ClotheslineNav,
  type ClotheslineTool,
  TopBarPin,
  useTopBarAutoHide,
} from '@/components/clothesline-nav';
import { DesktopNotificationRuntime } from '@/components/desktop-notification-runtime';
import { DesktopTrayRuntime } from '@/components/desktop-tray-runtime';
import { ErrorBoundary } from '@/components/error-boundary';
import { LegalRedirect } from '@/components/legal-redirect';
import { MarketsWindowRestore } from '@/components/markets/markets-window-restore';
import { NativePushRuntime } from '@/components/native-push-runtime';
import { PriceAlertRuntime } from '@/components/price-alert-runtime';
import { PriceAlertToastContainer } from '@/components/price-alert-toasts';
import { InstallHint, PwaUpdatePrompt } from '@/components/pwa-prompts';
import { StatusBar } from '@/components/status-bar';
import { TradeModeWatch } from '@/components/trade-mode-watch';
import { useApplyLang } from '@/hooks/use-lang';
import { useMarketWs } from '@/hooks/use-market-ws';
import { useStandaloneViewportFix } from '@/hooks/use-standalone-viewport';
import { useApplyTheme } from '@/hooks/use-theme';
import { useApplyUpDownColors } from '@/hooks/use-up-down-colors';
import { HOST, hostRouteElement } from '@/host-edition';
import { joinList, t } from '@/i18n';
import { useAuth } from '@/lib/auth';
import { useConfirmPrefsSync } from '@/lib/confirm-prefs';
import {
  EQUITY_ERROR_LABEL,
  useAccountLimits,
  useExchangeAccounts,
  useExchangeConnectionStatus,
  usePortfolio,
} from '@/lib/exchange-accounts';
import { bindEntryLabel, exchangeName } from '@/lib/exchanges';
import { LEGAL_URLS } from '@/lib/legal';
import { LoadErrorProvider } from '@/lib/load-errors';
import {
  MARKETS_PATH,
  useMarketsNavShown,
  useSoloMarkets,
} from '@/lib/markets/nav';
import { useUnreadNotificationCount } from '@/lib/notification-feed';
import {
  releasePushOnLogout,
  useSyncNotificationPreferences,
} from '@/lib/notifications';
import { CAN_SWITCH_TRADE_MODE } from '@/lib/paper-mode';
import { ignorePasswordManagers } from '@/lib/password-managers';
import { rememberCurrentPage } from '@/lib/resume-page';
import { setSoundFailureReporter, useSoundUnlock } from '@/lib/sounds';
import {
  identifyUser,
  resetTelemetryIdentity,
  trackBlocker,
} from '@/lib/telemetry';
import { useTpslSoundEvents } from '@/lib/tpsl-sound';
import { useTradePrefsSync } from '@/lib/trade-prefs';
import { RegisterRedirectPage } from '@/pages/register-redirect';
import { desktopNav, mobileTabs } from '@/shell-nav';
import { useChartColorsSync } from '@/stores/chart-colors';
import {
  useDisplayPrefsSync,
  useDisplayTimeZoneChoice,
} from '@/stores/display-prefs';
import { useOptionsNavPath, useUiStore } from '@/stores/ui';

/**
 * Pages are code-split by route: one chunk per page, downloaded only when
 * actually visited.
 *
 * Why splitting is required: with every page statically imported they all
 * land in the entry chunk, a single 2.1 MB file — the first screen has to
 * parse every page on the site (including the three largest: options pro,
 * positions, templates) plus their components before drawing the first
 * frame. Worse is releases: change one line and the whole bundle's hash
 * changes, so every user with the PWA installed re-downloads the 2.1 MB into
 * the precache. Split, changing one page invalidates only that page's chunk.
 *
 * The gap during page switches is covered by RouteFallback below. PWA users
 * never see it: every chunk enters the precache when the Service Worker
 * installs, so page switches read from cache with no network round trip.
 *
 * Pages deliberately **not** split: `LoginPage` is already statically
 * referenced by auth-gate (it renders before login), so it's in the entry
 * graph anyway and wrapping it in lazy would only add an empty shell chunk
 * (same for pages the edition seam opens before login, see
 * `EDITION_PUBLIC_ROUTES` in edition-types.ts); `RegisterRedirectPage` is
 * just a redirect, is also mounted before login by auth-gate (the sign-up
 * link is shared with people who have no account yet), and the signup link
 * config it depends on (lib/exchange-signup.ts) is also statically referenced
 * by register-exchange-picker and already in the entry graph — splitting it
 * out saves nothing and adds a chunk round trip before the redirect.
 *
 * The `.then(m => ({ default: m.XxxPage }))` form is because pages are named
 * exports; don't switch pages to default exports to save this line — named
 * exports are what give cross-file autocomplete and renaming.
 */
const DashboardPage = lazy(() =>
  import('@/pages/dashboard').then((m) => ({ default: m.DashboardPage })),
);
const OptionsNovicePage = lazy(() =>
  import('@/pages/options-novice').then((m) => ({
    default: m.OptionsNovicePage,
  })),
);
const OptionsProPage = lazy(() =>
  import('@/pages/options-pro').then((m) => ({ default: m.OptionsProPage })),
);
const MarketsPage = lazy(() =>
  import('@/pages/markets').then((m) => ({ default: m.MarketsPage })),
);
const PerpsPage = lazy(() =>
  import('@/pages/perps').then((m) => ({ default: m.PerpsPage })),
);
const AssetsPage = lazy(() =>
  import('@/pages/assets').then((m) => ({ default: m.AssetsPage })),
);
const CopyTradingPage = lazy(() =>
  import('@/pages/copy-trading').then((m) => ({ default: m.CopyTradingPage })),
);
const SlTpTemplatesPage = lazy(() =>
  import('@/pages/sl-tp-templates').then((m) => ({
    default: m.SlTpTemplatesPage,
  })),
);
const ApiBindingPage = lazy(() =>
  import('@/pages/api-binding').then((m) => ({ default: m.ApiBindingPage })),
);
const ExchangeManagePage = lazy(() =>
  import('@/pages/exchange-manage').then((m) => ({
    default: m.ExchangeManagePage,
  })),
);
const DepositPage = lazy(() =>
  import('@/pages/deposit').then((m) => ({ default: m.DepositPage })),
);
const LearnPage = lazy(() =>
  import('@/pages/learn').then((m) => ({ default: m.LearnPage })),
);
const NotificationsPage = lazy(() =>
  import('@/pages/notifications').then((m) => ({
    default: m.NotificationsPage,
  })),
);
const NotificationSettingsPage = lazy(() =>
  import('@/pages/notification-settings').then((m) => ({
    default: m.NotificationSettingsPage,
  })),
);
const SettingsPage = lazy(() =>
  import('@/pages/settings').then((m) => ({ default: m.SettingsPage })),
);
const OAuthConsentPage = lazy(() =>
  import('@/pages/oauth-consent').then((m) => ({
    default: m.OAuthConsentPage,
  })),
);

/**
 * Placeholder while a page chunk hasn't arrived.
 *
 * Height is deliberately 50vh rather than full: the shell (top bar / bottom
 * tabs) is already rendered and the placeholder only fills the content area —
 * filling the screen would push the bottom tabs out of the viewport, making a
 * page switch look like the whole app flashed.
 */
function RouteFallback() {
  return (
    <div className='flex min-h-[50vh] items-center justify-center text-muted-foreground text-sm'>
      {t('shell-loading')}
    </div>
  );
}

/**
 * The nav tables for this host, evaluated once at module load (shell-nav.ts;
 * the paper host offers only 工作台 / 合约 / 资产, #1926)
 */
const DESKTOP_NAV = desktopNav();
const MOBILE_TABS = mobileTabs();

/**
 * With no exchange API bound, the whole page is replaced by the binding
 * onboarding empty state (artboard 5e). Only used on pages with "nothing to
 * see without an account" (dashboard / perps / copy trading) — not on the two
 * options pages, whose market data and option chain are public and viewable
 * without binding; see the note at the routes.
 */
function RequireBinding({ children }: { children: React.ReactNode }) {
  const { data: accounts, isPending, isError, refetch } = useExchangeAccounts();
  // Show a visible placeholder while loading, not a blank: the request can
  // drag on up to timeout + retries (about half a minute), and a blank page
  // reads as "the site is down". The placeholder isn't BindExchangeEmpty, so
  // bound users don't see the empty state flash.
  if (isPending) {
    return (
      <div className='animate-pulse py-24 text-center text-faint text-sm'>
        {t('shell-loading')}
      </div>
    );
  }
  // Say it failed + retry, no longer posing as "not bound": a bound user who
  // sees the binding onboarding during an outage thinks the binding was lost
  // (the list also auto-refetches 15s after failure, see useExchangeAccounts)
  if (isError) {
    return (
      <div className='py-24 text-center text-sm text-warning'>
        {t('shell-failed-load-account-information')}{' '}
        <button
          type='button'
          onClick={() => refetch()}
          className='font-semibold underline underline-offset-2'
        >
          {t('shell-retry')}
        </button>
      </div>
    );
  }
  if (!accounts?.length) {
    return <BindExchangeEmpty />;
  }
  return <>{children}</>;
}

/**
 * Theme toggle: shows only the current mode's icon (dark = moon, light =
 * sun), with the tooltip saying which way it switches — with two icons side
 * by side users must first work out "which is current and which is the
 * target"; one icon + a text label needs no guessing.
 */
function ThemeToggle() {
  const { theme, setTheme } = useUiStore();
  const isDark = theme === 'dark';
  const label = isDark
    ? t('shell-switch-light-mode')
    : t('shell-switch-dark-mode');
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type='button'
          aria-label={label}
          onClick={() => setTheme(isDark ? 'light' : 'dark')}
          className='tap-area flex size-7.5 items-center justify-center rounded-md border border-input text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground'
        >
          {isDark ? <Moon size={14} /> : <Sun size={14} />}
        </button>
      </TooltipTrigger>
      <TooltipContent side='bottom'>{label}</TooltipContent>
    </Tooltip>
  );
}

const CONNECTION_DOT = {
  faint: 'bg-faint',
  up: 'bg-success',
  warning: 'bg-warning',
  down: 'bg-destructive',
} as const;

/**
 * The number is always "exchanges bound", not "exchanges healthy": the
 * binding still exists, it's just temporarily unreachable, and a dropping
 * number would read as "binding lost". Problems are shown by color + a
 * suffix instead. Only called with count ≥ 1 — unbound goes to
 * BindExchangeCta, which is an entry point, not a status.
 */
function connectionText(
  count: number,
  failedCount: number,
  gapCount: number,
): string {
  if (failedCount === 0)
    return gapCount
      ? t('shell-count-connected-ip-allowlist-incomplete', { count })
      : t('shell-connected-exchanges-count', { count });
  return count === 1
    ? t('shell-1-exchange-connected-connection-failing')
    : t('shell-count-connected-failedcount-failing', { count, failedCount });
}

/**
 * Fallbacks when one line doesn't fit (2026-10-16 user report: the English
 * "Connected exchanges: 2" got squeezed onto two lines at medium widths).
 * Stepped down level by level:
 * 1. Short phrase: both healthy and "IP allowlist incomplete" keep only the
 *    count, the latter told apart by the dot's warning color with details in
 *    the hover tooltip; connection failures keep "N failing" — the one thing
 *    this pill most needs to show at a glance;
 * 2. Number only (near the md lower bound, when the English nav is most
 *    crowded and even the short phrase won't fit): same count as above, the
 *    dot color says which kind.
 */
function connectionFallbackText(
  level: 1 | 2,
  count: number,
  failedCount: number,
): string {
  if (level === 2) return String(failedCount === 0 ? count : failedCount);
  return failedCount === 0
    ? t('shell-connected-count-short', { count })
    : t('shell-failing-count-short', { failedCount });
}

/**
 * Whether the full text fits on one line: render the full text first
 * (`whitespace-nowrap` + shrinkable), measure in the layout phase whether
 * the text is clipped, and if so step down one level and measure again,
 * until it fits or hits the last level — all before paint, no flash. When the
 * viewport (or the copy) changes, reset to the full text and measure again;
 * otherwise it would stay on the short phrase forever after the window
 * widens.
 *
 * No fixed breakpoint: whether it fits depends on the nav's item count and
 * language (the open-source edition has no "invite" item, the Chinese nav is
 * shorter) and on which status copy the pill currently shows; a breakpoint
 * only holds for one of those combinations.
 */
function useFitLevel(text: string) {
  const ref = useRef<HTMLSpanElement>(null);
  const [level, setLevel] = useState<0 | 1 | 2>(0);
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const onResize = () => {
      setLevel(0);
      setEpoch((n) => n + 1);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: text signals "measure again"
  useLayoutEffect(() => {
    setLevel(0);
  }, [text]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch / text signal "measure again"
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || level === 2) return;
    if (el.scrollWidth > el.clientWidth + 0.5) setLevel(level === 0 ? 1 : 2);
  }, [level, epoch, text]);
  return { ref, level };
}

/** USD amount display; undefined (equity not fetched for the account) → "—" */
function fmtUsd(v: string | undefined): string {
  if (v === undefined) return '—';
  return `$${Number(v).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Each row of the top bar tooltip: the binding (which exchange, which Key)
 * comes from GET /exchange-accounts, the balance from portfolio — joined by
 * accountId, both existing query keys, no extra requests. When portfolio
 * hasn't returned or that account's fetch failed, the balance is blank but
 * the binding info still shows: the masked Key is the user's only clue for
 * checking "which Key is bound", and shouldn't suffer for a balance failure.
 */
function useBoundAccountRows() {
  const { data: accounts } = useExchangeAccounts();
  const { data: portfolio } = usePortfolio();
  const equityById = new Map(
    (portfolio?.accounts ?? []).map((a) => [a.accountId, a]),
  );
  return (accounts ?? []).map((a) => {
    const equity = equityById.get(a.id);
    return {
      id: a.id,
      exchange: a.exchange,
      simulated: a.simulated,
      apiKeyMasked: a.apiKeyMasked,
      equityUsd: equity?.equityUsd,
      equityError: equity?.equityError,
    };
  });
}

/**
 * When unbound, the whole block becomes a call to action: the status light
 * has no status to report, and "no exchange bound" only restates a fact the
 * user already knows; better to offer the destination right here (the
 * exchange API management page).
 */
function BindExchangeCta() {
  return (
    <Link
      to='/exchange-api'
      className='flex items-center gap-1.5 rounded-md border border-input bg-card px-2.5 py-1.25 font-medium text-primary text-xs transition-colors hover:border-primary hover:brightness-108'
    >
      <span className={cn('size-1.5 rounded-full', CONNECTION_DOT.faint)} />
      {t('shell-connect-exchange')}
    </Link>
  );
}

function ConnectionPill() {
  const { count, failedCount, whitelistGaps, tone } =
    useExchangeConnectionStatus();
  const rows = useBoundAccountRows();
  const accountLimits = useAccountLimits();
  const fullText = connectionText(count, failedCount, whitelistGaps.length);
  const fit = useFitLevel(fullText);
  if (count === 0) return <BindExchangeCta />;
  // Links to the management page rather than being display-only: the tooltip
  // shows which binding is wrong, and the next step is always fixing it
  // there; a Link is also naturally focusable — the tooltip is the only place
  // keyboard users can read these details
  const pill = (
    <Link
      to='/exchange-api'
      // Screen readers still read the full text when shortened / number-only
      {...(fit.level > 0 ? { 'aria-label': fullText } : {})}
      className='flex min-w-0 items-center gap-1.5 rounded-md border border-input bg-card px-2.5 py-1.25 text-xs transition-colors hover:border-primary'
    >
      <span
        className={cn('size-1.5 shrink-0 rounded-full', CONNECTION_DOT[tone])}
      />
      {/* No wrap, shrinkable: when squeezed, useFitLevel measures and steps
          down to shorter text instead of wrapping onto two lines */}
      <span
        ref={fit.ref}
        className={cn(
          'whitespace-nowrap text-muted-foreground',
          // At the last level (number only) stop shrinking: a clipped number
          // is worse than overflowing by a pixel or two
          fit.level === 2 ? 'shrink-0' : 'min-w-0 overflow-hidden',
        )}
      >
        {fit.level === 0
          ? fullText
          : connectionFallbackText(fit.level, count, failedCount)}
      </span>
    </Link>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>{pill}</TooltipTrigger>
      {/* Far right of the top bar; without collisionPadding it would butt
          against the viewport edge */}
      <TooltipContent
        side='bottom'
        align='end'
        collisionPadding={12}
        className='max-w-80'
      >
        <div className='flex flex-col gap-1'>
          {rows.map((r) => (
            <div key={r.id} className='flex items-center gap-2'>
              <span className='font-medium'>{exchangeName(r.exchange)}</span>
              {/* Demo trading must be labeled: one exchange has two account
                  sets, and the balances aren't the same thing */}
              {r.simulated && (
                <span className='text-warning'>{t('shell-demo')}</span>
              )}
              {r.apiKeyMasked && (
                <span className='font-mono text-muted-foreground'>
                  {r.apiKeyMasked}
                </span>
              )}
              <span className='ml-auto whitespace-nowrap font-mono'>
                {r.equityError ? (
                  <span className='text-warning'>
                    {EQUITY_ERROR_LABEL[r.equityError]}
                  </span>
                ) : (
                  fmtUsd(r.equityUsd)
                )}
              </span>
            </div>
          ))}
        </div>
        {/* Connection failures are already explained by the banner atop the
            dashboard; here we only add how to fix missing allowlist IPs */}
        {whitelistGaps.length > 0 && (
          <div className='mt-2 border-border border-t pt-2'>
            {whitelistGaps.map((g) => (
              <div key={g.exchange}>
                {t('shell-exchange-ip-allowlist-missing-ips', {
                  exchange: exchangeName(g.exchange),
                  ips: joinList(g.missing),
                })}
              </div>
            ))}
            <div className='mt-1 text-muted-foreground'>
              {t('shell-take-profit-stop-loss-trigger-orders')}
            </div>
          </div>
        )}
        {/* The whole pill is itself a link to the management page, but
            nothing visually hints at that — users read this hover panel as a
            menu, so the destination is spelled out as a row. Radix tooltip
            content is hoverable by default (disableHoverableContent=false),
            so the pointer can move in and click this row; keyboard users go
            through the pill itself, same destination. */}
        <div className='mt-2 border-border border-t pt-2'>
          {/* A full-row item like MenuItem in the account menu: the whole
              width is the click target, no aiming at a few words. Negative
              margin cancels the tooltip's own horizontal padding so the hover
              background reaches near the panel edges */}
          <Link
            to='/exchange-api'
            className='-mx-1.5 block rounded-md px-2.5 py-1.5 text-center text-primary transition-colors hover:bg-accent'
          >
            {bindEntryLabel(
              rows.map((r) => r.exchange),
              accountLimits,
            )}
          </Link>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

function TopBar() {
  const navigate = useNavigate();
  const optionsPath = useOptionsNavPath();
  const autoHide = useTopBarAutoHide();
  const { hidden } = autoHide;
  // The "hover here" hint only right after the bar went away (the user
  // unpinned it, or the expanded perps chart took the space), not on every
  // launch of an app that starts hidden
  const [justHid, setJustHid] = useState(false);
  useEffect(() => {
    if (autoHide.forced) setJustHid(true);
  }, [autoHide.forced]);
  // 「行情」 only for whom it's open, on a large screen (lib/markets/nav.ts)
  const marketsShown = useMarketsNavShown();
  const navItems = DESKTOP_NAV.filter(
    (item) => marketsShown || item.to !== MARKETS_PATH,
  ).map((item) =>
    item.to === '/options' ? { ...item, to: optionsPath } : item,
  );
  return (
    <>
      <TopBarRow
        navItems={navItems}
        autoHide={autoHide.enabled}
        hidden={hidden}
        onOpenNotifications={() => navigate('/notifications')}
      />
      {/* The floating pin only while the bar shows; once it's hidden the
          pin hangs on the clothesline instead — floating in the corner it
          covered whatever the page has there (the perps venue picker) */}
      {/* The iPad gets no pin (#1743): the bar steps aside only while the
          expanded perps chart asks */}
      {autoHide.mode === 'desktop' && !hidden && (
        <TopBarPin
          onHide={() => {
            setJustHid(true);
            autoHide.setHidden(true);
          }}
        />
      )}
      {hidden && (
        <TopBarClothesline
          items={navItems}
          showHint={justHid}
          touch={autoHide.mode === 'ipad'}
          onPin={() => autoHide.setHidden(false)}
        />
      )}
    </>
  );
}

/**
 * The top bar's tools on the clothesline: what the right end of the hidden
 * bar had, minus the connection pill (status, not an action). The account
 * menu becomes its settings page — a popover anchored to a card that swings
 * away when the pointer leaves would close under the user.
 */
function TopBarClothesline({
  items,
  showHint,
  touch,
  onPin,
}: {
  items: typeof DESKTOP_NAV;
  showHint: boolean;
  touch: boolean;
  onPin: () => void;
}) {
  const unread = useUnreadNotificationCount();
  const { theme, setTheme } = useUiStore();
  const isDark = theme === 'dark';
  const tools: ClotheslineTool[] = [
    {
      key: 'notifications',
      label: t('shell-notifications'),
      icon: Bell,
      to: '/notifications',
      dot: (unread.data ?? 0) > 0,
    },
    {
      key: 'theme',
      label: isDark
        ? t('shell-switch-light-mode')
        : t('shell-switch-dark-mode'),
      icon: isDark ? Moon : Sun,
      onSelect: () => setTheme(isDark ? 'light' : 'dark'),
    },
    { key: 'account', label: t('shell-account'), icon: User, to: '/settings' },
    { key: 'pin', label: t('shell-pin-top-bar'), icon: Pin, onSelect: onPin },
  ];
  return (
    <ClotheslineNav
      items={items}
      tools={tools}
      showHint={showHint}
      touch={touch}
    />
  );
}

function TopBarRow({
  navItems,
  autoHide,
  hidden,
  onOpenNotifications,
}: {
  navItems: typeof DESKTOP_NAV;
  autoHide: boolean;
  hidden: boolean;
  onOpenNotifications: () => void;
}) {
  return (
    // Installs made while index.html set a black-translucent status bar
    // still run under the Dynamic Island / notch (iOS fixes that meta at
    // install time; new installs get an opaque bar and an inset of 0, see
    // index.html). The safe area goes on the top bar itself, not body:
    // sticky top:0 is relative to the viewport, body padding can't push it,
    // and the title would slide under the status bar again on scroll.
    <header
      data-app-header=''
      className={cn(
        'sticky top-0 z-40 border-border border-b bg-background pt-[env(safe-area-inset-top)]',
        // Desktop PWA auto-hide: collapse to zero height (the grid-rows
        // 1fr → 0fr trick animates to the content's own height). Zero, not
        // translated away: the quick-trade overlay's drag bound reads this
        // header's bottom edge, and the page should get the space back
        autoHide &&
          'grid transition-[grid-template-rows] duration-300 ease-out',
        autoHide && (hidden ? 'grid-rows-[0fr] border-b-0' : 'grid-rows-[1fr]'),
      )}
    >
      {/* inert while hidden: its links must not be reachable with Tab */}
      <div className={cn(autoHide && 'min-h-0 overflow-hidden')} inert={hidden}>
        {/* Small-screen row height uses --topbar-h: the toast's top position
          makes room based on it, so don't change the height only here */}
        <div className='mx-auto flex h-(--topbar-h) max-w-360 items-center gap-7 px-4 md:h-14 md:px-6'>
          {/* The product switcher (paper mode, #1926; the live host's
              in-page switch allowlist, #2352) or the live logo link, which
              stays exactly as it was for everyone else */}
          <HostTopLeftBrand />
          <nav className='hidden gap-5.5 text-muted-foreground text-sm md:flex'>
            {navItems.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cn(
                    'border-b-2 py-4',
                    isActive
                      ? 'border-primary font-semibold text-foreground'
                      : 'border-transparent hover:text-foreground',
                  )
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
          {/* min-w-0: lets this group shrink when the top bar is crowded — the
            connection pill's text doesn't wrap, and the default
            min-width:auto would hold the group at full-text width and push
            the top bar past the viewport */}
          <div className='ml-auto flex min-w-0 items-center gap-3'>
            {/* Deposit button hidden for now; the /deposit route remains,
              uncomment to restore later
        <button
          type="button"
          onClick={() => navigate("/deposit")}
          className="hidden rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground md:block"
        >
          入金
        </button>
        */}
            {/* Learning center button hidden for now (user decision, 11-09):
              it had no destination (the /learn route isn't built), so it was
              a dead button next to the bell. Uncomment, and re-import
              GraduationCap, once the page exists
          <button
            type='button'
            aria-label={t('shell-learning-center')}
            onClick={() => navigate('/learn')}
            className='tap-area hidden text-muted-foreground hover:text-foreground md:block'
          >
            <GraduationCap size={17} />
          </button>
          */}
            <NotificationBell onOpen={onOpenNotifications} />
            <ThemeToggle />
            {/* min-w-0: since the pill text doesn't wrap, the default
              min-width:auto would make it stretch the top bar and refuse to
              shrink, so useFitLevel could never measure "doesn't fit" */}
            {/* Not on the paper host: its accounts aren't bound keys, and
              the pill's destination (key management) doesn't exist there */}
            {HOST.binding && (
              <div className='hidden min-w-0 md:block'>
                <ConnectionPill />
              </div>
            )}
            <AccountMenu />
          </div>
        </div>
        {/* The paper host's banner rides inside the sticky bar: it stays on
            screen while scrolling, sits under the bar's own safe-area
            padding, and collapses with the bar (desktop auto-hide); its
            height is added to --desktop-topbar-h in index.css */}
        {HostBanner && <HostBanner />}
      </div>
    </header>
  );
}

/**
 * Top bar bell. The red dot is bound to the real unread count — it used to
 * be hard-coded always on, an indicator forever shouting "something new";
 * users learn to ignore it within two days, and then it conveys nothing when
 * there really is a notification.
 *
 * When the unread count is unavailable (not signed in, request failed) the
 * dot is **hidden**, rather than showing 0 or staying on: "don't know" and
 * "has unread" are different things.
 */
function NotificationBell({ onOpen }: { onOpen: () => void }) {
  const unread = useUnreadNotificationCount();
  const count = unread.data ?? 0;
  return (
    <button
      type='button'
      aria-label={
        count > 0
          ? t('shell-notifications-count-unread', { count })
          : t('shell-notifications')
      }
      onClick={onOpen}
      className='tap-area text-muted-foreground hover:text-foreground'
    >
      <Bell size={16} />
      {count > 0 ? (
        <span className='absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-destructive' />
      ) : null}
    </button>
  );
}

/**
 * Top bar account menu: current signed-in identity + settings entry + sign
 * out (no sign out under the dev fallback)
 */
function AccountMenu() {
  const { enabled, label, logout } = useAuth();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label={t('shell-account-menu')}
          className='tap-area size-7.5 rounded-full bg-secondary transition-[filter] hover:brightness-115'
        >
          <Avatars style='shape' size={28} value={label ?? ''} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align='end'
        className='w-56 p-1.5'
        // Focus the menu itself, not an item. Radix's open auto-focus skips
        // links on purpose and takes the first non-link: every row above is a
        // link, so it landed on 退出登录 (Log out) and the menu opened with
        // Log out focused, one Enter / Space away (2026-11-06). The content is
        // focusable (tabIndex -1), so Tab still walks the items and Esc closes
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus({
            preventScroll: true,
          });
        }}
      >
        <div className='px-2.5 pt-1.5 pb-2'>
          <div className='truncate font-medium text-xs'>
            {label ?? t('shell-not-signed')}
          </div>
          <div className='text-[11px] text-faint'>
            {enabled
              ? t('shell-signed')
              : t('shell-local-development-sign-disabled')}
          </div>
        </div>
        <div className='my-1 h-px bg-border' />
        <MenuItem onClick={() => setOpen(false)} to='/settings'>
          {t('shell-account-settings')}
        </MenuItem>
        <MenuItem onClick={() => setOpen(false)} to='/sl-tp-templates'>
          {t('shell-manage-tp-sl-strategies')}
        </MenuItem>
        <MenuExternalItem
          onClick={() => setOpen(false)}
          href={LEGAL_URLS.terms}
        >
          {t('shell-terms-service-disclaimer')}
        </MenuExternalItem>
        <MenuExternalItem
          onClick={() => setOpen(false)}
          href={LEGAL_URLS.privacy}
        >
          {t('shell-privacy-policy')}
        </MenuExternalItem>
        {enabled ? (
          <button
            type='button'
            onClick={() => {
              setOpen(false);
              // Clear the cache when signing out: the old identity's account /
              // order data must not be left for the next person to sign in.
              // The push endpoint must be released **before** signing out (it
              // needs the current token), see releasePushOnLogout
              void releasePushOnLogout()
                .then(() => logout())
                .then(() => queryClient.clear());
            }}
            className='w-full rounded-md px-2.5 py-2 text-left text-destructive text-xs hover:bg-accent'
          >
            {t('shell-log-out')}
          </button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function MenuItem({
  to,
  onClick,
  children,
}: {
  to: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <NavLink
      to={to}
      onClick={onClick}
      className='block rounded-md px-2.5 py-2 text-xs hover:bg-accent'
    >
      {children}
    </NavLink>
  );
}

/**
 * Same menu item, linking off-site (the terms text lives on the marketing
 * site, see LEGAL_URLS in lib/legal.ts)
 */
function MenuExternalItem({
  href,
  onClick,
  children,
}: {
  href: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target='_blank'
      rel='noreferrer noopener'
      onClick={onClick}
      className='block rounded-md px-2.5 py-2 text-xs hover:bg-accent'
    >
      {children}
    </a>
  );
}

function BottomTabs() {
  const optionsPath = useOptionsNavPath();
  return (
    <nav className='fixed inset-x-0 bottom-0 z-40 flex border-border border-t bg-background pt-1.5 pr-[max(0.5rem,env(safe-area-inset-right))] pb-[var(--tabbar-inset)] pl-[max(0.5rem,env(safe-area-inset-left))] md:hidden'>
      {MOBILE_TABS.map((tab) => (
        <NavLink
          key={tab.to}
          // 期权 reopens the mode last used (简版 / 专业版); `end: false`
          // keeps it highlighted on either
          to={tab.to === '/options' ? optionsPath : tab.to}
          end={tab.end}
          className={({ isActive }) =>
            cn(
              'flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 text-[10px]',
              isActive ? 'text-primary' : 'text-faint',
            )
          }
        >
          <tab.icon size={18} />
          {tab.label}
        </NavLink>
      ))}
    </nav>
  );
}

/**
 * Whether the screen is small (same md breakpoint as the bottom tab bar):
 * the toast anchor switches with it — top center on small screens (just
 * below the top bar, position in index.css), top right on wide screens.
 */
function useIsMobile() {
  const [isMobile, setIsMobile] = useState(
    () => window.matchMedia('(max-width: 767px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = () => setIsMobile(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

/**
 * This host's extension points (host-edition.tsx): the paper host's banner
 * and its startup gate (`/paper/ensure` before anything account-level
 * mounts); both absent on the live host
 */
const HostBanner = HOST.Banner;
const HostTopLeftBrand = HOST.TopLeftBrand;
const EditionMounts = HOST.EditionMounts;

function HostBootGate({ children }: { children: React.ReactNode }) {
  const Gate = HOST.BootGate;
  return Gate ? <Gate>{children}</Gate> : children;
}

/**
 * Pages that need a signed-in user who accepted the terms (so inside
 * AuthGate) but not the trading shell: the OAuth consent page (#2202). An AI
 * app's authorization request lands there, often on a device that never
 * opened Hoko, so it must not be preceded by the paper host's boot gate or
 * draw the shell's WS / account fetches behind a one-question page. AuthGate
 * keeps the URL while signed out, so `?req=` survives the login. Every
 * other path goes on to the host's boot gate and the shell (`children`).
 */
function StandaloneRoutes({ children }: { children: React.ReactNode }) {
  const consent = useMatch('/oauth/consent');
  if (!consent) return <HostBootGate>{children}</HostBootGate>;
  return (
    <Suspense fallback={<RouteFallback />}>
      <OAuthConsentPage />
    </Suspense>
  );
}

/**
 * In a window without the top bar (`useSoloMarkets`): gives the page its
 * height, the way the hidden bar does (index.css `--desktop-topbar-h`). The
 * bar itself isn't rendered, so nothing drops down from the edge either. The
 * status bar stays: it is what tells whether the prices are live, and on
 * paper, with the banner gone too, that this is paper
 */
function NoTopBar() {
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-topbar-hidden', '');
    return () => root.removeAttribute('data-topbar-hidden');
  }, []);
  return null;
}

const EDITION_PAGES = HOST.editionDesktopNav.map((item) => item.to);

/**
 * What an installed app opens on next time (lib/resume-page.ts). Here, so
 * only pages actually shown to a signed-in user count. Not a window opened
 * for its charts: those come back by themselves (MarketsWindowRestore)
 */
function useRememberPage(solo: boolean) {
  const { pathname } = useLocation();
  useEffect(() => {
    if (!solo) rememberCurrentPage(pathname, EDITION_PAGES);
  }, [pathname, solo]);
}

function Layout({ children }: { children: React.ReactNode }) {
  useMarketWs();
  // Mounted here, not just on the notification settings panel: preferences
  // carry `tzOffsetMinutes`, and do-not-disturb can only be judged in the
  // user's time zone. A user who never opened the settings page has empty
  // preferences on the server, leaving do-not-disturb with nothing to go on
  // (see the comments on useSyncNotificationPreferences). It actually sends
  // only once per session; repeated mounts don't stack.
  useSyncNotificationPreferences();
  // Mounted only while signed in: the login page's email is theirs to fill
  useEffect(() => ignorePasswordManagers(), []);
  // Applying the theme to the DOM moved up to App (the login page is outside
  // Layout, see useApplyTheme)
  const theme = useUiStore((s) => s.theme);
  const isMobile = useIsMobile();
  const toastPosition = isMobile ? 'top-center' : 'top-right';
  const appToasts = useRef<HTMLDivElement>(null);
  const solo = useSoloMarkets();
  useRememberPage(solo);
  return (
    <div className='min-h-dvh'>
      {solo ? <NoTopBar /> : <TopBar />}
      {/* Spacer for the mobile bottom tab bar: bar height (including the Home
          indicator area) plus a little breathing room. --tabbar-h is defined
          in index.css and shared by several placements; don't hard-code a
          value here. Desktop reserves the fixed status bar's height the same
          way (--statusbar-h) so the page end isn't hidden under it. On
          small screens --bottom-prompt-space adds the floating PWA card's
          height while it shows (pwa-prompts.tsx) */}
      <main className='pb-[calc(var(--tabbar-h)+0.75rem+var(--bottom-prompt-space))] md:pb-(--statusbar-h)'>
        {/* Per-page registry of "some data failed to load". Mounted outside
            the routes, inside <main>: entries are withdrawn automatically as
            page components unmount, so switching pages doesn't carry the
            previous page's failures over. Each page places the top summary
            banner <PageLoadAlert /> at the top of its own content container —
            placed here it would sit outside the page container's padding and
            fight each page's sub-header (the options version switcher, the
            perps ticker bar) for position. */}
        <LoadErrorProvider>{children}</LoadErrorProvider>
      </main>
      <BottomTabs />
      <StatusBar />
      <InstallHint />
      {/* Installed web app only (#2554): reopens the 「行情」 layout windows
          that were open when it quit */}
      <MarketsWindowRestore />
      {/* Global mounts from the edition seam (render null, side effects that
          subscribe to the route); absent in the open-source edition */}
      {EditionMounts && <EditionMounts />}
      {/* Chart price alerts (#2022): evaluated on every page, renders null */}
      <PriceAlertRuntime />
      {/* Desktop app only (#2336): server notifications as system
          notifications while the app runs; renders null */}
      <DesktopNotificationRuntime />
      {/* iOS app only (#2343): native push registration, taps, and
          pushes that arrive in the foreground; renders null */}
      <NativePushRuntime />
      {/* Desktop app's main window only (#2338): the menu bar / tray price
          from the watchlist strip's quotes; renders null */}
      <DesktopTrayRuntime />
      {/* Success / failure toasts for cancel / amend / close etc.; top center
          on small screens (just below the top bar, see index.css), top right
          on wide screens */}
      {/* Wrapped (display: contents, no box) so the price alert container
          below can measure this stack and sit under it */}
      <div ref={appToasts} className='contents'>
        <ToastContainer
          position={toastPosition}
          autoClose={4000}
          // On small screens each toast takes a full row; a few rapid clicks
          // shouldn't cover half the screen (extras queue)
          limit={isMobile ? 2 : 4}
          newestOnTop
          closeOnClick
          // By default the library pauses the timer when the window loses
          // focus (and checks document.hasFocus on mount, so a toast that
          // pops while the window is unfocused starts paused), showing up as
          // "switch to another window and come back, the toast is still
          // pinned there". These toasts are one-off acks, nothing lost if
          // unread, so the countdown should keep running; pause on hover
          // (pauseOnHover) stays, since that's the user actively wanting to
          // read
          pauseOnFocusLoss={false}
          theme={theme}
        />
      </div>
      {/* Price alerts' own toasts: outside the limit above, so alerts left
          on screen never hold back the action toasts */}
      <PriceAlertToastContainer
        appToasts={appToasts}
        position={toastPosition}
        theme={theme}
      />
      {/* Live host only: the notice after a fallback from paper and the
          "switched in another tab" hint (#2352); after the containers so
          its toasts have somewhere to go */}
      {CAN_SWITCH_TRADE_MODE && <TradeModeWatch />}
    </div>
  );
}

/**
 * Attaches the signed-in identity to error reporting (Privy DID as
 * distinct_id, the same value as the server).
 *
 * Sign-out must reset: otherwise, when someone else signs in on the same
 * device, PostHog merges both people's events under the first person — on a
 * shared computer or when support operates on a user's behalf you'd see
 * inexplicable data like "one account placing orders in two cities at once".
 */
function useTelemetryIdentity(): void {
  const { authenticated, did } = useAuth();
  useEffect(() => {
    if (authenticated && did) identifyUser(did);
    else if (!authenticated) resetTelemetryIdentity();
  }, [authenticated, did]);
}

// A sound that won't play stays silent to the user, so it's reported
// instead (lib/sounds Diagnostics): once per page per kind of failure
setSoundFailureReporter((r) => trackBlocker('sound_play_failed', { ...r }));

export function App() {
  // Mounted outside the guards: the login / terms / terms consent pages don't
  // go through Layout, so the theme must take effect here
  useApplyTheme();
  // Likewise: `<html lang>` must follow along on the login page too
  useApplyLang();
  // Likewise outside the guards: whichever page the first frame lands on can
  // hit the viewport misalignment
  useStandaloneViewportFix();
  useTelemetryIdentity();
  // The confirmation toggles (#1039) follow the account: the settings page,
  // order tables, chart and TP/SL all just read them, so fetch once at the
  // root
  useConfirmPrefsSync();
  // Order preferences (#1166, the stop limit's slippage): same reason
  useTradePrefsSync();
  // Up / down colors (settings page): fetched once, then applied site-wide
  // as `--up*` / `--down*` on <html>, which every chart reads too
  useChartColorsSync();
  useApplyUpDownColors();
  // Display time zone (#1872): fetched once like the colors. Subscribing
  // here is deliberate — App re-renders on a change, and with it every page
  // under it, so each formatted time is redrawn in the new zone without a
  // reload
  useDisplayPrefsSync();
  useDisplayTimeZoneChoice();
  // The fill sound's AudioContext can only start inside a user gesture
  useSoundUnlock();
  // Take-profit / stop-loss sounds (#2061): the server's account events
  useTpslSoundEvents(useAuth().authenticated);
  return (
    // Render-time throws don't bubble to window.onerror, so posthog-js
    // autocapture misses them; wrapping the outermost layer (outside
    // BrowserRouter) catches even the router itself blowing up
    <ErrorBoundary>
      <BrowserRouter>
        {/* Service Worker registration and the update prompt are deliberately
          mounted **outside** AuthGate: the login and terms pages are part of
          the app shell too; if registration followed auth state, signed-out
          users would have no offline capability at all, and new versions
          wouldn't be checked until after sign-in. */}
        <PwaUpdatePrompt />
        {/* Native shells only (#2332): outside AuthGate for the same reason —
            an unsupported shell must be stopped at the login page too */}
        <ClientVersionGate />
        {/* Enter the app only after both sign-in and terms consent (when
            signed out the whole site becomes the login page) */}
        <AuthGate>
          <StandaloneRoutes>
            <Layout>
              <Suspense fallback={<RouteFallback />}>
                <Routes>
                  <Route
                    path='/'
                    element={
                      <RequireBinding>
                        <DashboardPage />
                      </RequireBinding>
                    }
                  />
                  {/* No binding guard on the two options pages: market data and
                the option chain are public, so they should be viewable,
                comparable and simulatable without a bound API — blocking
                people at the binding page cuts off the "look first, then
                decide whether to bind" path. On an actual order the backend
                returns no_exchange_account, and the frontend copy already
                points to binding */}
                  {/* The paper backend is perps-only: both redirect to
                      /perps there (host-edition.tsx) */}
                  <Route
                    path='/options'
                    element={hostRouteElement(
                      '/options',
                      <OptionsNovicePage />,
                    )}
                  />
                  <Route
                    path='/options/pro'
                    element={hostRouteElement(
                      '/options/pro',
                      <OptionsProPage />,
                    )}
                  />
                  <Route
                    path='/perps'
                    element={
                      <RequireBinding>
                        <PerpsPage />
                      </RequireBinding>
                    }
                  />
                  {/* Binding guard needed — no account, no assets to see */}
                  <Route
                    path='/assets'
                    element={
                      <RequireBinding>
                        <AssetsPage />
                      </RequireBinding>
                    }
                  />
                  {/* The former "仓位管理" (Position management) page (renamed in
                    #781): bookmarks, PWA shortcuts and links in old
                    notifications still point at it; the rename mustn't turn
                    those entry points into 404s */}
                  <Route
                    path='/positions'
                    element={<Navigate to='/assets' replace />}
                  />
                  <Route
                    path='/copy-trading'
                    element={hostRouteElement(
                      '/copy-trading',
                      <RequireBinding>
                        <CopyTradingPage />
                      </RequireBinding>,
                    )}
                  />
                  <Route
                    path='/sl-tp-templates'
                    element={<SlTpTemplatesPage />}
                  />
                  {/* The binding flow redirects to /perps on the paper host
                    (host-edition.tsx) */}
                  <Route
                    path='/api-binding'
                    element={hostRouteElement(
                      '/api-binding',
                      <ApiBindingPage />,
                    )}
                  />
                  <Route
                    path='/register/:exchange'
                    element={hostRouteElement(
                      '/register/:exchange',
                      <RegisterRedirectPage />,
                    )}
                  />
                  <Route
                    path='/exchange-api'
                    element={hostRouteElement(
                      '/exchange-api',
                      <ExchangeManagePage />,
                    )}
                  />
                  <Route
                    path='/deposit'
                    element={hostRouteElement('/deposit', <DepositPage />)}
                  />
                  <Route path='/learn' element={<LearnPage />} />
                  {/* No binding needed: public market data only; the page
                      checks who may open it (lib/markets/access) */}
                  <Route path={MARKETS_PATH} element={<MarketsPage />} />
                  <Route
                    path='/notifications'
                    element={<NotificationsPage />}
                  />
                  {/* Standalone notification settings page: the only entry on
                small screens ("我的 → 通知设置" (Me → Notification settings)),
                while on large screens it coexists with the /notifications
                right column, rendering the same panel component */}
                  <Route
                    path='/notifications/settings'
                    element={<NotificationSettingsPage />}
                  />
                  <Route path='/settings' element={<SettingsPage />} />
                  <Route path='/legal/:doc' element={<LegalRedirect />} />
                  {/* Routes from the edition seam (empty in the open-source
                    edition; redirects on the paper host); hosted pages are
                    still lazily split inside the seam */}
                  {HOST.editionRoutes.map((r) => (
                    <Route key={r.path} path={r.path} element={r.element} />
                  ))}
                </Routes>
              </Suspense>
            </Layout>
          </StandaloneRoutes>
        </AuthGate>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
