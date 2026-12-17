import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { registerPlugin } from '@capacitor/core';
import { Haptics, NotificationType } from '@capacitor/haptics';
import { Network } from '@capacitor/network';
import { PrivacyScreen } from '@capacitor/privacy-screen';
import {
  type PushNotificationSchema,
  PushNotifications,
} from '@capacitor/push-notifications';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';
import { NativeBiometric } from '@capgo/capacitor-native-biometric';
import { biometryKind, verifyRejection } from './owner-check';
import type {
  Biometry,
  HapticKind,
  NativePush,
  NativePushEnvironment,
  NativePushMessage,
  NativePushPermission,
  NativeShell,
  VerifyOwnerResult,
} from './types';

/**
 * The Capacitor side of the platform seam (#2339). Imported only through
 * `initNativeShell` in index.ts, with a dynamic `import()` that runs only in
 * iOS / Android builds: a browser never downloads or evaluates the
 * Capacitor runtime (it would install its bridge globals on `window`).
 */

/**
 * Cap on waiting for the shell's version at startup. The bridge answers in
 * milliseconds; if it ever hangs, rendering must not wait on it — the
 * version only feeds the min-version gate, which fails open on null.
 */
const VERSION_TIMEOUT_MS = 1_500;

async function readInfo(): Promise<{
  version: string | null;
  bundleId: string | null;
}> {
  try {
    const info = await Promise.race([
      App.getInfo(),
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), VERSION_TIMEOUT_MS),
      ),
    ]);
    return { version: info?.version ?? null, bundleId: info?.id ?? null };
  } catch {
    return { version: null, bundleId: null };
  }
}

export async function createCapacitorShell(): Promise<NativeShell> {
  const info = await readInfo();
  return {
    version: info.version,
    bundleId: info.bundleId,
    push,
    openExternal: async (url) => {
      await Browser.open({ url });
    },
    setStatusBarDark: async (dark) => {
      // Style.Dark = light text, for a dark background
      await StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light });
    },
    hideLaunchScreen: async () => {
      await SplashScreen.hide();
    },
    haptic,
    watchNetwork,
    biometry,
    verifyOwner,
    setPrivacyScreen: async (on) => {
      // 'none' = the launch image (Splash asset) rather than a blur: a blur
      // of a positions table still shows its shape and colours
      if (on) await PrivacyScreen.enable({ ios: { blurEffect: 'none' } });
      else await PrivacyScreen.disable();
    },
    watchAppActive,
  };
}

async function biometry(): Promise<Biometry> {
  // useFallback: a device with a passcode but no Face ID / Touch ID
  // enrolled can still lock the app (the check goes straight to the
  // passcode)
  const r = await NativeBiometric.isAvailable({ useFallback: true });
  return { kind: biometryKind(r.biometryType), available: r.isAvailable };
}

async function verifyOwner(reason: string): Promise<VerifyOwnerResult> {
  // Without a passcode there's nothing to check against, and the plugin
  // rejects without a code — tell that apart up front rather than by the
  // error's wording
  if (!(await biometry()).available) return 'unavailable';
  try {
    await NativeBiometric.verifyIdentity({
      reason,
      // Face ID not recognised (or cancelled into "Enter Passcode") falls
      // back to the device passcode in the same system dialog
      useFallback: true,
    });
    return 'ok';
  } catch (e) {
    return verifyRejection((e as { code?: unknown } | null)?.code);
  }
}

async function watchAppActive(
  onChange: (active: boolean) => void,
): Promise<() => void> {
  // appStateChange fires on willResignActive / didBecomeActive — the
  // earliest moment to cover the page, before iOS takes the app switcher's
  // snapshot (didEnterBackground)
  const handle = await App.addListener('appStateChange', (s) =>
    onChange(s.isActive),
  );
  return () => {
    void handle.remove();
  };
}

async function haptic(kind: HapticKind): Promise<void> {
  if (kind === 'snap') {
    await Haptics.selectionChanged();
    return;
  }
  await Haptics.notification({
    type:
      kind === 'success' ? NotificationType.Success : NotificationType.Error,
  });
}

async function watchNetwork(
  onChange: (connected: boolean) => void,
): Promise<() => void> {
  // Listen before reading the current state: a change landing between the
  // two would otherwise be lost, while a duplicate report is harmless
  const handle = await Network.addListener('networkStatusChange', (s) =>
    onChange(s.connected),
  );
  try {
    onChange((await Network.getStatus()).connected);
  } catch (e) {
    // Without a first reading the app is presumed online; the listener
    // still reports the next change
    console.error('[platform] network status', e);
  }
  return () => {
    void handle.remove();
  };
}

/**
 * The app's own plugin (ios/App/App/HokoAppPlugin.swift, #2343): what no
 * Capacitor plugin offers
 */
interface HokoAppPlugin {
  apnsEnvironment(): Promise<{ environment: string }>;
  openSettings(): Promise<void>;
}

const HokoApp = registerPlugin<HokoAppPlugin>('HokoApp');

/**
 * How long `register()` waits for APNs. The token usually comes back in
 * well under a second; with no network to Apple it may never come, and a
 * settings button must not spin for ever. Registering again later is
 * harmless (iOS hands back the same token)
 */
const REGISTER_TIMEOUT_MS = 15_000;

function permissionOf(receive: string): NativePushPermission {
  if (receive === 'granted') return 'granted';
  if (receive === 'denied') return 'denied';
  return 'prompt';
}

function messageOf(n: PushNotificationSchema): NativePushMessage {
  const data =
    typeof n.data === 'object' && n.data !== null
      ? (n.data as Record<string, unknown>)
      : {};
  return {
    id: n.id,
    ...(n.title ? { title: n.title } : {}),
    ...(n.body ? { body: n.body } : {}),
    data,
  };
}

/**
 * One registration: listen for the token before asking for it, so an
 * answer that comes back at once isn't missed, and settle on whichever of
 * token / error / deadline comes first
 */
async function register(): Promise<string> {
  let settle: { ok(token: string): void; fail(e: Error): void } | undefined;
  const result = new Promise<string>((resolve, reject) => {
    settle = { ok: resolve, fail: reject };
  });
  const handles = await Promise.all([
    PushNotifications.addListener('registration', (t) => settle?.ok(t.value)),
    PushNotifications.addListener('registrationError', (e) =>
      settle?.fail(new Error(e.error)),
    ),
  ]);
  const timer = setTimeout(
    () => settle?.fail(new Error('APNs registration timed out')),
    REGISTER_TIMEOUT_MS,
  );
  try {
    await PushNotifications.register();
    return await result;
  } finally {
    clearTimeout(timer);
    for (const h of handles) void h.remove();
  }
}

const push: NativePush = {
  permission: async () =>
    permissionOf((await PushNotifications.checkPermissions()).receive),
  requestPermission: async () =>
    permissionOf((await PushNotifications.requestPermissions()).receive),
  register,
  environment: async (): Promise<NativePushEnvironment> => {
    const { environment } = await HokoApp.apnsEnvironment();
    return environment === 'sandbox' ? 'sandbox' : 'production';
  },
  onReceived: async (handler) => {
    const h = await PushNotifications.addListener(
      'pushNotificationReceived',
      (n) => handler(messageOf(n)),
    );
    return () => {
      void h.remove();
    };
  },
  onTapped: async (handler) => {
    const h = await PushNotifications.addListener(
      'pushNotificationActionPerformed',
      (a) => {
        // Only a tap on the notification itself opens its page; a swipe
        // away (`dismiss`) is not a request to open anything
        if (a.actionId === 'tap') handler(messageOf(a.notification));
      },
    );
    return () => {
      void h.remove();
    };
  },
  openSettings: () => HokoApp.openSettings(),
};
