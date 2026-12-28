import { perpSymbol } from '@hoko/schemas';
import { isStandalone } from '@/lib/notifications';
import { modeScopedKey } from '@/lib/paper-mode';
import { isDesktopMainWindow } from '@/platform';

/**
 * An installed web app opens again on the page, and the perps contract, it
 * was quit on (#2560), the desktop app's main window too (#2565): its shell
 * always loads `/`. A browser tab keeps its own address and has nothing to
 * do with it, nor have the desktop app's 「行情」 windows, which the shell
 * reopens itself.
 *
 * The manifest's `start_url` can't do this: it is fixed, and Safari's Dock
 * apps never read it again after installing. So the page is kept in
 * localStorage and taken up before the router reads the address.
 *
 * Written on every change of page, not on the way out: quitting Chromium
 * loses what `pagehide` writes (measured for #2554, markets/window-restore.ts).
 */

const PAGE_KEY = 'hoko-last-page:v1';
const SYMBOL_KEY = 'hoko-last-perp-symbol:v1';
/** In sessionStorage: this window has loaded the app before */
const LAUNCHED_KEY = 'hoko-launched';

/**
 * Pages worth coming back to. A list of what is, not of what isn't: one-off
 * pages (binding, sign-up redirects, authorization) must not be reopened,
 * and a page added later shouldn't be by accident. Only the path is kept;
 * 「行情」 finds its own layout again (use-markets-layouts.ts)
 */
const PAGES: ReadonlySet<string> = new Set([
  '/',
  '/options',
  '/options/pro',
  '/perps',
  '/assets',
  '/copy-trading',
  '/sl-tp-templates',
  '/markets',
  '/notifications',
  '/notifications/settings',
  '/settings',
]);

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface ResumeEnv {
  installed: boolean;
  store: Store | null;
  session: Store | null;
  /** The edition's own pages in the top navigation */
  extraPages?: readonly string[];
  /** Paper mode on the live host: the two modes share its storage */
  scoped?: boolean;
}

/** Reading the property itself throws when site data is blocked */
function storageOf(kind: 'localStorage' | 'sessionStorage'): Store | null {
  try {
    return typeof window === 'undefined' ? null : window[kind];
  } catch {
    return null;
  }
}

const browserEnv = (extraPages?: readonly string[]): ResumeEnv => ({
  installed: isStandalone() || isDesktopMainWindow(),
  store: storageOf('localStorage'),
  session: storageOf('sessionStorage'),
  extraPages,
});

function read(store: Store | null, key: string): string | null {
  try {
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(store: Store | null, key: string, value: string | null): void {
  try {
    if (value === null) store?.removeItem(key);
    else store?.setItem(key, value);
  } catch {
    // Quota / blocked storage: the app just opens on the dashboard
  }
}

const isPage = (path: string, extra: readonly string[] = []) =>
  PAGES.has(path) || extra.includes(path);

export function rememberPage(path: string, env: ResumeEnv): void {
  if (!env.installed || !isPage(path, env.extraPages)) return;
  write(env.store, modeScopedKey(PAGE_KEY, env.scoped), path);
}

/**
 * The page to open instead of the address the app was launched with; null =
 * stay. Only for a launch on the plain start address:
 *
 * - an address that says more (a notification, a Dock shortcut, a login
 *   coming back with its parameters) is where the user asked to go;
 * - a refresh of the dashboard stays there, whatever another window of the
 *   app was last on. Told by sessionStorage, which a refresh keeps and
 *   quitting doesn't;
 * - a window the app opened itself (⌘-click on a link) isn't a launch: it
 *   has the app as its referrer.
 */
export function pageToResume(
  address: Pick<Location, 'pathname' | 'search' | 'hash' | 'origin'>,
  referrer: string,
  env: ResumeEnv,
): string | null {
  if (!env.installed) return null;
  const launched = read(env.session, LAUNCHED_KEY) !== null;
  write(env.session, LAUNCHED_KEY, '1');
  if (launched) return null;
  if (address.pathname !== '/' || address.search || address.hash) return null;
  if (referrer === address.origin || referrer.startsWith(`${address.origin}/`))
    return null;
  const page = read(env.store, modeScopedKey(PAGE_KEY, env.scoped));
  return page !== null && page !== '/' && isPage(page, env.extraPages)
    ? page
    : null;
}

/** Before the first render: the router takes the address as it finds it */
export function resumeLastPage(extraPages: readonly string[]): void {
  const page = pageToResume(
    window.location,
    document.referrer,
    browserEnv(extraPages),
  );
  // Replaced, so that Back doesn't lead to a dashboard nobody opened
  if (page) window.history.replaceState(window.history.state, '', page);
}

export function rememberCurrentPage(
  path: string,
  extraPages: readonly string[],
): void {
  rememberPage(path, browserEnv(extraPages));
}

/**
 * The page crashed, maybe over its contract: open on neither again. An
 * installed app has no address bar to get away from it with
 */
export function forgetLastPage(env: ResumeEnv = browserEnv()): void {
  if (!env.installed) return;
  write(env.store, modeScopedKey(PAGE_KEY, env.scoped), null);
  write(env.store, modeScopedKey(SYMBOL_KEY, env.scoped), null);
}

/** The contract the perps page was last on; undefined = none remembered */
export function lastPerpSymbol(
  env: ResumeEnv = browserEnv(),
): string | undefined {
  if (!env.installed) return undefined;
  const stored = read(env.store, modeScopedKey(SYMBOL_KEY, env.scoped));
  return perpSymbol.safeParse(stored).data;
}

export function rememberPerpSymbol(
  symbol: string,
  env: ResumeEnv = browserEnv(),
): void {
  if (env.installed)
    write(env.store, modeScopedKey(SYMBOL_KEY, env.scoped), symbol);
}
