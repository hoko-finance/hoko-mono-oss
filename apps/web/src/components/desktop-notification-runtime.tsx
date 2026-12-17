import { ACCOUNT_EVENTS_ALIAS } from '@hoko/schemas';
import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { marketWs, useMarketChannels } from '@/hooks/use-market-ws';
import {
  handleDeliveredFrame,
  RecentIds,
  setNotificationNavigator,
  showPageNotification,
} from '@/lib/desktop-notifications';
import { preferencesPayload } from '@/lib/notifications';
import { isPrimaryAppWindow, platformCapabilities } from '@/platform';

const CHANNELS: readonly string[] = [ACCOUNT_EVENTS_ALIAS];
const NONE: readonly string[] = [];

function permissionNow(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined'
    ? 'unsupported'
    : Notification.permission;
}

/**
 * The desktop app's system notifications (#2336), mounted once inside the
 * signed-in shell. Renders nothing; a no-op outside Electron (the platform
 * seam's `liveNotifications`).
 *
 * Keeps the WebSocket up while the window is hidden (`keepAwake` on the
 * events channel only): the shell already turns `backgroundThrottling` off
 * so the page stays "visible" when minimized, but if visibility does drop
 * (an older shell, an OS that reports occlusion anyway) the socket must not
 * be suspended five minutes later — a minimized trading app is exactly
 * where a fill notification is wanted. It runs in one window only, so the
 * per-connection quota the suspend protects isn't at stake.
 *
 * Main window only (#2338): every window of the desktop app is its own
 * page with its own socket and its own dedupe set, so a chart window
 * popped out of 「行情」 running this too would show each notification once
 * per window. The main window always exists (closing it hides it), so it
 * alone shows them.
 */
export function DesktopNotificationRuntime() {
  const on = platformCapabilities().liveNotifications && isPrimaryAppWindow();
  const navigate = useNavigate();
  useMarketChannels(on ? CHANNELS : NONE);

  useEffect(() => {
    if (!on) return;
    setNotificationNavigator((path) => navigate(path));
    return () => setNotificationNavigator(undefined);
  }, [on, navigate]);

  useEffect(() => {
    if (!on) return;
    const release = marketWs.keepAwake(CHANNELS);
    const seen = new RecentIds();
    const off = marketWs.onPush(ACCOUNT_EVENTS_ALIAS, (data) => {
      handleDeliveredFrame(data, {
        seen,
        prefs: preferencesPayload,
        permission: permissionNow,
        show: (payload) => {
          showPageNotification(payload);
        },
      });
    });
    return () => {
      off();
      release();
    };
  }, [on]);

  return null;
}
