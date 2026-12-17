import { useRegisterSW } from 'virtual:pwa-register/react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { currentLang } from '@/i18n';
import {
  SNOOZE_MS,
  settleSnooze,
  shouldPromptUpdate,
} from './pwa-update-policy';
import { publishUpdateState } from './pwa-update-state';

/**
 * Two PWA-shell concerns: version updates and install-to-home-screen.
 * Notification capabilities: see lib/notifications.ts.
 */

/**
 * Interval for background new-version checks. A trading terminal cares more
 * about "don't miss a fix"; once an hour isn't too often
 */
const UPDATE_CHECK_MS = 60 * 60 * 1000;

/**
 * Mirror the current language to the Service Worker.
 *
 * The SW has no localStorage, and when a push arrives the page is usually
 * closed, with no client to ask. The push body itself is rendered by the
 * server in the account language (packages/notifications); the SW only needs
 * its own fallback sentence when **parsing the body fails** — just that one
 * sentence needs to know the language. The Cache API is the only place both
 * sides can use without extra dependencies, so it's written on every visit.
 *
 * Failing to write (private mode, storage disabled) affects nothing: if the
 * SW can't read it, it uses the default language.
 */
const LANG_CACHE = 'hoko-meta';
const LANG_CACHE_KEY = '/__hoko_lang';

async function mirrorLangToServiceWorker(): Promise<void> {
  try {
    const cache = await caches.open(LANG_CACHE);
    await cache.put(LANG_CACHE_KEY, new Response(currentLang()));
  } catch {
    // Failing to store only affects "which language the fallback sentence uses
    // when the push body fails to parse"; not worth bothering the user
  }
}

export interface ServiceWorkerUpdate {
  /**
   * Time to prompt the user: a new version is in waiting, or the new version
   * already took over this page directly while the page still has the old
   * bundle (the latter: see pwa-update-policy's claimedByNewSw), and not in
   * the "稍后" (Later) snooze
   */
  needRefresh: boolean;
  /** First install finished, offline-ready (only for a one-time notice) */
  offlineReady: boolean;
  /** Apply the new version and reload the page */
  update: () => void;
  /**
   * Not updating this time; snooze 30 minutes (if the update lands meanwhile,
   * no more prompting)
   */
  dismiss: () => void;
}

/**
 * Register the Service Worker and expose the update state.
 *
 * registerType is prompt (see vite.config.ts): a new version doesn't reload
 * the page on its own initiative but hands the decision to the user — a
 * reload landing on a half-filled order form is the worst kind of "small
 * thing" in this product. The cost is that users may never click, so besides
 * the first load, the page asks the registry for a new version again every
 * time it becomes visible and every hour.
 *
 * "稍后" (Later) snoozes 30 minutes rather than closing permanently: the
 * library's needRefresh never flips back once true, so it isn't modified here;
 * instead it's combined with the snooze deadline into the exposed needRefresh
 * (modifying needRefresh would make it impossible to flip back when due,
 * short of reloading the page).
 *
 * The snooze lives only in this page load and is deliberately not persisted:
 * after the user hard-reloads / reopens the app, whether to prompt is decided
 * afresh purely by "is that new version still in registration.waiting" — the
 * timer disappears with the page, so there's no prompt popping up half an
 * hour after a reload.
 *
 * Besides the normal waiting path, controllerchange is watched too — a
 * hard-reloaded page isn't controlled by any SW, and a new version doesn't
 * stop in waiting after installing but takes over directly (see the comment
 * in onRegisteredSW below and pwa-update-policy's claimedByNewSw). Without
 * this path, hard-reloaded pages never get any update prompt again, with no
 * error at all.
 */
export function useServiceWorkerUpdate(): ServiceWorkerUpdate {
  /**
   * When the snooze is due, waiting must be rechecked, and the registration
   * isn't reachable outside the registration callback
   */
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  /** "稍后" (Later) snooze deadline (epoch ms); 0 means not snoozed */
  const [snoozedUntil, setSnoozedUntil] = useState(0);
  /**
   * This version's update was already installed during the snooze, so don't
   * prompt for it again (wait for the next version)
   */
  const [alreadyApplied, setAlreadyApplied] = useState(false);
  /**
   * The new version took over this page without going through waiting, and
   * the page still has the old bundle (only on hard-reloaded pages)
   */
  const [claimedByNewSw, setClaimedByNewSw] = useState(false);

  const {
    needRefresh: [needRefresh],
    offlineReady: [offlineReady, setOfflineReady],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW(_url, registration) {
      // The SW can't read localStorage; the fallback push copy's language can
      // only come from this mirror (see above)
      void mirrorLangToServiceWorker();
      if (!registration) return;
      registrationRef.current = registration;
      const check = () => {
        // Checking while the page is in the background helps no one and wastes
        // a request
        if (document.visibilityState !== 'visible') return;
        void registration.update();
      };
      // No unmount cleanup: the whole app registers the SW once, and these two
      // listeners share the page's lifetime and vanish when it closes. The
      // registration callback has nowhere to return a cleanup function anyway.
      setInterval(check, UPDATE_CHECK_MS);
      document.addEventListener('visibilitychange', check);

      // A hard reload (Cmd+Shift+R) navigation bypasses the SW, and from then
      // on the page isn't controlled by any SW: controller is null even though
      // registration.active holds the previous version. Such a page isn't a
      // controlled client of the old SW, so nothing holds the new version back
      // when it finishes installing — it skips waiting and goes straight to
      // activate + clientsClaim. The library's needRefresh hangs off the
      // waiting event and is never true on this path, so the page just keeps
      // running the old bundle without a sound.
      //
      // The only signal still observable for "the new version has taken over
      // this page" is controllerchange. The active != null condition above
      // excludes the first install: a first install also does clientsClaim →
      // controllerchange, but then the page **is** running the just-installed
      // version, and showing "有新版本" (new version available) would trick
      // the user into a reload on their very first app open. On first install
      // active is still empty.
      const uncontrolled =
        registration.active != null &&
        navigator.serviceWorker.controller == null;
      if (uncontrolled) {
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => setClaimedByNewSw(true),
          { once: true },
        );
      }
    },
    onNeedRefresh() {
      // An even newer version installed during the snooze: last round's
      // "already landed" conclusion is void, and when the snooze is due it
      // still prompts (for this new version)
      setAlreadyApplied(false);
    },
  });

  useEffect(() => {
    if (snoozedUntil === 0) return;
    const settle = () => {
      // The decision itself is in pwa-update-policy.ts, locked down by tests
      // there
      const outcome = settleSnooze({
        now: Date.now(),
        snoozedUntil,
        hasWaitingWorker: registrationRef.current?.waiting != null,
        claimedByNewSw,
      });
      if (outcome === 'pending') return;
      if (outcome === 'drop') setAlreadyApplied(true);
      setSnoozedUntil(0);
    };
    const timer = setTimeout(settle, Math.max(snoozedUntil - Date.now(), 0));
    // Timers in background tabs get throttled or even frozen (especially
    // noticeable when installed to the home screen and switched away);
    // re-settle on returning to the foreground, otherwise "30 minutes" drags
    // on without bound
    document.addEventListener('visibilitychange', settle);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', settle);
    };
  }, [snoozedUntil, claimedByNewSw]);

  const update = useCallback(() => {
    if (claimedByNewSw) {
      // There's no waiting to skip on this path — the new version has long
      // been active and controlling this page; all that's missing is the page
      // reloading itself to fetch new assets. Going through
      // updateServiceWorker would send a skipWaiting message to a nonexistent
      // waiting worker, and the button would do nothing.
      window.location.reload();
      return;
    }
    // true = have the waiting SW skipWaiting and reload the page after it
    // takes over
    void updateServiceWorker(true);
  }, [claimedByNewSw, updateServiceWorker]);

  const dismiss = useCallback(() => {
    setOfflineReady(false);
    setSnoozedUntil(Date.now() + SNOOZE_MS);
  }, [setOfflineReady]);

  const prompt = shouldPromptUpdate({
    needRefresh,
    claimedByNewSw,
    alreadyApplied,
    snoozedUntil,
  });
  // Mirrored for the status bar's entry (#1853); see pwa-update-state.ts
  useEffect(() => {
    publishUpdateState({ needRefresh: prompt, update });
  }, [prompt, update]);

  return { needRefresh: prompt, offlineReady, update, dismiss };
}

// —— Install to home screen ——

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/**
 * beforeinstallprompt is caught **at module evaluation time** and stored at
 * module level rather than in component state.
 *
 * The browser dispatches it once shortly after page load, and if missed
 * there's no second time. It used to be listened for only when the hook
 * mounted, and its only user (the notification settings page) mounts only
 * once the user navigates there — by then the event was long gone, so the
 * "安装到主屏" (Install to home screen) button only showed up when "entering
 * the site directly via the settings page URL". Now the onboarding bar and the
 * settings page share this one.
 */
let deferredPrompt: BeforeInstallPromptEvent | null = null;
const promptListeners = new Set<() => void>();

function setDeferredPrompt(e: BeforeInstallPromptEvent | null) {
  deferredPrompt = e;
  for (const fn of promptListeners) fn();
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    // Suppress the browser's own install banner; the app picks its own timing
    // (onboarding bar / notification settings page)
    e.preventDefault();
    setDeferredPrompt(e as BeforeInstallPromptEvent);
  });
  window.addEventListener('appinstalled', () => setDeferredPrompt(null));
}

function subscribePrompt(fn: () => void) {
  promptListeners.add(fn);
  return () => {
    promptListeners.delete(fn);
  };
}

/**
 * Install entry point for Android / desktop Chrome.
 *
 * iOS doesn't dispatch beforeinstallprompt; there the user can only be guided
 * through "分享 → 添加到主屏幕" (Share → Add to Home Screen), with the caller
 * providing its own copy (see lib/install-hint-policy.ts).
 */
export function useInstallPrompt(): {
  canInstall: boolean;
  promptInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
} {
  const deferred = useSyncExternalStore(
    subscribePrompt,
    () => deferredPrompt,
    () => null,
  );

  const promptInstall = useCallback(async () => {
    const e = deferredPrompt;
    if (!e) return 'unavailable' as const;
    // The event object can be used only once, discard after use (clear first,
    // then await: a double click won't call prompt() twice on the same event,
    // which would throw InvalidStateError)
    setDeferredPrompt(null);
    await e.prompt();
    const { outcome } = await e.userChoice;
    return outcome;
  }, []);

  return { canInstall: deferred !== null, promptInstall };
}
