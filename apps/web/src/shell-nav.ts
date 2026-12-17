import {
  ArrowDownUp,
  CandlestickChart,
  Grid2x2,
  LayoutGrid,
  User,
  Wallet,
} from 'lucide-react';
import { HOST, type HostSurface, hostNavFilter } from '@/host-edition';
import { t } from '@/i18n';
import { MARKETS_PATH } from '@/lib/markets/nav';

/**
 * The shell's nav tables (desktop top bar + clothesline, mobile bottom
 * tabs), per host. Out of App.tsx so a test can build both hosts' tables
 * without rendering the app (#1926); App.tsx evaluates them once for
 * `HOST`.
 *
 * They only need evaluating once at module load: switching language does a
 * full page reload (see i18n/index.ts), and after the reload these are
 * recomputed in the new language.
 *
 * The desktop top bar used to read "期权 Options", Chinese and English side
 * by side (an English gloss on jargon in the Chinese UI); the English is now
 * gone: the Chinese UI prints only Chinese, the same entries as the mobile
 * bottom tabs.
 */
export function desktopNav(host: HostSurface = HOST) {
  return [
    { to: '/', label: t('shell-dashboard'), end: true, icon: LayoutGrid },
    // The multi-chart page (pages/markets.tsx): desktop only (no bottom
    // tab), and shown per user / screen by the top bar
    // (lib/markets/nav.ts useMarketsNavShown)
    { to: MARKETS_PATH, label: t('markets-nav'), end: true, icon: Grid2x2 },
    {
      to: '/options',
      label: t('shell-options'),
      end: false,
      icon: CandlestickChart,
    },
    // "合约" is Contract in the order table column header but Perps here; a
    // msgctxt prefix tells them apart
    {
      to: '/perps',
      label: t('shell-nav-perps'),
      end: true,
      icon: ArrowDownUp,
    },
    { to: '/assets', label: t('shell-assets'), end: true, icon: Wallet },
    // { to: '/copy-trading', label: '跟单', end: true },
    // Nav items from the edition seam go last (empty in the open-source
    // edition and on the paper host, see host-edition.tsx)
    ...host.editionDesktopNav,
    // Entries whose route this host redirects away (the paper host has no
    // options), or that it doesn't offer at all (the paper host's nav is an
    // allowlist), aren't shown (host-edition.tsx)
  ].filter(hostNavFilter(host));
}

export function mobileTabs(host: HostSurface = HOST) {
  return [
    { to: '/', label: t('shell-dashboard'), icon: LayoutGrid, end: true },
    {
      to: '/options',
      label: t('shell-options'),
      icon: CandlestickChart,
      end: false,
    },
    // "合约" is Contract in the order table column header but Perps here; a
    // msgctxt prefix tells them apart
    {
      to: '/perps',
      label: t('shell-nav-perps'),
      icon: ArrowDownUp,
      end: true,
    },
    { to: '/assets', label: t('shell-assets'), icon: Wallet, end: true },
    // { to: '/copy-trading', label: '跟单', icon: Copy, end: true },
    { to: '/settings', label: t('shell-account'), icon: User, end: false },
  ].filter(hostNavFilter(host));
}
