import { afterEach, describe, expect, mock, test } from 'bun:test';
import { setupDom } from '../test/dom';
import { stubNativeShell } from '../test/native-shell';
import { detectPlatform } from './detect';
import {
  appLockShell,
  appVersion,
  canOpenChartWindow,
  desktopShortcut,
  focusAppWindow,
  getPlatform,
  haptic,
  hasTrayPrice,
  hideLaunchScreen,
  initNativeShell,
  isDesktopMainWindow,
  isPopoutWindow,
  isPrimaryAppWindow,
  loginMethods,
  nativePushShell,
  openChartWindow,
  openExternal,
  platformCapabilities,
  resetNativeShellForTest,
  setStatusBarTheme,
  setTrayPrice,
  watchNativeNetwork,
} from './index';
import type { NativeShell } from './types';

setupDom();

/*
  The build flag is the `define` constant `__HOKO_PLATFORM__`; under bun it
  is a plain global, so tests set it on globalThis.
*/
const g = globalThis as { __HOKO_PLATFORM__?: string };
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  window.hokoDesktop = undefined;
  resetNativeShellForTest();
});

/** A recording stand-in for the Capacitor shell */
function fakeShell(version: string | null) {
  const calls: string[] = [];
  let network: ((connected: boolean) => void) | undefined;
  const shell: NativeShell = stubNativeShell({
    version,
    openExternal: async (url) => {
      calls.push(`open ${url}`);
    },
    setStatusBarDark: async (dark) => {
      calls.push(`statusbar ${dark ? 'dark' : 'light'}`);
    },
    hideLaunchScreen: async () => {
      calls.push('hide');
    },
    haptic: async (kind) => {
      calls.push(`haptic ${kind}`);
    },
    watchNetwork: async (onChange) => {
      calls.push('watch');
      // The plugin answers over the bridge: never within the call
      await Promise.resolve();
      network = onChange;
      onChange(true);
      return () => {
        calls.push('unwatch');
        network = undefined;
      };
    },
  });
  return {
    calls,
    /** Report a connection change, as the network plugin would */
    setConnected: (connected: boolean) => network?.(connected),
    load: async () => ({ createCapacitorShell: async () => shell }),
  };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('detectPlatform', () => {
  test('nothing set is web', () => {
    expect(
      detectPlatform({ buildPlatform: undefined, desktopMarker: undefined }),
    ).toBe('web');
  });

  test('the build flag names iOS / Android', () => {
    expect(
      detectPlatform({ buildPlatform: 'ios', desktopMarker: undefined }),
    ).toBe('ios');
    expect(
      detectPlatform({ buildPlatform: 'android', desktopMarker: undefined }),
    ).toBe('android');
  });

  test('a build-time electron / web / typo is ignored (Electron runs the web build)', () => {
    for (const buildPlatform of ['electron', 'web', 'IOS', '']) {
      expect(detectPlatform({ buildPlatform, desktopMarker: undefined })).toBe(
        'web',
      );
    }
  });

  test('the runtime desktop marker is Electron', () => {
    expect(
      detectPlatform({
        buildPlatform: undefined,
        desktopMarker: { platform: 'electron' },
      }),
    ).toBe('electron');
  });

  test('a malformed marker falls back to web', () => {
    for (const desktopMarker of [
      null,
      true,
      'electron',
      {},
      { platform: 'web' },
    ]) {
      expect(detectPlatform({ buildPlatform: undefined, desktopMarker })).toBe(
        'web',
      );
    }
  });

  test('the mobile build flag wins over a stray marker', () => {
    expect(
      detectPlatform({
        buildPlatform: 'ios',
        desktopMarker: { platform: 'electron' },
      }),
    ).toBe('ios');
  });
});

describe('getPlatform', () => {
  test('a plain browser page is web', () => {
    g.__HOKO_PLATFORM__ = undefined;
    expect(getPlatform()).toBe('web');
  });

  test('recognizes the preload marker at runtime, and drops back without it', () => {
    g.__HOKO_PLATFORM__ = undefined;
    window.hokoDesktop = { platform: 'electron', version: '1.2.3' };
    expect(getPlatform()).toBe('electron');
    window.hokoDesktop = undefined;
    expect(getPlatform()).toBe('web');
  });

  test('reads the build flag', () => {
    g.__HOKO_PLATFORM__ = 'android';
    expect(getPlatform()).toBe('android');
  });
});

describe('loginMethods', () => {
  test('web keeps email + Google', () => {
    expect(loginMethods('web')).toEqual(['email', 'google']);
  });

  test('every native shell is email only', () => {
    for (const p of ['electron', 'ios', 'android'] as const) {
      expect(loginMethods(p)).toEqual(['email']);
    }
  });

  test('follows the detected platform by default', () => {
    g.__HOKO_PLATFORM__ = undefined;
    expect(loginMethods()).toEqual(['email', 'google']);
    window.hokoDesktop = { platform: 'electron' };
    expect(loginMethods()).toEqual(['email']);
  });
});

describe('platformCapabilities', () => {
  test('web has everything it had before', () => {
    expect(platformCapabilities('web')).toEqual({
      serviceWorker: true,
      webPush: true,
      nativePush: false,
      liveNotifications: false,
      installHint: true,
      appLock: false,
    });
  });

  test('native push is the iOS app only (#2343; Android is #2386)', () => {
    expect(platformCapabilities('ios').nativePush).toBe(true);
    for (const p of ['web', 'electron', 'android'] as const) {
      expect(platformCapabilities(p).nativePush).toBe(false);
    }
  });

  test('Electron keeps the SW but has no Web Push', () => {
    expect(platformCapabilities('electron')).toMatchObject({
      serviceWorker: true,
      webPush: false,
    });
  });

  test('only Electron shows live notifications from the page (#2336)', () => {
    expect(platformCapabilities('electron').liveNotifications).toBe(true);
    for (const p of ['web', 'ios', 'android'] as const) {
      expect(platformCapabilities(p).liveNotifications).toBe(false);
    }
  });

  test('iOS / Android register no SW', () => {
    for (const p of ['ios', 'android'] as const) {
      expect(platformCapabilities(p)).toMatchObject({
        serviceWorker: false,
        webPush: false,
        installHint: false,
      });
    }
  });
});

describe('appVersion', () => {
  test('web has no shell version', () => {
    expect(appVersion('web').shell).toBeNull();
  });

  test('Electron reports the preload version', () => {
    window.hokoDesktop = { platform: 'electron', version: '0.4.0' };
    expect(appVersion('electron').shell).toBe('0.4.0');
  });
});

describe('openExternal', () => {
  test('web opens a new tab exactly as before', () => {
    const open = mock(() => null);
    const prev = window.open;
    window.open = open as unknown as typeof window.open;
    try {
      openExternal('https://t.me/x', 'web');
    } finally {
      window.open = prev;
    }
    expect(open.mock.calls).toEqual([
      ['https://t.me/x', '_blank', 'noopener'] as never,
    ]);
  });

  test('Electron hands the URL to the preload', async () => {
    const calls: string[] = [];
    window.hokoDesktop = {
      platform: 'electron',
      openExternal: (url) => {
        calls.push(url);
      },
    };
    const open = mock(() => null);
    const prev = window.open;
    window.open = open as unknown as typeof window.open;
    try {
      openExternal('https://t.me/x', 'electron');
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      window.open = prev;
    }
    expect(calls).toEqual(['https://t.me/x']);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('focusAppWindow', () => {
  test('Electron asks the preload (main process restores and focuses)', async () => {
    let asked = 0;
    window.hokoDesktop = {
      platform: 'electron',
      focusWindow: () => {
        asked += 1;
      },
    };
    const focus = mock(() => {});
    const prev = window.focus;
    window.focus = focus as unknown as typeof window.focus;
    try {
      focusAppWindow('electron');
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      window.focus = prev;
    }
    expect(asked).toBe(1);
    expect(focus).not.toHaveBeenCalled();
  });

  test('an older shell without focusWindow, and the web, fall back to window.focus()', () => {
    window.hokoDesktop = { platform: 'electron' };
    const focus = mock(() => {});
    const prev = window.focus;
    window.focus = focus as unknown as typeof window.focus;
    try {
      focusAppWindow('electron');
      focusAppWindow('web');
    } finally {
      window.focus = prev;
    }
    expect(focus).toHaveBeenCalledTimes(2);
  });
});

describe('desktop windows (#2338)', () => {
  test('a browser tab and an older shell are the primary window', () => {
    expect(isPrimaryAppWindow()).toBe(true);
    expect(isPopoutWindow()).toBe(false);
    window.hokoDesktop = { platform: 'electron' };
    expect(isPrimaryAppWindow()).toBe(true);
    window.hokoDesktop = { platform: 'electron', windowRole: 'main' };
    expect(isPrimaryAppWindow()).toBe(true);
  });

  test('a popped-out chart window is not the primary window', () => {
    window.hokoDesktop = { platform: 'electron', windowRole: 'popout' };
    expect(isPrimaryAppWindow()).toBe(false);
    expect(isPopoutWindow()).toBe(true);
  });

  test('the desktop main window: neither a browser tab nor a popped-out one', () => {
    expect(isDesktopMainWindow()).toBe(false);
    window.hokoDesktop = { platform: 'electron' };
    expect(isDesktopMainWindow()).toBe(true);
    window.hokoDesktop = { platform: 'electron', windowRole: 'main' };
    expect(isDesktopMainWindow()).toBe(true);
    window.hokoDesktop = { platform: 'electron', windowRole: 'popout' };
    expect(isDesktopMainWindow()).toBe(false);
  });

  test('a mobile build ignores a stray desktop marker', () => {
    g.__HOKO_PLATFORM__ = 'ios';
    window.hokoDesktop = { platform: 'electron', windowRole: 'popout' };
    expect(isPrimaryAppWindow()).toBe(true);
    expect(canOpenChartWindow()).toBe(false);
  });

  test('capabilities follow the bridge methods; none in a browser', async () => {
    expect(canOpenChartWindow()).toBe(false);
    expect(hasTrayPrice()).toBe(false);
    expect(desktopShortcut()).toBeUndefined();
    await expect(
      openChartWindow({ symbol: 'okx:BTC-USDT-PERP', timeframe: '5' }),
    ).rejects.toThrow();
    // No bridge: a no-op, not a throw
    setTrayPrice({ symbol: 'BTC', price: '1' });

    const opened: unknown[] = [];
    const ticks: unknown[] = [];
    window.hokoDesktop = {
      platform: 'electron',
      openChartWindow: async (c) => {
        opened.push(c);
      },
      setTrayPrice: async (t) => {
        ticks.push(t);
      },
      getShortcut: async () => ({
        current: null,
        registered: false,
        choices: [],
      }),
      setShortcut: async (a) => ({
        current: a,
        registered: true,
        choices: [],
      }),
    };
    expect(canOpenChartWindow()).toBe(true);
    expect(hasTrayPrice()).toBe(true);
    await openChartWindow({ symbol: 'okx:BTC-USDT-PERP', timeframe: '5' });
    expect(opened).toEqual([{ symbol: 'okx:BTC-USDT-PERP', timeframe: '5' }]);
    setTrayPrice(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(ticks).toEqual([null]);
    const s = await desktopShortcut()?.set('CommandOrControl+Shift+H');
    expect(s?.current).toBe('CommandOrControl+Shift+H');
  });
});

describe('iOS / Android shell (#2339)', () => {
  test('a browser and the desktop app never load the native module', async () => {
    let loaded = 0;
    const load = async () => {
      loaded += 1;
      return fakeShell('1.0.0').load();
    };
    await initNativeShell('web', load);
    await initNativeShell('electron', load);
    expect(loaded).toBe(0);
    expect(appVersion('web').shell).toBeNull();
  });

  test('the app version feeds appVersion (the min-version gate)', async () => {
    expect(appVersion('ios').shell).toBeNull();
    await initNativeShell('ios', fakeShell('0.1.0').load);
    expect(appVersion('ios').shell).toBe('0.1.0');
  });

  test('openExternal, the status bar and the launch screen go to the shell', async () => {
    const { calls, load } = fakeShell('0.1.0');
    await initNativeShell('ios', load);
    const open = mock(() => null);
    const prev = window.open;
    window.open = open as unknown as typeof window.open;
    try {
      openExternal('https://t.me/x', 'ios');
      setStatusBarTheme('dark', 'ios');
      setStatusBarTheme('light', 'ios');
      hideLaunchScreen('ios');
      await flush();
    } finally {
      window.open = prev;
    }
    expect(calls).toEqual([
      'open https://t.me/x',
      'statusbar dark',
      'statusbar light',
      'hide',
    ]);
    expect(open).not.toHaveBeenCalled();
  });

  test('a shell that fails to start leaves the app running on window.open', async () => {
    const error = console.error;
    console.error = () => {};
    try {
      await initNativeShell('ios', async () => {
        throw new Error('no bridge');
      });
    } finally {
      console.error = error;
    }
    expect(appVersion('ios').shell).toBeNull();
    const open = mock(() => null);
    const prev = window.open;
    window.open = open as unknown as typeof window.open;
    try {
      openExternal('https://t.me/x', 'ios');
      setStatusBarTheme('dark', 'ios');
      hideLaunchScreen('ios');
    } finally {
      window.open = prev;
    }
    expect(open).toHaveBeenCalledTimes(1);
  });

  test('external link clicks go to the in-app browser once the shell is up', async () => {
    const { calls, load } = fakeShell('0.1.0');
    await initNativeShell('ios', load);
    const a = document.createElement('a');
    a.href = 'https://example.com/help';
    a.target = '_blank';
    document.body.append(a);
    const e = new MouseEvent('click', { bubbles: true, cancelable: true });
    a.dispatchEvent(e);
    await flush();
    a.remove();
    expect(e.defaultPrevented).toBe(true);
    expect(calls).toEqual(['open https://example.com/help']);
  });
});

describe('haptics and the native network (#2340)', () => {
  test('a browser and the desktop app: haptics do nothing, no network watch', async () => {
    const { calls, load } = fakeShell('0.1.0');
    await initNativeShell('ios', load);
    haptic('success', 'web');
    haptic('error', 'electron');
    expect(watchNativeNetwork(() => {}, 'web')).toBeNull();
    expect(watchNativeNetwork(() => {}, 'electron')).toBeNull();
    await flush();
    expect(calls).toEqual([]);
  });

  test('before the shell is up (or if it failed) nothing is called', () => {
    haptic('snap', 'ios');
    expect(watchNativeNetwork(() => {}, 'ios')).toBeNull();
  });

  test('the iOS app forwards haptics to the shell', async () => {
    const { calls, load } = fakeShell('0.1.0');
    await initNativeShell('ios', load);
    haptic('success', 'ios');
    haptic('error', 'ios');
    haptic('snap', 'ios');
    await flush();
    expect(calls).toEqual(['haptic success', 'haptic error', 'haptic snap']);
  });

  test('the network watch reports changes until stopped', async () => {
    const shell = fakeShell('0.1.0');
    await initNativeShell('ios', shell.load);
    const seen: boolean[] = [];
    const stop = watchNativeNetwork((c) => seen.push(c), 'ios');
    await flush();
    shell.setConnected(false);
    shell.setConnected(true);
    stop?.();
    shell.setConnected(false);
    expect(seen).toEqual([true, false, true]);
    expect(shell.calls).toEqual(['watch', 'unwatch']);
  });

  test('stopped before the shell answered: unsubscribed as soon as it does', async () => {
    const shell = fakeShell('0.1.0');
    await initNativeShell('ios', shell.load);
    const seen: boolean[] = [];
    const stop = watchNativeNetwork((c) => seen.push(c), 'ios');
    stop?.();
    await flush();
    expect(seen).toEqual([]);
    expect(shell.calls).toEqual(['watch', 'unwatch']);
  });
});

describe('app lock seam (#2341)', () => {
  test('only the iOS app offers it', () => {
    expect(platformCapabilities('ios').appLock).toBe(true);
    for (const p of ['web', 'electron', 'android'] as const) {
      expect(platformCapabilities(p).appLock).toBe(false);
    }
  });

  test('no shell elsewhere, or before the shell is up', async () => {
    expect(appLockShell('ios')).toBeNull();
    const { load } = fakeShell('0.1.0');
    await initNativeShell('ios', load);
    expect(appLockShell('web')).toBeNull();
    expect(appLockShell('electron')).toBeNull();
    expect(appLockShell('android')).toBeNull();
    expect(appLockShell('ios')).not.toBeNull();
  });

  test('the app-active watch reports until stopped, even if stopped early', async () => {
    let report: ((active: boolean) => void) | undefined;
    const calls: string[] = [];
    const shell = stubNativeShell({
      watchAppActive: async (onChange) => {
        await Promise.resolve();
        report = onChange;
        return () => {
          calls.push('unwatch');
          report = undefined;
        };
      },
    });
    await initNativeShell('ios', async () => ({
      createCapacitorShell: async () => shell,
    }));
    const lock = appLockShell('ios');
    const seen: boolean[] = [];
    const stop = lock?.watchAppActive((a) => seen.push(a));
    await flush();
    report?.(false);
    report?.(true);
    stop?.();
    expect(seen).toEqual([false, true]);
    expect(calls).toEqual(['unwatch']);

    const early = lock?.watchAppActive(() => seen.push(true));
    early?.();
    await flush();
    expect(calls).toEqual(['unwatch', 'unwatch']);
  });
});

describe('nativePushShell (#2343)', () => {
  test('nothing before the shell is up, or outside the iOS app', async () => {
    expect(nativePushShell('ios')).toBeNull();
    await initNativeShell('ios', fakeShell('0.1.0').load);
    expect(nativePushShell('web')).toBeNull();
    expect(nativePushShell('electron')).toBeNull();
    expect(nativePushShell('android')).toBeNull();
  });

  test('the iOS app gets the shell’s push side and bundle id', async () => {
    await initNativeShell('ios', fakeShell('0.1.0').load);
    const push = nativePushShell('ios');
    expect(push?.bundleId).toBe('finance.hoko.terminal');
    expect(await push?.environment()).toBe('sandbox');
  });
});
