// Relative, not `@/`: lib/notifications.ts imports this and root tests/
// import that file directly
import { BUILD_VERSION } from '../lib/build-info';
import { detectPlatform, isDesktopBridge } from './detect';
import { installExternalLinkHandler } from './external-links';
import type {
  AppVersion,
  Biometry,
  HapticKind,
  HokoDesktopBridge,
  HokoDesktopChart,
  HokoDesktopShortcutState,
  HokoDesktopTrayTick,
  NativePush,
  NativeShell,
  Platform,
  PlatformCapabilities,
  VerifyOwnerResult,
} from './types';

declare const __HOKO_PLATFORM__: string | undefined;

export type {
  AppVersion,
  Biometry,
  HapticKind,
  HokoDesktopBridge,
  HokoDesktopChart,
  HokoDesktopShortcutState,
  HokoDesktopTrayTick,
  NativePlatform,
  NativePush,
  NativePushEnvironment,
  NativePushMessage,
  NativePushPermission,
  NativeShell,
  Platform,
  PlatformCapabilities,
  VerifyOwnerResult,
} from './types';

/**
 * The one entry point for "which shell is this" (#2331). Business code asks
 * for capabilities (`platformCapabilities().webPush`), the login methods,
 * or goes through `openExternal`; it never compares platform names itself.
 *
 * Detection is not cached: it reads one build constant and one global, and
 * tests switch platforms by setting `__HOKO_PLATFORM__` / `window.hokoDesktop`.
 */
export function getPlatform(): Platform {
  return detectPlatform({
    // Replaced at build time by vite.config.ts (`VITE_PLATFORM`); under bun
    // test it is a plain global the tests may set, or absent
    buildPlatform:
      typeof __HOKO_PLATFORM__ === 'string' ? __HOKO_PLATFORM__ : undefined,
    desktopMarker:
      typeof window === 'undefined' ? undefined : window.hokoDesktop,
  });
}

export function isNativePlatform(platform = getPlatform()): boolean {
  return platform !== 'web';
}

/** Per-platform capability table; reasons on each field in types.ts */
const CAPABILITIES: Record<Platform, PlatformCapabilities> = {
  web: {
    serviceWorker: true,
    webPush: true,
    nativePush: false,
    liveNotifications: false,
    installHint: true,
    appLock: false,
  },
  electron: {
    serviceWorker: true,
    webPush: false,
    nativePush: false,
    liveNotifications: true,
    installHint: false,
    appLock: false,
  },
  ios: {
    serviceWorker: false,
    webPush: false,
    nativePush: true,
    liveNotifications: false,
    installHint: false,
    appLock: true,
  },
  android: {
    serviceWorker: false,
    webPush: false,
    nativePush: false,
    liveNotifications: false,
    installHint: false,
    appLock: false,
  },
};

export function platformCapabilities(
  platform = getPlatform(),
): PlatformCapabilities {
  return CAPABILITIES[platform];
}

export type LoginMethod = 'email' | 'google';

/**
 * Privy login methods. Native shells offer email only (12-16 decision,
 * Discussion #2327): Google refuses OAuth inside embedded web views, and on
 * iOS offering Google sign-in would also pull in App Store guideline 4.8.
 * A fresh array each call — Privy's config type wants a mutable one.
 */
export function loginMethods(platform = getPlatform()): LoginMethod[] {
  return platform === 'web' ? ['email', 'google'] : ['email'];
}

/** The shells that bundle this frontend and run it through Capacitor */
function isCapacitorPlatform(platform: Platform): boolean {
  return platform === 'ios' || platform === 'android';
}

/** Set once by `initNativeShell`, in the iOS / Android builds only */
let nativeShell: NativeShell | null = null;

/**
 * Starts the iOS / Android side of the seam (#2339), before the first
 * render: reads the app's version (so the min-version gate has it from the
 * first frame — `appVersion` is synchronous), and routes external link
 * clicks to the in-app browser. Resolves at once everywhere else, without
 * loading any Capacitor code. Never rejects: a shell that fails to answer
 * leaves the app running as if it reported nothing.
 */
export async function initNativeShell(
  platform = getPlatform(),
  load: () => Promise<{
    createCapacitorShell(): Promise<NativeShell>;
  }> = () => import('./capacitor'),
): Promise<void> {
  if (!isCapacitorPlatform(platform) || nativeShell) return;
  try {
    const shell = await (await load()).createCapacitorShell();
    nativeShell = shell;
    installExternalLinkHandler(document, (url) => openExternal(url, platform));
  } catch (e) {
    console.error('[platform] native shell', e);
  }
}

/** Tests only: forget the shell `initNativeShell` set up */
export function resetNativeShellForTest(): void {
  nativeShell = null;
}

/** Report a native call that failed: nothing the user can act on */
function nativeCall(what: string, call: () => Promise<void>): void {
  Promise.resolve()
    .then(call)
    .catch((e: unknown) => console.error(`[platform] ${what}`, e));
}

/**
 * Status bar text colour for the theme, in the iOS / Android apps (the web
 * page itself paints under the bar, see index.css). No-op elsewhere: a
 * browser and the installed PWA take the bar colour from theme-color.
 */
export function setStatusBarTheme(
  theme: 'dark' | 'light',
  platform = getPlatform(),
): void {
  const shell = nativeShell;
  if (!shell || !isCapacitorPlatform(platform)) return;
  nativeCall('status bar', () => shell.setStatusBarDark(theme === 'dark'));
}

/**
 * Take the launch image down: called once the first frame is up. No-op
 * outside the iOS / Android apps (the shell also hides it on its own after
 * a cap, capacitor.config.ts).
 */
export function hideLaunchScreen(platform = getPlatform()): void {
  const shell = nativeShell;
  if (!shell || !isCapacitorPlatform(platform)) return;
  nativeCall('launch screen', () => shell.hideLaunchScreen());
}

/**
 * Haptic feedback for a moment of the app (#2340; kinds in types.ts). Only
 * the iOS / Android apps have it: a browser's `navigator.vibrate` doesn't
 * exist on iOS and buzzes the whole phone on Android, and the desktop has
 * nothing to vibrate — so it does nothing there, and call sites need no
 * platform check. Fire and forget: feedback that fails isn't worth a word.
 */
export function haptic(kind: HapticKind, platform = getPlatform()): void {
  const shell = nativeShell;
  if (!shell || !isCapacitorPlatform(platform)) return;
  nativeCall('haptic', () => shell.haptic(kind));
}

/**
 * The device's own connection state, in the iOS / Android apps (#2340):
 * `onChange(connected)` with the current state, then on every change.
 * Returns the unsubscribe, or null where there is no native network status
 * (a browser, the desktop app) — those have no offline screen.
 *
 * **Presentation and recovery only**: it says when to show the offline
 * screen and when to refetch / reconnect. Never use it to hold back a
 * request or disable a button (apps/web AGENTS.md, Issue #330): requests
 * always go out, and a real failure is reported as one.
 */
export function watchNativeNetwork(
  onChange: (connected: boolean) => void,
  platform = getPlatform(),
): (() => void) | null {
  const shell = nativeShell;
  if (!shell || !isCapacitorPlatform(platform)) return null;
  let stopped = false;
  let off: (() => void) | undefined;
  shell
    .watchNetwork((connected) => {
      if (!stopped) onChange(connected);
    })
    .then((stop) => {
      if (stopped) stop();
      else off = stop;
    })
    .catch((e: unknown) => console.error('[platform] network', e));
  return () => {
    stopped = true;
    off?.();
  };
}

/**
 * The app lock's native side (#2341), where the platform offers it
 * (`platformCapabilities().appLock`) and the shell is up; null elsewhere —
 * callers then treat the lock as off. A shell that failed to start must not
 * leave the app behind a lock nothing can open: there is no owner check
 * without it, so the lock fails open (console.error'd by `initNativeShell`).
 */
export interface AppLockShell {
  biometry(): Promise<Biometry>;
  verifyOwner(reason: string): Promise<VerifyOwnerResult>;
  setPrivacyScreen(on: boolean): void;
  /** As `NativeShell.watchAppActive`, unsubscribe returned at once */
  watchAppActive(onChange: (active: boolean) => void): () => void;
}

export function appLockShell(platform = getPlatform()): AppLockShell | null {
  const shell = nativeShell;
  if (!shell || !CAPABILITIES[platform].appLock) return null;
  return {
    biometry: () => shell.biometry(),
    verifyOwner: (reason) => shell.verifyOwner(reason),
    setPrivacyScreen: (on) =>
      nativeCall('privacy screen', () => shell.setPrivacyScreen(on)),
    watchAppActive: (onChange) => {
      let stopped = false;
      let off: (() => void) | undefined;
      shell
        .watchAppActive((active) => {
          if (!stopped) onChange(active);
        })
        .then((stop) => {
          if (stopped) stop();
          else off = stop;
        })
        .catch((e: unknown) => console.error('[platform] app state', e));
      return () => {
        stopped = true;
        off?.();
      };
    },
  };
}

/**
 * Native push (#2343), where the platform has it (`nativePush`) and the
 * shell is up; null elsewhere — callers then have no native push at all
 * (a browser keeps its Web Push path).
 */
export function nativePushShell(
  platform = getPlatform(),
): (NativePush & { bundleId: string | null }) | null {
  const shell = nativeShell;
  if (!shell || !CAPABILITIES[platform].nativePush) return null;
  return { ...shell.push, bundleId: shell.bundleId };
}

export function appVersion(platform = getPlatform()): AppVersion {
  let shell: string | null = null;
  if (platform === 'electron' && typeof window !== 'undefined') {
    const bridge = window.hokoDesktop;
    if (isDesktopBridge(bridge) && typeof bridge.version === 'string') {
      shell = bridge.version;
    }
  }
  if (isCapacitorPlatform(platform)) shell = nativeShell?.version ?? null;
  return { build: BUILD_VERSION.short, shell };
}

/**
 * The single exit for opening a URL outside the app (new tab in a browser,
 * system browser in the native shells).
 *
 * - web: `window.open(url, '_blank', 'noopener')`, unchanged from before.
 * - electron: the preload's `openExternal` when present. Without it (an older
 *   shell) `window.open` still works: the main process is expected to route
 *   new windows to the system browser (#2335).
 * - ios / android: the in-app browser (SFSafariViewController on iOS)
 *   through the Capacitor browser plugin (#2339). Before the shell is up
 *   (or if it failed to start) `window.open`, which Capacitor hands to the
 *   system browser.
 */
export function openExternal(url: string, platform = getPlatform()): void {
  if (platform === 'electron') {
    const bridge = window.hokoDesktop;
    if (isDesktopBridge(bridge) && bridge.openExternal) {
      // A rejection would otherwise surface as an unhandled one with no
      // context; the click simply does nothing, so leave a trace
      Promise.resolve()
        .then(() => bridge.openExternal?.(url))
        .catch((e: unknown) => console.error('[platform] openExternal', e));
      return;
    }
  }
  const shell = nativeShell;
  if (shell && isCapacitorPlatform(platform)) {
    nativeCall('openExternal', () => shell.openExternal(url));
    return;
  }
  window.open(url, '_blank', 'noopener');
}

/**
 * Bring the app's window to the front, for a notification click (#2336).
 *
 * - electron: the preload's `focusWindow` (main process restores, shows and
 *   focuses the window). Without it (an older shell) `window.focus()` —
 *   best effort, it won't un-minimize.
 * - elsewhere: `window.focus()`.
 */
export function focusAppWindow(platform = getPlatform()): void {
  if (platform === 'electron') {
    const bridge = window.hokoDesktop;
    if (isDesktopBridge(bridge) && bridge.focusWindow) {
      Promise.resolve()
        .then(() => bridge.focusWindow?.())
        .catch((e: unknown) => console.error('[platform] focusWindow', e));
      return;
    }
  }
  window.focus();
}

/** The desktop bridge when this page runs in the Electron shell */
function desktopBridge(): HokoDesktopBridge | undefined {
  if (getPlatform() !== 'electron') return undefined;
  const bridge = window.hokoDesktop;
  return isDesktopBridge(bridge) ? bridge : undefined;
}

/**
 * Whether this page is the app's primary window: always in a browser tab
 * and on mobile, and in the desktop app's main window — not in a chart
 * window popped out of the 「行情」 page (#2338). Per-app side effects that
 * must happen once (the desktop notification runtime, the tray price) run
 * only where this is true. An older shell without `windowRole` has only the
 * main window
 */
export function isPrimaryAppWindow(): boolean {
  return desktopBridge()?.windowRole !== 'popout';
}

/**
 * This page is in a window opened from 「行情」 (#2338): a popped-out chart,
 * or one of its layouts (#2492) — the address tells which
 */
export function isPopoutWindow(): boolean {
  return desktopBridge()?.windowRole === 'popout';
}

/** The desktop app's own window, not one opened from 「行情」 */
export function isDesktopMainWindow(): boolean {
  return getPlatform() === 'electron' && isPrimaryAppWindow();
}

/** The shell can open a 「行情」 chart in a window of its own (#2338) */
export function canOpenChartWindow(): boolean {
  return typeof desktopBridge()?.openChartWindow === 'function';
}

/** Open one; rejects when the shell refuses (malformed, too many open) */
export function openChartWindow(chart: HokoDesktopChart): Promise<void> {
  const open = desktopBridge()?.openChartWindow;
  if (!open) return Promise.reject(new Error('openChartWindow unavailable'));
  return Promise.resolve().then(() => open(chart));
}

/**
 * Opens a 「行情」 layout in an app window of the desktop app, or brings the
 * one showing it forward (#2492); null = the default one. Rejects when the
 * shell refuses (too many open). Undefined in a browser, and in shells from
 * before it
 */
export function desktopLayoutWindow():
  | ((layoutId: string | null) => Promise<void>)
  | undefined {
  const open = desktopBridge()?.openLayoutWindow;
  if (typeof open !== 'function') return undefined;
  return (layoutId) => Promise.resolve().then(() => open(layoutId));
}

/**
 * This browser can show a second window or tab of ours next to this one.
 * Not a phone (one page on screen at a time), nor an iPad's home-screen app
 * (one window per app, as far as we know). An iPad browser opens a tab,
 * which can be put side by side
 */
export function canOpenBrowserWindow(): boolean {
  if (getPlatform() !== 'web' || typeof navigator === 'undefined') return false;
  const { userAgent, maxTouchPoints } = navigator;
  if (/iPhone|iPod|Android.*Mobile/i.test(userAgent)) return false;
  // `standalone` is Apple's own flag; the touch points leave out a Mac's
  // Dock app, whose user agent the iPad shares
  return !(
    maxTouchPoints > 1 &&
    (navigator as { standalone?: boolean }).standalone === true
  );
}

/** The shell shows a price in the menu bar / tray (#2338) */
export function hasTrayPrice(): boolean {
  return typeof desktopBridge()?.setTrayPrice === 'function';
}

/** Push the tray price (main window only; main refuses others) */
export function setTrayPrice(tick: HokoDesktopTrayTick | null): void {
  const set = desktopBridge()?.setTrayPrice;
  if (!set) return;
  Promise.resolve()
    .then(() => set(tick))
    .catch((e: unknown) => console.error('[platform] setTrayPrice', e));
}

/** The global show / hide shortcut's settings, when the shell has one */
export function desktopShortcut():
  | {
      get: () => Promise<HokoDesktopShortcutState>;
      set: (accelerator: string | null) => Promise<HokoDesktopShortcutState>;
    }
  | undefined {
  const bridge = desktopBridge();
  const get = bridge?.getShortcut;
  const set = bridge?.setShortcut;
  if (!get || !set) return undefined;
  return {
    get: () => Promise.resolve().then(get),
    set: (accelerator) => Promise.resolve().then(() => set(accelerator)),
  };
}
