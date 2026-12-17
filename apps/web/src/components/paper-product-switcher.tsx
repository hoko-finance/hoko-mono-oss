import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@hoko/ui';
import { Check, ChevronDown, ExternalLink } from 'lucide-react';
import { Link, NavLink } from 'react-router-dom';
import { t } from '@/i18n';
import {
  CAN_SWITCH_TRADE_MODE,
  LIVE_ORIGIN,
  MISSING_SERVICE,
  type MissingService,
  PAPER_ORIGIN,
  perpsUrl,
  type TradeMode,
} from '@/lib/paper-mode';
import {
  type SwitchEntry,
  switchTradeModeHere,
  useSwitchEntry,
} from '@/lib/paper-switch/entries';
import { usePerpExchange } from '@/lib/perp-orders';
import { usePerpSymbolBridge } from '@/lib/perp-symbol-bridge';
import { BRAND, PAPER_ICON, type ProductBrand } from '@/lib/product-brand';

/**
 * Top-left product switcher (#1926): the logo and name open a menu —
 * Hoko Terminal and Hoko Paper Trading, the current one checked.
 *
 * - Paper host / paper-only build: picking Terminal is a link to the live
 *   origin, as it always was (`inPage` false).
 * - Live host (#2352): picking the other product switches this page in
 *   place (`switchTradeMode`) — shown in paper mode always, in live mode to
 *   the switch allowlist only (`LiveTopLeftBrand`; everyone else keeps the
 *   plain logo link).
 *
 * The other product's item carries the venue and the contract open on the
 * perps page, like the banner's 「回实盘」, so the hop lands on the same
 * market. Same tab, for the reason in paper-entry-button.tsx: two
 * near-identical terminals in two tabs is how a practice order gets placed
 * for real. The top bar is on every screen size, so this is also how a
 * phone switches.
 *
 * - Self-hosted with one backend (#2375, `missing`): only paper started →
 *   Terminal opens Hoko's hosted terminal in a new window (see
 *   `productSwitcherItems`); only live started → the paper item is shown
 *   disabled with the note that its service isn't running.
 */
export function ProductSwitcher({
  brand,
  inPage,
  missing = MISSING_SERVICE,
}: {
  brand: ProductBrand;
  inPage: boolean;
  missing?: MissingService;
}) {
  const exchange = usePerpExchange();
  const symbol = usePerpSymbolBridge((b) => b.symbol) ?? undefined;
  const target = { exchange, symbol };
  const items = productSwitcherItems(brand, target, inPage, missing);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type='button'
          aria-label={t('paper-switcher-label')}
          className='flex items-center gap-2 py-2.5'
        >
          <img src={brand.logo} alt='' className='size-5.5 rounded-[5px]' />
          <span className='font-bold tracking-[0.04em]'>{brand.name}</span>
          <ChevronDown size={14} className='shrink-0 text-muted-foreground' />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='start' className='min-w-60'>
        {items.map((item) => {
          const body = (
            <>
              <img
                src={item.logo}
                alt=''
                className='mt-0.5 size-5 rounded-sm'
              />
              <span className='flex min-w-0 flex-1 flex-col'>
                <span className='font-semibold'>{item.name}</span>
                <span className='text-[11px] text-muted-foreground'>
                  {item.desc}
                </span>
              </span>
              {item.current ? (
                <Check size={14} className='mt-0.5 shrink-0 text-primary' />
              ) : null}
              {item.external ? (
                <ExternalLink
                  size={13}
                  aria-hidden
                  className='mt-0.5 shrink-0 text-muted-foreground'
                />
              ) : null}
            </>
          );
          const cls = 'flex items-start gap-2.5';
          const { switchTo } = item;
          if (item.disabled) {
            // Radix's disabled item: not focusable or selectable, dimmed by
            // the primitive's data-disabled style; the note is its desc
            return (
              <DropdownMenuItem
                key={item.key}
                disabled
                data-unavailable=''
                className={cls}
              >
                {body}
              </DropdownMenuItem>
            );
          }
          if (switchTo) {
            return (
              <DropdownMenuItem
                key={item.key}
                data-switch-to={switchTo}
                className={cls}
                onSelect={() => switchTradeModeHere(switchTo, target)}
              >
                {body}
              </DropdownMenuItem>
            );
          }
          return (
            <DropdownMenuItem key={item.key} asChild>
              {/* The other product on another origin: a plain link. The
                  current one goes home within the app, as the live logo
                  link does */}
              {item.current ? (
                <Link to={item.href ?? '/'} aria-current='true' className={cls}>
                  {body}
                </Link>
              ) : (
                <a {...otherProductLinkProps(item)} className={cls}>
                  {body}
                </a>
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Paper mode's `TopLeftBrand` (host-edition.tsx): the paper host links to
 * the live origin; a live host switched to paper switches back in place; a
 * self-hosted paper-only start opens the hosted terminal (#2375)
 */
export function PaperProductSwitcher({
  brand = BRAND,
  inPage = CAN_SWITCH_TRADE_MODE,
  missing,
}: {
  brand?: ProductBrand;
  inPage?: boolean;
  missing?: MissingService;
}) {
  return <ProductSwitcher brand={brand} inPage={inPage} missing={missing} />;
}

/**
 * Live mode's `TopLeftBrand`: the switcher for the switch allowlist, the
 * plain logo link for everyone else — including while the allowlist answer
 * loads, so a user without access never sees the menu flash in. A
 * self-hosted live-only start (#2375) gets the menu with paper disabled.
 * `entry` / `missing` override the page's answers (tests)
 */
export function LiveTopLeftBrand({
  entry,
  missing,
}: {
  entry?: SwitchEntry;
  missing?: MissingService;
} = {}) {
  const pageEntry = useSwitchEntry();
  const resolved = entry ?? pageEntry;
  if (resolved === 'in-page') return <ProductSwitcher brand={BRAND} inPage />;
  // Self-hosted, live only (#2375): the menu, with paper shown as not
  // started rather than missing
  if (resolved === 'unavailable') {
    return <ProductSwitcher brand={BRAND} inPage={false} missing={missing} />;
  }
  return <LiveLogoLink />;
}

/** The live terminal's top-left logo link, exactly as it always was */
export function LiveLogoLink() {
  return (
    <NavLink to='/' className='flex items-center gap-2 py-2.5'>
      <img src='/logo.svg' alt='Hoko' className='size-5.5 rounded-[5px]' />
      <span className='font-bold tracking-[0.04em]'>Hoko Terminal</span>
    </NavLink>
  );
}

export interface ProductSwitcherItem {
  key: 'terminal' | 'paper';
  name: string;
  desc: string;
  logo: string;
  current: boolean;
  /** Where the item goes: home for the current one, the other origin when
   * not switching in place; undefined when it switches in place */
  href?: string;
  /** In-place switch to this mode (live host only) */
  switchTo?: TradeMode;
  /** `href` is another operator's site: open it in a new window (#2375) */
  external?: boolean;
  /** Shown but not selectable: its service isn't running here (#2375) */
  disabled?: boolean;
}

/**
 * The link attributes of the other product's item. Exported for the test:
 * the menu's portal doesn't mount under happy-dom. An external one opens a
 * new window; `noopener` keeps the hosted site from reaching back into this
 * page through `window.opener`, `noreferrer` doesn't tell it which
 * self-hosted address sent the user (the same pair as the status bar mark)
 */
export function otherProductLinkProps(item: ProductSwitcherItem): {
  href: string | undefined;
  target?: '_blank';
  rel?: string;
} {
  return item.external
    ? { href: item.href, target: '_blank', rel: 'noopener noreferrer' }
    : { href: item.href };
}

/**
 * The switcher's items, in order. Pure so a test can check names, links
 * and actions without opening the menu (Radix's portal doesn't mount under
 * happy-dom). `brand` is the current product; `missing` is the backend a
 * self-hosted copy didn't start (#2375).
 *
 * Only paper started: Terminal opens Hoko's hosted terminal (`LIVE_ORIGIN`,
 * its home rather than a market: that's another operator's site with its
 * own login, where this copy's venue and contract mean nothing yet) in a
 * new window, unlike the same-tab hops above — it isn't the other half of
 * this deployment, and leaving the practice copy open beside it is fine.
 * Only live started: paper is disabled with the note, and no link to the
 * hosted paper site, which isn't public
 */
export function productSwitcherItems(
  brand: ProductBrand,
  target: { exchange?: string; symbol?: string },
  inPage = false,
  missing?: MissingService,
): ProductSwitcherItem[] {
  const other = (mode: TradeMode, origin: string) =>
    inPage ? { switchTo: mode } : { href: perpsUrl(origin, target) };
  const terminalOther =
    missing === 'live'
      ? {
          href: LIVE_ORIGIN,
          external: true,
          desc: t('paper-services-open-hosted'),
        }
      : other('live', LIVE_ORIGIN);
  const paperOther =
    missing === 'paper'
      ? { disabled: true, desc: t('paper-services-paper-off') }
      : other('paper', PAPER_ORIGIN);
  return [
    {
      key: 'terminal',
      // The live product's own name, the same in every language
      name: 'Hoko Terminal',
      desc: t('paper-switcher-terminal-desc'),
      logo: '/logo.svg',
      current: !brand.paper,
      ...(brand.paper ? terminalOther : { href: '/' }),
    },
    {
      key: 'paper',
      name: brand.paper ? brand.name : t('paper-brand-name'),
      desc: t('paper-switcher-paper-desc'),
      logo: brand.paper ? brand.logo : PAPER_ICON.svg,
      current: brand.paper,
      ...(brand.paper ? { href: '/' } : paperOther),
    },
  ];
}
