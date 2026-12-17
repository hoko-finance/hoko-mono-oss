import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'react-toastify';
import { whenUnlocked } from '@/lib/app-lock';
import {
  type ForegroundToast,
  foregroundToastOf,
  handleNativePushTap,
  openNativePushPath,
  RecentIds,
  refreshNativePush,
  registerNativePush,
  setNativePushNavigator,
} from '@/lib/native-push';
import {
  preferencesPayload,
  whenPreferencesHydrated,
} from '@/lib/notifications';
import { nativePushShell, platformCapabilities } from '@/platform';

/**
 * The iOS app's native push (#2343), mounted once inside the signed-in
 * shell (so nothing runs before login). Renders nothing; a no-op outside
 * the iOS app (the platform seam's `nativePush`).
 *
 * - **Registration on every launch while signed in**: tokens change after a
 *   restore or a reinstall. It waits for the preference refill (the
 *   registration fans this device's preferences out to every endpoint) and
 *   for the app lock to come down.
 * - **When permission is asked**: here, once, the first time a signed-in
 *   user gets past the lock — never on a cold start before login. iOS shows
 *   its dialog only once per install, so this is the one moment it appears
 *   unprompted; after that it's the settings page's button (or the Settings
 *   app, once denied). Fill and stop-loss alerts are the reason to have the
 *   app at all, and a permission buried in settings is one most people never
 *   find.
 * - **Taps**: open the push's page in place, after unlock (lib/native-push).
 * - **In the foreground**: iOS shows no banner, the page shows a toast.
 */
export function NativePushRuntime() {
  const on = platformCapabilities().nativePush;
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!on) return;
    setNativePushNavigator((path) => navigate(path));
    return () => setNativePushNavigator(undefined);
  }, [on, navigate]);

  // Listeners first and unconditionally: not behind the permission, the
  // APNs token or the server registration. A tap that launched the app is
  // waiting in the plugin for exactly this listener, and a build without a
  // push entitlement (an unsigned simulator run) never gets a token at all
  // but still receives pushes
  useEffect(() => {
    if (!on) return;
    const shell = nativePushShell();
    if (!shell) return;
    const seen = new RecentIds();
    const offs: (() => void)[] = [];
    let stopped = false;
    const keep = (p: Promise<() => void>) =>
      p
        .then((off) => {
          if (stopped) off();
          else offs.push(off);
        })
        .catch((e: unknown) => console.error('[native-push] listener', e));
    void keep(shell.onTapped(handleNativePushTap));
    void keep(
      shell.onReceived((message) => {
        const shown = foregroundToastOf(message, seen);
        if (!shown) return;
        showForegroundToast(shown, openNativePushPath);
        // The bell's unread count and the list: the push is a new row
        void queryClient.invalidateQueries({ queryKey: ['notifications'] });
      }),
    );
    return () => {
      stopped = true;
      for (const off of offs) off();
    };
  }, [on, queryClient]);

  useEffect(() => {
    if (!on) return;
    let cancelled = false;
    let cancelUnlock: () => void = () => {};
    void whenPreferencesHydrated().then((hydrated) => {
      if (cancelled) return;
      cancelUnlock = whenUnlocked(() => {
        if (cancelled) return;
        void registerNativePush({
          ask: true,
          preferences: hydrated ? preferencesPayload() : undefined,
        });
      });
    });
    // Back from the Settings app (or anywhere): pick up a permission that
    // was switched meanwhile. WKWebView fires visibilitychange on both edges
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      // Same rule as the launch registration: no preferences before the
      // refill (resolves at once when it is already done)
      void whenPreferencesHydrated(0).then((hydrated) =>
        refreshNativePush(hydrated ? preferencesPayload() : undefined),
      );
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      cancelUnlock();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [on]);

  return null;
}

function showForegroundToast(
  t: ForegroundToast,
  open: (path: string) => void,
): void {
  const render = (
    <button
      type='button'
      className='block w-full text-left'
      onClick={() => open(t.path)}
    >
      <span className='block font-semibold'>{t.title}</span>
      {t.body ? (
        <span className='mt-0.5 block text-muted-foreground text-xs'>
          {t.body}
        </span>
      ) : null}
    </button>
  );
  // Same tag = the same thing moved on: replace the toast, don't stack
  if (toast.isActive(t.toastId)) toast.update(t.toastId, { render });
  else toast.info(render, { toastId: t.toastId });
}
