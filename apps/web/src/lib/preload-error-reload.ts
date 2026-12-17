/**
 * Reload once automatically when a dynamic import fails (#1116).
 *
 * After a release, old pages not controlled by the Service Worker (first
 * visit before the SW installed, browsers without SW support) still have
 * entries pointing to chunks with the previous version's hashes; navigating
 * to a page not loaded yet requests a chunk that no longer exists on the
 * server, `import()` fails, and the lazy route falls into ErrorBoundary's
 * blank page. One reload fetches the new index.html pointing to new chunks,
 * so auto-reloading is right on this path; SW-controlled pages fetch old
 * chunks from the precache and never get here.
 *
 * Vite's preload wrapper (`__vitePreload`) dispatches `vite:preloadError` when
 * either dependency preloading or the module itself fails to load; after
 * `preventDefault()` it no longer throws but resolves `import()` with
 * undefined — the repo's lazy imports are all written as
 * `import(…).then((m) => ({ default: m.X }))`, so reading `m.X` still throws
 * and ErrorBoundary still receives it once. So during the reload
 * `isReloadingForStaleChunk()` tells it: don't report, don't draw the blank
 * page, the page is about to go away.
 *
 * Loop guard: at most one auto-reload per tab within 10 seconds (the
 * timestamp lives in sessionStorage, which survives the reload). Still
 * failing after the reload means it isn't "an old page wanting an old chunk"
 * — the chunk is truly missing (release not fully uploaded), the network is
 * down, or it's blocked — so no more intercepting; the error is thrown to
 * ErrorBoundary as usual: report + manual reload button. If sessionStorage
 * can't be read/written (private mode, disabled), don't auto-reload either: a
 * reload that can't stop a loop is worse than a blank page.
 */

const STORAGE_KEY = 'hoko:preload-error-reload-at';
export const PRELOAD_RELOAD_WINDOW_MS = 10_000;

let reloading = false;

/**
 * No reload if the last auto-reload was within `windowMs`; reload when there's
 * no record (or the record is unreadable)
 */
export function shouldReloadOnPreloadError(
  lastReloadAt: number | null,
  now: number,
  windowMs: number = PRELOAD_RELOAD_WINDOW_MS,
): boolean {
  if (lastReloadAt === null || !Number.isFinite(lastReloadAt)) return true;
  // A clock set backwards (now < last) also counts as the window having
  // passed: better to reload once more than leave the user stuck on a blank
  // page forever
  return now - lastReloadAt > windowMs || now < lastReloadAt;
}

/** Already decided to reload for a stale chunk; the page is about to leave */
export function isReloadingForStaleChunk(): boolean {
  return reloading;
}

interface PreloadReloadDeps {
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  now: () => number;
  reload: () => void;
}

/**
 * Handle one `vite:preloadError`. If deciding to reload, preventDefault and
 * return true; otherwise leave the event alone and let Vite throw the error
 * as usual. Split out so it can be tested without a browser.
 */
export function handlePreloadError(
  event: Pick<Event, 'preventDefault'>,
  deps: PreloadReloadDeps,
): boolean {
  if (reloading) {
    // Other chunks failing concurrently in the same round: a reload is already
    // on its way, swallow them too
    event.preventDefault();
    return true;
  }
  const now = deps.now();
  try {
    const raw = deps.storage.getItem(STORAGE_KEY);
    if (!shouldReloadOnPreloadError(raw === null ? null : Number(raw), now)) {
      return false;
    }
    deps.storage.setItem(STORAGE_KEY, String(now));
  } catch {
    return false;
  }
  reloading = true;
  event.preventDefault();
  console.warn(
    '[preload] 动态 import 失败，按旧页面要旧 chunk 处理，自动重载一次',
  );
  deps.reload();
  return true;
}

/** For tests: reset the module's "reloading" state */
export function resetPreloadReloadStateForTest(): void {
  reloading = false;
}

/** Install once in main.tsx, before rendering */
export function installPreloadErrorReload(): void {
  window.addEventListener('vite:preloadError', (event) => {
    let storage: Storage;
    try {
      storage = window.sessionStorage;
    } catch {
      return;
    }
    handlePreloadError(event, {
      storage,
      now: Date.now,
      reload: () => window.location.reload(),
    });
  });
}
