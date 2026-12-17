import Avatars from '@hoko/avatars';
import { cn, Popover, PopoverContent, PopoverTrigger } from '@hoko/ui';
import { useQueryClient } from '@tanstack/react-query';
import {
  BellRing,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  KeyRound,
  Languages,
  LogOut,
  Scale,
  Shield,
} from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiKeysSection } from '@/components/api-keys-section';
import { AppLockSection } from '@/components/app-lock';
import { ChartColorsRow } from '@/components/chart-colors-row';
import { ConnectedAppsSection } from '@/components/connected-apps-section';
import { DeleteAccountSection } from '@/components/delete-account-section';
import { DesktopAppSection } from '@/components/desktop-app-section';
import { MarketDataSection } from '@/components/market-data-section';
import { breadcrumbState } from '@/components/page-breadcrumb';
import { TimeZoneList } from '@/components/time-zone-list';
import { TradeModeRow } from '@/components/trade-mode-row';
import type { EditionSettingsEntry } from '@/edition-types';
import { HOST, type HostSurface } from '@/host-edition';
import {
  LANG_LABEL,
  LANGS,
  type Lang,
  type MessageKey,
  setLang,
  t,
  useLang,
} from '@/i18n';
import { useAuth } from '@/lib/auth';
import { useBoundExchangeCount } from '@/lib/exchange-accounts';
import { LEGAL_URLS } from '@/lib/legal';
import { useMarketsAccess } from '@/lib/markets/access';
import { IS_PAPER_ON_LIVE_HOST } from '@/lib/paper-mode';
import { timeZoneChoiceLabel } from '@/lib/time-zone-options';
import { useSetUserLanguage } from '@/lib/user-preferences';
import { useDisplayTimeZoneChoice } from '@/stores/display-prefs';

/**
 * "我的" (Me) / settings hub page: the entry behind the mobile bottom tab
 * "我的" (Me).
 * The design has no separate screen for it; it serves as the aggregate entry
 * to second-level pages (API binding, strategies, deposit, learning,
 * notifications…), with visuals following the Terminal Pro tokens.
 *
 * Entries with `mobileOnly` appear only on small screens: those pages already
 * have a top-level entry in the desktop top bar, so listing them here again
 * is redundant; but the mobile bottom tab bar has only four slots, and
 * without this page they'd have no entry at all.
 *
 * The entries from the edition seam (`EDITION_SETTINGS_ENTRIES`, #900; empty
 * in the open-source edition and on the paper host) are appended at the end.
 */
const ENTRIES: readonly EditionSettingsEntry[] = [
  // Not on the paper host: no real keys there (host-edition.tsx)
  ...(HOST.binding
    ? [
        {
          to: '/exchange-api',
          label: t('shell-exchange-api'),
          desc: t('shell-connect-disconnect-permission-checks'),
          icon: KeyRound,
        },
      ]
    : []),
  {
    to: '/sl-tp-templates',
    label: t('shell-tp-sl-strategies'),
    desc: t('shell-create-edit-set-default'),
    icon: Shield,
  },
  // {
  //   to: '/deposit',
  //   label: '法币入金',
  //   desc: '第三方通道，资金直达交易所',
  //   icon: Banknote,
  // },
  // {
  //   to: '/notifications',
  //   label: '通知中心与提醒设置',
  //   desc: '成交/止损/跟单异常/到期',
  //   icon: Bell,
  // },
  // {
  //   to: '/learn',
  //   label: '学习中心',
  //   desc: '小资金复利课程',
  //   icon: GraduationCap,
  // },
  {
    to: '/notifications/settings',
    label: t('shell-notification-settings'),
    // The paper host has neither push nor Telegram, only the in-app feed; a
    // live host switched to paper sets them in live mode (#2352)
    desc: HOST.pushChannels
      ? t('shell-push-permission-telegram-categories-quiet-hours')
      : IS_PAPER_ON_LIVE_HOST
        ? t('paper-notification-settings-live-only')
        : t('paper-notification-settings-desc'),
    icon: BellRing,
  },
  ...HOST.editionSettingsEntries,
];

export function SettingsPage() {
  const boundCount = useBoundExchangeCount();
  const { enabled, label, logout } = useAuth();
  const queryClient = useQueryClient();
  return (
    <section className='mx-auto max-w-180 px-4 py-6 md:px-6'>
      <div className='mb-5 flex items-center gap-3'>
        <div className='flex size-12 items-center justify-center rounded-full bg-secondary'>
          <Avatars style='shape' value={label ?? ''} />
        </div>
        <div className='min-w-0'>
          {/* Identity comes from the login state (email / third-party
              account), no longer a hard-coded name */}
          <div className='truncate font-semibold text-lg'>
            {label ?? t('shell-not-signed')}
          </div>
          {/* Not on the paper host (#1926): its accounts aren't connected
              exchanges, the same reason the top bar's pill is gone */}
          {HOST.binding && (
            <div className='text-muted-foreground text-xs'>
              {boundCount > 0
                ? t('shell-connected-exchanges-count', { count: boundCount })
                : t('shell-no-exchange-api-connected-yet')}
            </div>
          )}
        </div>
      </div>
      <div className='overflow-hidden rounded-xl border border-input bg-card'>
        {ENTRIES.map((e, i) => (
          <Link
            key={e.to}
            to={e.to}
            // Declare the origin; child pages use it to show the "‹ 设置 / …"
            // (‹ Settings / …) path. Pages also reachable directly from the
            // desktop top bar use requireExplicitFrom to refuse a fabricated
            // path, see components/page-breadcrumb.tsx
            state={breadcrumbState({
              label: t('shell-settings'),
              to: '/settings',
            })}
            className={cn(
              'flex min-h-11 items-center gap-3 px-4 py-3.5 hover:bg-secondary/50',
              i > 0 && 'border-border border-t',
              // Hidden via a CSS breakpoint rather than filtering the array by
              // a JS media query: the breakpoint matches the rest of the site
              // (md), and it doesn't flash and then vanish on window resize
              e.mobileOnly && 'md:hidden',
            )}
          >
            <e.icon size={17} className='text-primary' />
            <div className='flex-1'>
              <div className='font-medium text-sm'>{e.label}</div>
              <div className='text-faint text-xs'>{e.desc}</div>
            </div>
            <ChevronRight size={15} className='text-faint' />
          </Link>
        ))}
        {/* Live / paper (#2352): only for the in-page switch allowlist, and
            always in a switched page so there's a way back */}
        <TradeModeRow />
        <ChartColorsRow />
        <TimeZoneRow />
        <LanguageRow />
        <LegalRow />
      </div>
      {/* Market data keys first (2026-12-15, user's call): they're the
          user's own vendor accounts, read before the keys they hand out */}
      {/* Desktop app only (#2338): tray price, global shortcut */}
      <DesktopAppSection />
      {/* iOS app only (#2341): Face ID / Touch ID lock */}
      <AppLockSection />
      <MarketDataKeys />
      {/* Its own card: a list that grows, not one more navigation row */}
      <ApiKeysSection />
      {/* The OAuth twin of the keys above (#2202): apps that connected
          through the consent page rather than a pasted key */}
      <ConnectedAppsSection />
      {/* Account deletion (#2333): hosted live terminal with real login
          only — the edition / host decide, and the dev bypass and
          AUTH_MODE=local (enabled false) have no login to delete */}
      {enabled && HOST.accountDeletion ? (
        <DeleteAccountSection Notice={HOST.accountDeletion.Notice} />
      ) : null}
      {enabled ? (
        // Small screens: its own full-width line (the terms links moved into
        // the Legal entry above, so nothing sits beside it anymore); wide
        // screens: still the unobtrusive small link at the bottom right
        <div className='mt-4 md:flex md:justify-end'>
          <button
            type='button'
            // Clear the cache, then log out: the old identity's account/order
            // data mustn't be left for the next person who logs in
            onClick={() => void logout().then(() => queryClient.clear())}
            className='flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-input bg-card text-destructive text-sm hover:bg-secondary/50 md:min-h-0 md:w-auto md:rounded-none md:border-0 md:bg-transparent md:px-1 md:text-xs md:hover:bg-transparent md:hover:brightness-115'
          >
            <LogOut size={15} className='md:size-3.5' />
            {t('shell-log-out')}
          </button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The user's own market-data keys (#2284): only where the 「行情」 page is
 * (the hosted allowlist, everyone on the paper host and every self-hoster;
 * paper since #2317). The access hook asks the server on the hosted live
 * terminal; the card waits for its yes rather than flashing in and out
 */
function MarketDataKeys() {
  return useMarketsAccess() === true ? <MarketDataSection /> : null;
}

/**
 * Display time zone (#1873, epic #1877). The same list and the same
 * account-level value as the status bar clock's menu (TimeZoneList); a pick
 * takes effect at once, no reload. Unlike the language row there's no
 * server-first ordering: nothing the server sends depends on it (quiet
 * hours pick it up through the notification preference sync, #1876).
 */
function TimeZoneRow() {
  const tz = useDisplayTimeZoneChoice();
  const [open, setOpen] = useState(false);
  return (
    <div className='flex min-h-11 items-center gap-3 border-border border-t px-4 py-3.5'>
      <Clock size={17} className='text-primary' />
      <div className='min-w-0 flex-1'>
        <div className='font-medium text-sm'>{t('shell-time-zone')}</div>
        <div className='text-faint text-xs'>{t('shell-time-zone-desc')}</div>
      </div>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type='button'
            className='inline-flex min-h-7 pointer-coarse:min-h-9 max-w-44 shrink-0 items-center gap-1 rounded-lg border border-input bg-background px-2.5 text-xs hover:text-foreground'
          >
            <span className='truncate'>{timeZoneChoiceLabel(tz)}</span>
            <ChevronDown size={13} className='shrink-0 text-faint' />
          </button>
        </PopoverTrigger>
        <PopoverContent align='end' collisionPadding={12} className='w-64 p-0'>
          <TimeZoneList onPicked={() => setOpen(false)} />
        </PopoverContent>
      </Popover>
    </div>
  );
}

/**
 * Language setting. One of the site's two switch points (the other is the
 * login page, where there's no account to write to yet).
 *
 * Unlike the entries above, it isn't navigation but an in-place change to an
 * **account-level** setting: write the server first, then switch locally;
 * the order can't be reversed. Pushes and Telegram are sent by the server in
 * the account's language; if local switched first and the server write
 * failed, the user would see an English UI with pushes still in Chinese, and
 * not know which one counts. If the write fails, nothing switches and the
 * error is shown.
 */
/**
 * The language row's line: it names push notifications, which the paper
 * host doesn't have (#1926) — there it says in-app notifications
 */
export function languageRowDesc(host: HostSurface = HOST): MessageKey {
  return host.pushChannels
    ? 'shell-used-interface-push-notifications'
    : 'paper-language-desc';
}

function LanguageRow() {
  const lang = useLang();
  const save = useSetUserLanguage();
  const choose = (next: Lang) => {
    if (next === lang || save.isPending) return;
    // Switch only after the server has settled: setLang reloads the page, so
    // doing it first would cut this request off
    save.mutate(next, { onSuccess: () => setLang(next) });
  };
  return (
    <div className='flex min-h-11 items-center gap-3 border-border border-t px-4 py-3.5'>
      <Languages size={17} className='text-primary' />
      <div className='flex-1'>
        <div className='font-medium text-sm'>{t('shell-language')}</div>
        <div className='text-faint text-xs'>
          {save.isError ? (
            <span className='text-destructive'>{save.error.message}</span>
          ) : (
            t(languageRowDesc())
          )}
        </div>
      </div>
      <div className='inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-input bg-background p-0.5'>
        {LANGS.map((l) => (
          <button
            key={l}
            type='button'
            aria-pressed={l === lang}
            disabled={save.isPending}
            onClick={() => choose(l)}
            className={cn(
              'min-h-7 pointer-coarse:min-h-9 rounded-[6px] px-2.5 text-xs transition-colors disabled:opacity-50',
              l === lang
                ? 'bg-secondary font-semibold text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {LANG_LABEL[l]}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Legal terms. The three documents used to sit flat in the footer, squeezed
 * into one line of small print on small screens (and competing with log out
 * for the same line); now they're folded into one expandable entry in the
 * list: one line by default, the three listed only when expanded.
 *
 * The texts are on the marketing site (see LEGAL_URLS in lib/legal.ts) and
 * always open in a new tab: the user may be in the middle of changing
 * something on the settings page and shouldn't have the current page
 * replaced by the terms.
 */
function LegalRow() {
  const [open, setOpen] = useState(false);
  const items = [
    { href: LEGAL_URLS.terms, label: t('shell-terms-service') },
    { href: LEGAL_URLS.disclaimer, label: t('shell-risk-disclaimer') },
    { href: LEGAL_URLS.privacy, label: t('shell-privacy-policy') },
  ];
  return (
    <div className='border-border border-t'>
      <button
        type='button'
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className='flex min-h-11 w-full items-center gap-3 px-4 py-3.5 text-left hover:bg-secondary/50'
      >
        <Scale size={17} className='text-primary' />
        <div className='flex-1'>
          <div className='font-medium text-sm'>{t('shell-legal')}</div>
          <div className='text-faint text-xs'>
            {t('shell-platform-terms-policies')}
          </div>
        </div>
        <ChevronRight
          size={15}
          className={cn('text-faint transition-transform', open && 'rotate-90')}
        />
      </button>
      {open ? (
        <div className='border-border border-t bg-secondary/30'>
          {items.map((it, i) => (
            <a
              key={it.href}
              href={it.href}
              target='_blank'
              rel='noreferrer noopener'
              className={cn(
                'flex min-h-11 items-center gap-1.5 py-3 pr-4 pl-10 text-muted-foreground text-sm hover:bg-secondary/50 hover:text-foreground',
                i > 0 && 'border-border border-t',
              )}
            >
              {it.label}
              <ExternalLink size={13} className='text-faint' />
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}
