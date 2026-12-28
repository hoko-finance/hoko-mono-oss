/**
 * The shapes of the platform seam (#2331, epic #2345, Discussion #2327).
 *
 * The desktop (Electron) and mobile (Capacitor) apps are thin shells around
 * this same web app. Every "which shell am I in" question goes through
 * `src/platform/` so business components ask for a capability
 * (`serviceWorker`, `webPush` …) instead of sniffing the platform themselves:
 * when a shell gains or loses a capability, one table changes, not N call
 * sites.
 */

export type Platform = 'web' | 'electron' | 'ios' | 'android';

/** Shells that wrap this web app natively (everything but the browser) */
export type NativePlatform = Exclude<Platform, 'web'>;

/** What the running shell can do; static for the page's lifetime */
export interface PlatformCapabilities {
  /**
   * Register the Service Worker (offline shell, update prompt, push).
   *
   * Off on iOS / Android: Capacitor serves the bundled frontend from its own
   * local scheme, so the SW would only cache files that are already on the
   * device, and its update prompt would fight the app store's update path.
   * On in Electron: it loads the hosted site, same as a browser tab.
   */
  serviceWorker: boolean;
  /**
   * Subscribe to Web Push (server-originated notifications through the
   * browser's push service).
   *
   * Off in Electron: `PushManager` exists in its Chromium, but there is no
   * browser push service behind it, so `subscribe()` fails or hangs; the
   * entry would be a button that never works. Desktop notifications come
   * with their own issue. Off on iOS / Android too (no SW there; native push
   * is a separate issue).
   */
  webPush: boolean;
  /**
   * Native push through the OS push service (#2343): APNs on iOS. The
   * device token is registered with the server, which sends to it like to
   * a Web Push endpoint, with the same preferences.
   *
   * iOS only: Android (FCM) is #2386; a browser and the desktop app have no
   * device token to register.
   */
  nativePush: boolean;
  /**
   * Show the server's notifications as system notifications from the page
   * itself, while the app runs (#2336): the `notification` events on
   * `acct:me:events`, filtered by the local preferences with the same
   * `shouldDeliver` Web Push uses. Locally originated notifications (the
   * settings page's test) take the same page path instead of the Service
   * Worker.
   *
   * On in Electron only — it is how the desktop app gets what Web Push
   * gives a browser. Off in a browser: Web Push / the SW already deliver
   * there, and a tab showing the same event again would double it. Off on
   * iOS / Android (native push, #2342 / #2343).
   */
  liveNotifications: boolean;
  /**
   * Show the "install to home screen" hint. Only meaningful in a browser —
   * inside an installed app it would ask the user to install what they are
   * already running.
   */
  installHint: boolean;
  /**
   * Offer the Face ID / Touch ID app lock (#2341): the app is covered until
   * the device owner unlocks it, on a cold start and after a while in the
   * background.
   *
   * iOS only for now. A browser tab or the desktop app has no biometric
   * prompt to call (and a lock there would only be a curtain anyone can
   * lift by opening the site elsewhere); Android waits for #2386, where its
   * BiometricPrompt (no passcode fallback in the same dialog) needs its own
   * look.
   */
  appLock: boolean;
}

export interface AppVersion {
  /** The web bundle's build (7-char commit or `dev`), on every platform */
  build: string;
  /**
   * The native shell's own version (e.g. the Electron app's semver);
   * null in a browser, or when the shell doesn't report one
   */
  shell: string | null;
}

/**
 * The iOS / Android shell's native side (#2339), as the seam sees it:
 * Capacitor plugins behind plain functions, so `index.ts` stays free of any
 * Capacitor import (`capacitor.ts` builds one, loaded only in those builds).
 */
export interface NativeShell {
  /** The app's own version (`CFBundleShortVersionString`); null if unread */
  readonly version: string | null;
  /** Open a URL in the in-app browser (SFSafariViewController on iOS) */
  openExternal(url: string): Promise<void>;
  /** Status bar text colour for the page's theme: light text on dark */
  setStatusBarDark(dark: boolean): Promise<void>;
  /** Take the launch image down once the page has painted */
  hideLaunchScreen(): Promise<void>;
  /** Play a haptic pattern (#2340) */
  haptic(kind: HapticKind): Promise<void>;
  /**
   * Follow the device's connection (#2340): `onChange` gets the current
   * state once, then every change. Resolves to the unsubscribe
   */
  watchNetwork(onChange: (connected: boolean) => void): Promise<() => void>;
  /** Which biometry the device offers, for the app lock (#2341) */
  biometry(): Promise<Biometry>;
  /**
   * Ask the device owner to prove it's them (#2341): Face ID / Touch ID,
   * falling back to the device passcode in the same system dialog. `reason`
   * is shown under Touch ID (Face ID shows the Info.plist text instead)
   */
  verifyOwner(reason: string): Promise<VerifyOwnerResult>;
  /**
   * Cover the app with the launch image whenever it isn't the active app,
   * so the app switcher's snapshot shows no account data (#2341)
   */
  setPrivacyScreen(on: boolean): Promise<void>;
  /**
   * Follow the app moving to / from the foreground: `onChange(false)` when
   * it resigns active (home, app switcher, Control Center, a system dialog
   * such as Face ID itself), `onChange(true)` when it is active again.
   * Resolves to the unsubscribe
   */
  watchAppActive(onChange: (active: boolean) => void): Promise<() => void>;
  /** The app's bundle identifier (`finance.hoko.terminal`); null if unread */
  readonly bundleId: string | null;
  /** Native push (#2343) */
  readonly push: NativePush;
}

/**
 * Notification permission as iOS reports it: `prompt` = never asked (the
 * system dialog can still be shown, once); `denied` = only the Settings app
 * can turn it back on
 */
export type NativePushPermission = 'granted' | 'denied' | 'prompt';

/** Which APNs host the device token belongs to (`@hoko/schemas`) */
export type NativePushEnvironment = 'sandbox' | 'production';

/**
 * A push as the plugin hands it over. `data` is the payload's custom keys
 * beside `aps` — `url`, `category`, `tag`, `timestamp` (apns.ts on the
 * server)
 */
export interface NativePushMessage {
  /** iOS's own request id for this delivery */
  id: string;
  title?: string;
  body?: string;
  data: Record<string, unknown>;
}

export interface NativePush {
  permission(): Promise<NativePushPermission>;
  /** Shows the system dialog when never asked; the state after it */
  requestPermission(): Promise<NativePushPermission>;
  /**
   * Register with APNs: resolves to the device token (hex), rejects when
   * APNs refuses or doesn't answer in time
   */
  register(): Promise<string>;
  environment(): Promise<NativePushEnvironment>;
  /** A push arrived while the app is in front (no system banner then) */
  onReceived(
    handler: (message: NativePushMessage) => void,
  ): Promise<() => void>;
  /**
   * The user tapped a push. A tap that launched the app is held by the
   * plugin until the first listener, so a late listener still gets it
   */
  onTapped(handler: (message: NativePushMessage) => void): Promise<() => void>;
  /** The app's page in the Settings app, where notifications are switched */
  openSettings(): Promise<void>;
}

/**
 * The device's biometry (#2341). `kind` names the sensor for the setting's
 * label; `available` is whether an owner check can run at all — biometry
 * or, failing that, the device passcode
 */
export interface Biometry {
  kind: 'face' | 'touch' | 'fingerprint' | 'none';
  available: boolean;
}

/**
 * How an owner check ended:
 * - `ok`: passed (biometry or passcode);
 * - `cancel`: the user (or the system, e.g. another app came forward)
 *   dismissed the dialog — not worth an error message;
 * - `fail`: not recognised, locked out…;
 * - `unavailable`: the device has no passcode at all any more, so there is
 *   no owner check left to pass.
 */
export type VerifyOwnerResult = 'ok' | 'cancel' | 'fail' | 'unavailable';

/**
 * The haptic moments the app uses (#2340), named by what happened rather
 * than by the iOS generator, so call sites don't pick feedback styles:
 * - `success` / `error`: an order accepted / rejected (notification
 *   feedback, the same patterns iOS uses for Apple Pay success / failure);
 * - `snap`: a dragged line snapping onto a target (selection feedback, the
 *   light tick a picker wheel gives).
 */
export type HapticKind = 'success' | 'error' | 'snap';

/**
 * The marker the Electron preload exposes through `contextBridge` as
 * `window.hokoDesktop` (#2335 implements the preload side against this).
 *
 * Electron loads the hosted site — the very bundle browsers get — so a
 * build-time variable can't tell the two apart; only this runtime marker
 * can. `platform` is the field detection keys on; the rest is optional so an
 * older shell that predates a field still gets detected.
 */
export interface HokoDesktopBridge {
  readonly platform: 'electron';
  /** The desktop app's version */
  readonly version?: string;
  /** Open a URL in the system browser (main process `shell.openExternal`) */
  readonly openExternal?: (url: string) => void | Promise<void>;
  /**
   * Bring the app window forward (restore if minimized, show if hidden,
   * focus) — for a notification click (#2336). The page's `window.focus()`
   * can't do that for a top-level window
   */
  readonly focusWindow?: () => void | Promise<void>;
  /**
   * Which app window this page is in (#2338): `main` (the one window that
   * runs the notification runtime and feeds the tray price) or `popout` (a
   * further window opened from the 「行情」 page: one chart, or one of its
   * layouts). Absent on older shells, which only ever have the main window
   */
  readonly windowRole?: 'main' | 'popout';
  /**
   * Open a 「行情」 window's chart in a window of its own (#2338). Main
   * builds the URL from these fields and caps how many can be open; it
   * rejects malformed values
   */
  readonly openChartWindow?: (chart: HokoDesktopChart) => Promise<void>;
  /**
   * Open a 「行情」 layout in a window of its own (#2492), by its id (null =
   * the default one), or bring forward the app window that shows it. Main
   * builds the URL and counts these windows with the popped-out charts; it
   * rejects a malformed id. That window's `windowRole` is `popout` too.
   * Absent on shells before it: they can't open one at all (`window.open`
   * there goes to the system browser)
   */
  readonly openLayoutWindow?: (layoutId: string | null) => Promise<void>;
  /**
   * The menu bar / tray price (#2338), from the main window only; `null`
   * clears it. Text the page has already formatted — main shows it as is,
   * after checking it is a short symbol and a number
   */
  readonly setTrayPrice?: (tick: HokoDesktopTrayTick | null) => Promise<void>;
  /** The global show / hide shortcut and the choices offered (#2338) */
  readonly getShortcut?: () => Promise<HokoDesktopShortcutState>;
  /** One of `choices[].accelerator`, or null to turn it off */
  readonly setShortcut?: (
    accelerator: string | null,
  ) => Promise<HokoDesktopShortcutState>;
}

/** A 「行情」 window's chart, in Vela's own terms */
export interface HokoDesktopChart {
  /** Provider-qualified: `okx:BTC-USDT-PERP` */
  symbol: string;
  /** Vela timeframe: `5`, `60`, `1D` */
  timeframe: string;
  session?: string;
}

export interface HokoDesktopTrayTick {
  symbol: string;
  price: string;
  /** Over 24h, `+1.20%`; shells up to 0.5.1 leave it out */
  change?: string;
}

export interface HokoDesktopShortcutState {
  /** The accelerator in use; null = off */
  current: string | null;
  /** false when the OS refused it (another app holds the combination) */
  registered: boolean;
  choices: { accelerator: string; label: string }[];
}

declare global {
  interface Window {
    hokoDesktop?: HokoDesktopBridge;
  }
}
