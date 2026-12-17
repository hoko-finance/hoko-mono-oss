import { ActionHint } from '@/components/hint';
import { type MessageKey, t } from '@/i18n';
import { HOKO_SITE_URL } from '@/lib/legal';
import { BRAND, type ProductBrand } from '@/lib/product-brand';

/**
 * The hover line. Exported so the test can read it: Radix's tooltip portal
 * doesn't mount under happy-dom, so the open tooltip's text can't be queried
 */
export const STATUS_BAR_BRAND_TIP: MessageKey =
  'shell-powered-by-hoko-terminal';

/**
 * Product mark in the desktop status bar, right before the connection
 * status (#2351, epic #2346): with live and paper switchable in the same
 * page, the bottom edge says at a glance which product this is. The icon is
 * the mode's own (`brand.logo`: `/logo.svg` live, the paper icon in paper
 * mode — the same two the paper product switcher lists), so it follows an
 * in-place switch like the top-left does.
 *
 * Desktop only by construction: the status bar itself is `md:block`, and
 * small screens have the tab bar on that edge. So the target is the bar's
 * own h-5 row like its neighbours, not the 44px `tap-area` the touch-first
 * hints use — that would spill over the feed status next to it.
 *
 * A button calling `window.open` rather than an `<a target=_blank>`: the
 * same new-window behaviour, and the tests can check the exact features
 * string. `noopener` keeps the site from reaching back into the terminal
 * through `window.opener`; `noreferrer` doesn't tell it which page sent the
 * user. The URL is the `www.` origin for the Safari dock app reason in
 * lib/legal.ts. `brand` is a prop only so tests can render both modes.
 */
export function StatusBarBrand({ brand = BRAND }: { brand?: ProductBrand }) {
  return (
    <ActionHint side='top' text={t(STATUS_BAR_BRAND_TIP)}>
      <button
        type='button'
        aria-label={t('shell-open-hoko-website')}
        data-statusbar-brand={brand.paper ? 'paper' : 'live'}
        onClick={() =>
          window.open(HOKO_SITE_URL, '_blank', 'noopener,noreferrer')
        }
        className='flex h-5 items-center rounded px-1 transition-colors hover:bg-accent'
      >
        <img src={brand.logo} alt='' className='size-3.5 rounded-[3px]' />
      </button>
    </ActionHint>
  );
}
