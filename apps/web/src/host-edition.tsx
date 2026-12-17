import type { ExchangeId } from '@hoko/schemas';
import type { ComponentType, ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { PaperAnalyticsTab } from '@/components/paper-analytics';
import { PaperBanner } from '@/components/paper-banner';
import { PaperEnsureGate } from '@/components/paper-ensure-gate';
import {
  PaperEntrySwitchOnly,
  PaperEntryWithLink,
} from '@/components/paper-entry-button';
import { PaperLiveCta, PaperLoginLiveHint } from '@/components/paper-live-cta';
import {
  LiveTopLeftBrand,
  PaperProductSwitcher,
} from '@/components/paper-product-switcher';
import {
  PaperEquityBlock,
  PaperWalletCard,
  PaperWalletSummary,
} from '@/components/paper-wallet-summary';
import {
  ACCOUNT_DELETION,
  bootEdition,
  EDITION_DESKTOP_NAV,
  EDITION_PUBLIC_ROUTES,
  EDITION_ROUTES,
  EDITION_SETTINGS_ENTRIES,
  EditionMounts,
} from '@/edition';
import type { WebEdition } from '@/edition-types';
import { currentLang, t } from '@/i18n';
import { applyPaperDocument } from '@/lib/host-document';
import type { NotificationChannelSetting } from '@/lib/notifications';
import { useNoResetBoundaries, usePaperResetBoundaries } from '@/lib/paper-api';
import {
  IS_PAPER_HOST,
  IS_PAPER_MODE,
  PAPER_ENTRY_ENABLED,
} from '@/lib/paper-mode';
import { PAPER_SHORT_NAME } from '@/lib/pwa-manifest';

/**
 * The shell as this **host** sees it (#1901, epic #1904): the second axis
 * next to the edition seam. The edition (hosted / open source) is fixed at
 * build time by `edition.tsx` vs `edition.oss.tsx`; whether this page is
 * the live terminal or paper trading is decided at runtime from the
 * hostname (lib/paper-mode.ts), because one build serves both origins.
 *
 * Shell code reads the edition's extension points **through here**
 * (App / AuthGate / main / settings), and the paper host's handful of
 * differences are extension points of the same kind — a component or null,
 * a flag, a list — so no unrelated component grows an `if (paper)`:
 *
 * - No real-key binding: the paper api 404s every binding endpoint
 *   (apps/api paper/mount.ts), so the binding wizard, the key management
 *   page, the sign-up redirects and the deposit page redirect to /perps,
 *   and the entry points (top bar connection pill, settings row) go.
 * - No hosted extras: the paper api doesn't mount the hosted routes
 *   (the hosted edition's own pages), so the edition's routes redirect and its
 *   nav items, settings rows, boot hook and global mounts are dropped.
 * - No push / Telegram: the paper api has no VAPID keys or bot (#1909),
 *   so the notification settings show neither card.
 * - No options: the paper backend trades perps only, so the options pages
 *   redirect and their nav entries go.
 * - Paper brand (#1926): 「Hoko Paper Trading」 in the head (title,
 *   icons, manifest — set by the boot hook), the top-left product switcher
 *   and the ways back to the live terminal (dashboard card, login line);
 *   the plain strings and marks are lib/product-brand.ts.
 * - Perps only, nothing that needs a live account: the top nav keeps
 *   工作台 / 合约 / 资产 (`navPaths`), the dashboard drops the option ideas
 *   and the live-onboarding checklist.
 * - Paper additions: the ensure gate, the banner, the wallet summary on
 *   the assets page and the dashboard (the per-account totals would count
 *   the shared wallet twice), the assets page's analysis tab and the
 *   review's 「重置平仓」 label (#1902). The live host's only additions are the
 *   paper entry on the perps venue row and, for the in-page switch
 *   allowlist (#2352), the product switcher in place of the logo link.
 */
export interface HostSurface {
  paper: boolean;
  /** Real-key binding entry points (connection pill, settings row) */
  binding: boolean;
  /** Web push subscription and Telegram binding cards */
  pushChannels: boolean;
  /** Route paths that redirect to /perps on this host */
  hiddenPaths: ReadonlySet<string>;
  /**
   * The only nav entries (top bar, bottom tabs, clothesline) this host
   * offers, by path; null = every entry not in `hiddenPaths`. An allowlist
   * on paper, so a nav item added to the live terminal later doesn't show
   * up there by default (shell-nav.ts)
   */
  navPaths: ReadonlySet<string> | null;
  /**
   * The backend trades perps only: the dashboard leaves out option ideas
   * and points its "open a trade" link at /perps
   */
  perpsOnly: boolean;
  /**
   * The dashboard's onboarding checklist (bind a live key, set up TP/SL,
   * first live trade); counted on live accounts only, so meaningless where
   * there are none
   */
  onboardingTasks: boolean;
  /**
   * The top bar's top-left: live = the logo link, or the product switcher
   * for the in-page switch allowlist (#2352); paper = the product switcher
   */
  TopLeftBrand: ComponentType;
  /** Card above the dashboard; null = none */
  DashboardTop: ComponentType | null;
  /** Line under the login button; null = none */
  LoginFooter: ComponentType | null;
  /**
   * The notification settings' category rows as this host offers them
   * (the live host: as defined in lib/notifications.ts)
   */
  notificationRows: (
    rows: readonly NotificationChannelSetting[],
  ) => readonly NotificationChannelSetting[];
  /** Edition routes; on the paper host each redirects to /perps */
  editionRoutes: WebEdition['EDITION_ROUTES'];
  editionPublicRoutes: WebEdition['EDITION_PUBLIC_ROUTES'];
  editionDesktopNav: WebEdition['EDITION_DESKTOP_NAV'];
  editionSettingsEntries: WebEdition['EDITION_SETTINGS_ENTRIES'];
  bootEdition: WebEdition['bootEdition'];
  EditionMounts: WebEdition['EditionMounts'];
  /**
   * The settings page's account deletion (#2333); null = no entry. Live
   * host: the edition's (null in the public edition); paper host: null —
   * it has its own database and wallets, not covered yet
   */
  accountDeletion: WebEdition['ACCOUNT_DELETION'];
  /** Wraps the signed-in shell; null = render children directly */
  BootGate: ComponentType<{ children: ReactNode }> | null;
  /** Strip under the top bar on every page; null = none */
  Banner: ComponentType | null;
  /** Replaces the assets page's cross-account total cards; null = keep */
  AssetsSummary: ComponentType | null;
  /** Extra tab at the end of the assets page's tab row; null = none */
  AssetsExtraTab: {
    key: string;
    label: () => string;
    Component: ComponentType;
  } | null;
  /**
   * Hook: times of the resets this account went through, for the review
   * tab's 「重置平仓」 rows (lib/paper-reset-close.ts). A hook on both hosts
   * (the live one returns a constant empty list without fetching) so the
   * review calls it unconditionally
   */
  useResetBoundaries: () => readonly number[];
  /**
   * Replaces the total equity inside the dashboard's account overview (no
   * card chrome); null = keep
   */
  DashboardEquity: ComponentType | null;
  /**
   * Replaces the dashboard's exchange accounts card (same slot, beside the
   * orders & alerts card); null = keep
   */
  DashboardWallet: ComponentType<{ className?: string }> | null;
  /**
   * Extra control at the end of the perps venue row; null = none. On the
   * live host it may still render nothing (no switch access, entry off)
   */
  PerpsVenueExtra: ComponentType<{
    exchange: ExchangeId | undefined;
    symbol: string;
  }> | null;
}

/**
 * The binding flow and everything that only makes sense with a real
 * exchange account behind it
 */
export const PAPER_HIDDEN_PATHS = [
  '/api-binding',
  '/exchange-api',
  '/register/:exchange',
  '/deposit',
  // Options are on paper since epic #1997 (buyer-only, coin-margined, OKX /
  // Deribit feeds): their pages and nav entries stay
  // Copy trading follows real accounts; nothing to follow with virtual
  // funds (#1926)
  '/copy-trading',
] as const;

/**
 * The paper host's whole nav (#1926): 工作台 / 期权 (epic #1997) / 合约 /
 * 资产, plus the bottom tab bar's 账户 — on a phone it is the only way to
 * settings (theme, language, notification settings, log out), not a
 * product module
 */
export const PAPER_NAV_PATHS = [
  '/',
  // The multi-chart 「行情」 page: open to everyone on paper
  // (lib/markets/access)
  '/markets',
  '/options',
  '/perps',
  '/assets',
  '/settings',
] as const;

type EditionPart = Pick<
  WebEdition,
  | 'EDITION_ROUTES'
  | 'EDITION_PUBLIC_ROUTES'
  | 'EDITION_DESKTOP_NAV'
  | 'EDITION_SETTINGS_ENTRIES'
  | 'bootEdition'
  | 'EditionMounts'
  | 'ACCOUNT_DELETION'
>;

const ACTIVE_EDITION: EditionPart = {
  ACCOUNT_DELETION,
  EDITION_ROUTES,
  EDITION_PUBLIC_ROUTES,
  EDITION_DESKTOP_NAV,
  EDITION_SETTINGS_ENTRIES,
  bootEdition,
  EditionMounts,
};

const TO_PERPS = <Navigate to='/perps' replace />;

/**
 * `data-paper-host` marks the paper *surface* (index.css adds the banner's
 * height to the top bar's), so it is set in paper mode on either host; the
 * name predates the in-page switch. `installIdentity` = the head fields a
 * browser installs from (lib/host-document.ts): only the paper host's
 */
function bootPaperDocument(installIdentity: boolean): void {
  document.documentElement.setAttribute('data-paper-host', '');
  applyPaperDocument(document, {
    title: t('paper-document-title'),
    shortName: PAPER_SHORT_NAME,
    lang: currentLang(),
    installIdentity,
  });
}

const bootPaperHostDocument = () => bootPaperDocument(true);
const bootSwitchedPaperDocument = () => bootPaperDocument(false);

/**
 * Pure in `paper`, the edition, the paper-entry switch and `paperHost` so
 * tests can build every combination in one process (the mode, the host and
 * `PAPER_ENTRY_ENABLED` are fixed at module evaluation).
 *
 * `paper` is the trading mode (epic #2346): a live host switched to paper
 * gets the whole paper surface — banner, wallet, hidden binding pages, the
 * paper boot gate — because what it trades against is the paper api, and
 * a live-looking shell over paper orders (or the reverse) is the mistake
 * the switch must never allow. `paperHost` (defaults to `paper`: the paper
 * host is always paper mode) only decides whether boot rewrites the
 * install identity in `<head>`, which belongs to the origin
 */
export function hostSurface(
  paper: boolean,
  edition: EditionPart = ACTIVE_EDITION,
  paperEntry: boolean = PAPER_ENTRY_ENABLED,
  paperHost: boolean = paper,
): HostSurface {
  if (!paper) {
    return {
      paper,
      binding: true,
      pushChannels: true,
      hiddenPaths: new Set(),
      navPaths: null,
      perpsOnly: false,
      onboardingTasks: true,
      // The plain logo link unless this user may switch in place (#2352)
      TopLeftBrand: LiveTopLeftBrand,
      DashboardTop: null,
      LoginFooter: null,
      notificationRows: (rows) => rows,
      editionRoutes: edition.EDITION_ROUTES,
      editionPublicRoutes: edition.EDITION_PUBLIC_ROUTES,
      editionDesktopNav: edition.EDITION_DESKTOP_NAV,
      editionSettingsEntries: edition.EDITION_SETTINGS_ENTRIES,
      bootEdition: edition.bootEdition,
      EditionMounts: edition.EditionMounts,
      accountDeletion: edition.ACCOUNT_DELETION,
      BootGate: null,
      Banner: null,
      AssetsSummary: null,
      AssetsExtraTab: null,
      useResetBoundaries: useNoResetBoundaries,
      DashboardEquity: null,
      DashboardWallet: null,
      // The in-page switch for its allowlist (#2352); for everyone else the
      // cross-origin link, behind VITE_PAPER_ENTRY until the paper server is
      // up (lib/paper-mode.ts) — off, the row renders nothing extra
      PerpsVenueExtra: paperEntry ? PaperEntryWithLink : PaperEntrySwitchOnly,
    };
  }
  return {
    paper,
    binding: false,
    pushChannels: false,
    hiddenPaths: new Set([
      ...PAPER_HIDDEN_PATHS,
      ...edition.EDITION_ROUTES.map((r) => r.path),
    ]),
    navPaths: new Set(PAPER_NAV_PATHS),
    // Options trade on paper since epic #1997
    perpsOnly: false,
    onboardingTasks: false,
    TopLeftBrand: PaperProductSwitcher,
    DashboardTop: PaperLiveCta,
    LoginFooter: PaperLoginLiveHint,
    notificationRows: paperNotificationRows,
    // Kept mounted (as redirects) rather than dropped: a dropped path would
    // render an empty page instead of landing somewhere useful
    editionRoutes: edition.EDITION_ROUTES.map((r) => ({
      path: r.path,
      element: TO_PERPS,
    })),
    editionPublicRoutes: [],
    editionDesktopNav: [],
    editionSettingsEntries: [],
    // Not the edition's boot hook (its URL params belong to hosted pages the
    // paper api doesn't serve); instead mark the document so index.css adds
    // the banner's height to the top bar's (--desktop-topbar-h), and put the
    // paper brand in the head (lib/host-document.ts). On a live host switched
    // to paper the edition's boot hook is skipped too: its URL params feed
    // mounts this surface drops (EditionMounts is null)
    bootEdition: paperHost ? bootPaperHostDocument : bootSwitchedPaperDocument,
    EditionMounts: null,
    accountDeletion: null,
    BootGate: PaperEnsureGate,
    Banner: PaperBanner,
    AssetsSummary: PaperWalletSummary,
    AssetsExtraTab: {
      key: 'paper-analytics',
      label: () => t('paper-analytics-tab'),
      Component: PaperAnalyticsTab,
    },
    useResetBoundaries: usePaperResetBoundaries,
    DashboardEquity: PaperEquityBlock,
    DashboardWallet: PaperWalletCard,
    PerpsVenueExtra: null,
  };
}

export const HOST: HostSurface = hostSurface(
  IS_PAPER_MODE,
  ACTIVE_EDITION,
  PAPER_ENTRY_ENABLED,
  IS_PAPER_HOST,
);

/**
 * The paper host's notification rows (#1926): `account` (API key invalid /
 * IP not allowlisted) goes — paper accounts have no key and no IP
 * allowlist, so it can never be sent there. `expiry` keeps its live label:
 * since epic #1997 paper positions include options, so both halves of it
 * (option expiry and the order-lifetime cancellation) happen on paper too.
 */
export function paperNotificationRows(
  rows: readonly NotificationChannelSetting[],
): readonly NotificationChannelSetting[] {
  return rows.filter((r) => r.id !== 'account');
}

/** Nav entries this host offers (top bar, bottom tabs, clothesline) */
export function hostNavFilter(
  host: HostSurface = HOST,
): (item: { to: string }) => boolean {
  return (item) =>
    !host.hiddenPaths.has(item.to) &&
    (host.navPaths === null || host.navPaths.has(item.to));
}

/**
 * A route's element on this host: the page, or a redirect to /perps when
 * the host hides that path
 */
export function hostRouteElement(
  path: string,
  element: ReactNode,
  host: HostSurface = HOST,
): ReactNode {
  return host.hiddenPaths.has(path) ? TO_PERPS : element;
}
