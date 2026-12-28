import { isStandalone } from '@/lib/notifications';
import {
  canOpenBrowserWindow,
  desktopLayoutWindow,
  isNativePlatform,
} from '@/platform';
import type { LayoutHub } from './layout-hub';
import { layoutOfSearch, soloLayoutSearch } from './layout-names';
import { MARKETS_PATH } from './nav';
import type { WindowBounds } from './window-restore';

/**
 * Opening a 「行情」 layout in a window of its own (#2492): an app window in
 * the desktop app (main opens it, or brings forward the one that has the
 * layout), a popup window in a browser
 */

export type LayoutWindowResult =
  | 'opened'
  /** Another window has it; a second one could only look at it */
  | 'in-use'
  /** No window showed up: most likely the browser refused the popup */
  | 'blocked'
  /** The desktop app refused: too many windows open */
  | 'failed';

/** False where there is no second window to be had: the entry is hidden */
export function canOpenLayoutWindow(): boolean {
  return isNativePlatform()
    ? desktopLayoutWindow() !== undefined
    : canOpenBrowserWindow();
}

/**
 * A layout open in another window can be brought forward: the desktop app's
 * shell does it. A browser can't: opened with `noopener` (see
 * `openLayoutWindow`) the window is out of reach, and a page may not raise
 * itself without a click in it
 */
export function canFocusLayoutWindow(): boolean {
  return desktopLayoutWindow() !== undefined;
}

/** A window that hasn't claimed its layout by now isn't coming */
export const WINDOW_SEEN_MS = 10_000;

const HERE_CHANNEL = 'hoko-markets-window';
const hereChannel = () =>
  typeof BroadcastChannel === 'undefined'
    ? null
    : new BroadcastChannel(HERE_CHANNEL);

/**
 * A window opened on a layout reports in as soon as its page runs. Its claim
 * on the layout comes only with the chart, which loads slowly on a cold
 * cache and not at all in a window too narrow for it: the window was open
 * all the same, and "your browser may have blocked it" was wrong
 */
export function reportLayoutWindow(search: URLSearchParams): void {
  const layout = layoutOfSearch(search);
  if (layout === undefined || layout === 'invalid') return;
  const channel = hereChannel();
  channel?.postMessage({ layout });
  channel?.close();
}

/**
 * Layouts whose window was just asked for: until it claims its layout, or
 * for `WINDOW_SEEN_MS` if it never does, `inUse` doesn't tell about it
 */
const opening = new Set<string | null>();

const later = (fn: () => void, ms: number) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

/**
 * Whether a window reports in on the layout, or claims it, in time.
 * `onSettled`: it claimed the layout, or the time is up
 */
function appeared(
  id: string | null,
  hub: Pick<LayoutHub, 'watchInUse'>,
  schedule: typeof later,
  onSettled: () => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    let stop = () => {};
    const channel = hereChannel();
    const done = (seen: boolean) => {
      cancel();
      stop();
      channel?.close();
      onSettled();
      resolve(seen);
    };
    const cancel = schedule(() => done(false), WINDOW_SEEN_MS);
    if (channel) {
      channel.onmessage = (e: MessageEvent) => {
        if ((e.data as { layout?: unknown })?.layout === id) resolve(true);
      };
    }
    stop = hub.watchInUse((used) => {
      if (used.has(id)) done(true);
    });
  });
}

/**
 * Asks the browser for a layout's window, at `bounds` if it is one coming
 * back (window-restore.ts).
 *
 * With a size it is a popup rather than a tab. From an installed app's
 * window Chromium then makes it a window of that app, without the browser's
 * tabs (chrome/browser/ui/navigator/browser_navigator.cc, `kNewPopup`).
 *
 * `noopener` although `open` then returns null, blocked or not: a window
 * that can reach its opener shares its main thread, so two windows of six
 * charts would slow each other down, and more charts at once is what the
 * second window is for. Whether it opened shows by what it reports
 */
export function openPopup(id: string | null, bounds?: WindowBounds): void {
  const width = Math.max(1024, bounds?.w ?? window.innerWidth);
  const height = Math.max(600, bounds?.h ?? window.innerHeight);
  const at = bounds ? `,left=${bounds.x},top=${bounds.y}` : '';
  window.open(
    `${MARKETS_PATH}?${soloLayoutSearch(id, isStandalone())}`,
    '_blank',
    `noopener,popup,width=${width},height=${height}${at}`,
  );
}

/**
 * Call it straight from the click: browsers let a page open a window only
 * then, hence `inUse` handed in rather than asked for here
 */
export async function openLayoutWindow(
  /** null = the default one */
  id: string | null,
  /** Another window of this browser is saving it */
  inUse: boolean,
  hub: Pick<LayoutHub, 'watchInUse'>,
  schedule = later,
): Promise<LayoutWindowResult> {
  const desktop = desktopLayoutWindow();
  if (desktop) {
    // `inUse` or not: the app knows all its windows, so it can bring that
    // one forward, the main window included when it is hidden
    try {
      await desktop(id);
      return 'opened';
    } catch {
      return 'failed';
    }
  }
  // The new page claims the layout (what `inUse` goes by) only once it has
  // loaded: a second click before that must not open it twice
  if (inUse || opening.has(id)) return 'in-use';
  openPopup(id);
  // Without Web Locks there are no claims to see (layout-hub.ts)
  if (!(navigator as { locks?: LockManager }).locks) return 'opened';
  opening.add(id);
  const seen = await appeared(id, hub, schedule, () => opening.delete(id));
  return seen ? 'opened' : 'blocked';
}
