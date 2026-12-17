/**
 * Locks down the decision for the mobile "添加到主屏" (Add to Home Screen)
 * banner (apps/web/src/lib/install-hint-policy.ts, used by
 * components/pwa-prompts.tsx).
 *
 * The decision relies entirely on the UA, and the easy misjudgments are
 * exactly those that can't be reproduced locally: iPadOS claiming to be
 * Macintosh, in-app browsers like WeChat (no Add to Home Screen entry, so
 * prompting anyway sends users looking for a button that doesn't exist),
 * Android WebView, and still prompting after opening from the home screen
 * icon. Each is pinned with a real UA.
 */
import { expect, test } from 'bun:test';
import {
  INSTALL_HINT_SNOOZE_MS,
  type InstallHintEnv,
  installHintAllowedOn,
  installHintKind,
  installHintSnoozed,
} from '../apps/web/src/lib/install-hint-policy';

const UA = {
  iphoneSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  iphoneChrome:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/138.0.7204.119 Mobile/15E148 Safari/604.1',
  ipadOsSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
  iphoneWechat:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.60(0x18003c2f) NetType/WIFI Language/zh_CN',
  androidChrome:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36',
  androidTablet:
    'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
  androidFirefox:
    'Mozilla/5.0 (Android 14; Mobile; rv:141.0) Gecko/141.0 Firefox/141.0',
  androidWebView:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/138.0.0.0 Mobile Safari/537.36',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
  windowsChrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
};

function env(patch: Partial<InstallHintEnv>): InstallHintEnv {
  return {
    userAgent: UA.iphoneSafari,
    maxTouchPoints: 5,
    standalone: false,
    canPrompt: false,
    ...patch,
  };
}

test('iPhone Safari and third-party browsers both use "Share → Add to Home Screen"', () => {
  expect(installHintKind(env({ userAgent: UA.iphoneSafari }))).toBe('ios');
  expect(installHintKind(env({ userAgent: UA.iphoneChrome }))).toBe('ios');
});

test('iPadOS claims to be Macintosh: recognized as iPad by touch point count; real Macs get no hint', () => {
  expect(
    installHintKind(env({ userAgent: UA.ipadOsSafari, maxTouchPoints: 5 })),
  ).toBe('ios');
  expect(
    installHintKind(env({ userAgent: UA.macSafari, maxTouchPoints: 0 })),
  ).toBeNull();
});

test('Android phones and tablets: a button when beforeinstallprompt exists, otherwise a menu hint', () => {
  for (const userAgent of [UA.androidChrome, UA.androidTablet]) {
    expect(installHintKind(env({ userAgent, canPrompt: true }))).toBe(
      'android-prompt',
    );
    expect(installHintKind(env({ userAgent, canPrompt: false }))).toBe(
      'android-manual',
    );
  }
  expect(installHintKind(env({ userAgent: UA.androidFirefox }))).toBe(
    'android-manual',
  );
});

test('in-app browsers (WeChat, Android WebView) first point to the system browser', () => {
  expect(installHintKind(env({ userAgent: UA.iphoneWechat }))).toBe('in-app');
  expect(
    installHintKind(env({ userAgent: UA.androidWebView, canPrompt: true })),
  ).toBe('in-app');
});

test('opened from the home screen icon, or a desktop browser: no hint', () => {
  expect(installHintKind(env({ standalone: true }))).toBeNull();
  expect(
    installHintKind(env({ userAgent: UA.androidChrome, standalone: true })),
  ).toBeNull();
  expect(
    installHintKind(env({ userAgent: UA.windowsChrome, maxTouchPoints: 0 })),
  ).toBeNull();
});

test('"Close" silences for 14 days; an unreadable timestamp counts as never clicked', () => {
  const now = 1_800_000_000_000;
  expect(installHintSnoozed(null, now)).toBe(false);
  expect(installHintSnoozed(now - 1000, now)).toBe(true);
  expect(installHintSnoozed(now - INSTALL_HINT_SNOOZE_MS + 1, now)).toBe(true);
  expect(installHintSnoozed(now - INSTALL_HINT_SNOOZE_MS, now)).toBe(false);
  expect(installHintSnoozed(Number.NaN, now)).toBe(false);
  // The clock was set back: that must not make the snooze period infinite
  expect(installHintSnoozed(now + 60_000, now)).toBe(false);
});

test('never on the trading pages, where the card covered "Open long" (#1931)', () => {
  for (const path of ['/perps', '/perps/', '/options', '/options/pro']) {
    expect(installHintAllowedOn(path)).toBe(false);
  }
  // Still shown everywhere else, the dashboard the app opens on included
  for (const path of ['/', '/assets', '/settings', '/positions']) {
    expect(installHintAllowedOn(path)).toBe(true);
  }
  // Prefix match is on whole segments: a page merely starting with the word
  // isn't a trading page
  expect(installHintAllowedOn('/perpsx')).toBe(true);
  expect(installHintAllowedOn('/options-guide')).toBe(true);
});
