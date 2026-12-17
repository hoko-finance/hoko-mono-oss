/**
 * Decision logic for the mobile "添加到主屏" (Add to Home Screen) hint bar
 * (used by components/pwa-prompts.tsx).
 *
 * Deliberately dependency-free and window-free: the decision rests entirely
 * on the UA string, and UA variants (iPadOS posing as Mac, various in-app
 * browsers, Android WebView) are nearly impossible to reproduce locally, so
 * UAs captured from real devices are pinned one by one in the root tests/.
 * Reading the environment is left to the caller.
 */

/**
 * - `ios`: Safari or third-party browsers on iOS/iPadOS (since 16.4
 *   Chrome/Edge can also add to the home screen from the "分享" (Share)
 *   menu); guides via "分享 → 添加到主屏幕" (Share → Add to Home Screen)
 * - `android-prompt`: the browser has dispatched beforeinstallprompt; show
 *   an "安装" (Install) button directly
 * - `android-manual`: no such event (Firefox, Chrome not yet deeming it
 *   installable…); guides via the browser menu
 * - `in-app`: in-app browsers like WeChat, Facebook / Android WebView —
 *   these shells have no add-to-home-screen entry at all, so first guide to
 *   "在浏览器中打开" (Open in browser)
 */
export type InstallHintKind =
  | 'ios'
  | 'android-prompt'
  | 'android-manual'
  | 'in-app';

export interface InstallHintEnv {
  userAgent: string;
  maxTouchPoints: number;
  /**
   * Already opened from the home-screen icon (display-mode: standalone or
   * iOS's navigator.standalone)
   */
  standalone: boolean;
  /** An unused beforeinstallprompt event is at hand */
  canPrompt: boolean;
}

/**
 * How long after "稍后" (Later) to prompt again. Installing is a one-time
 * decision; prompting daily becomes harassment
 */
export const INSTALL_HINT_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * In-app browsers. Telegram isn't listed: it uses SFSafariViewController on
 * iOS and Custom Tabs on Android, its UA matches the system browser and the
 * share menu is there, so the normal guidance works.
 * `; wv)` marks Android System WebView (the common form of web pages
 * embedded in other apps).
 */
const IN_APP_UA =
  /MicroMessenger|\bQQ\/|FBAN|FBAV|Instagram|\bLine\/|DingTalk|Weibo|BytedanceWebview|musical_ly|; wv\)/i;

export function isIosDevice(userAgent: string, maxTouchPoints: number) {
  // Since iPadOS 13 the UA claims Macintosh; only the touch-point count tells
  // it apart from a real Mac
  return (
    /iP(hone|ad|od)/.test(userAgent) ||
    (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
  );
}

/**
 * Which hint to show; `null` = none (desktop, already installed, non-iOS /
 * Android devices)
 */
export function installHintKind(env: InstallHintEnv): InstallHintKind | null {
  if (env.standalone) return null;
  const ios = isIosDevice(env.userAgent, env.maxTouchPoints);
  // Android tablet UAs also contain Android (just without Mobile), so phones
  // and tablets are both covered
  const android = /Android/i.test(env.userAgent);
  if (!ios && !android) return null;
  if (IN_APP_UA.test(env.userAgent)) return 'in-app';
  if (ios) return 'ios';
  return env.canPrompt ? 'android-prompt' : 'android-manual';
}

/**
 * Pages where the hint is never shown: the trading pages (perps, options
 * novice / pro). On a phone their first screen is the order panel, and the
 * card sat right on top of "开多" (Open long) (#1931, measured on 375×812) —
 * reserving room below the page doesn't help there, the button is in the
 * first screen, not at the end. Everywhere else (the dashboard the app opens
 * on, assets, settings…) it still shows, so it isn't lost, just moved off the
 * screens where a tap is an order.
 */
const NO_HINT_PATH = /^\/(perps|options)(\/|$)/;

export function installHintAllowedOn(pathname: string): boolean {
  return !NO_HINT_PATH.test(pathname);
}

/**
 * Not shown during the "稍后" (Later) snooze; a corrupt timestamp (NaN, a
 * tampered future time) counts as never clicked
 */
export function installHintSnoozed(dismissedAt: number | null, now: number) {
  if (dismissedAt == null || !Number.isFinite(dismissedAt)) return false;
  return now - dismissedAt >= 0 && now - dismissedAt < INSTALL_HINT_SNOOZE_MS;
}
