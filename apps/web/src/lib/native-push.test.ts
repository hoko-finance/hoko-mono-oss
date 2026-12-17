import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import {
  initNativeShell,
  type NativePush,
  type NativePushPermission,
  resetNativeShellForTest,
} from '@/platform';
import { setupDom } from '../test/dom';
import { stubNativePush, stubNativeShell } from '../test/native-shell';
import {
  APP_LOCK_KEY,
  dispatchAppLock,
  getAppLock,
  resetAppLockForTest,
} from './app-lock';
import {
  deviceRegistration,
  foregroundToastOf,
  forgetNativePush,
  handleNativePushTap,
  nativePushPath,
  nativePushStatus,
  RecentIds,
  registerNativePush,
  releaseNativePush,
  resetNativePushForTest,
  setNativePushNavigator,
} from './native-push';
import { providePrivyTokenSource } from './privy-token';

setupDom();
// With Privy configured, api calls wait for a token source that only the
// app's bridge provides
providePrivyTokenSource(async () => 'tok');

const g = globalThis as { __HOKO_PLATFORM__?: string };

const TOKEN = 'AB'.repeat(32);
const PREFS = {
  categories: { fill: true, tpsl: false },
  quietHours: true,
  tzOffsetMinutes: -480,
  timeZone: 'Asia/Shanghai',
};

let calls: { method: string; url: string; body?: unknown }[] = [];
let answer: { status: number; body: unknown } = {
  status: 200,
  body: { ok: true, configured: true },
};
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({
        method: (init?.method ?? 'GET').toUpperCase(),
        url,
        body:
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'content-type': 'application/json' },
      });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  calls = [];
  answer = { status: 200, body: { ok: true, configured: true } };
});
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  localStorage.clear();
  resetNativeShellForTest();
  resetNativePushForTest();
  resetAppLockForTest();
});

/** The iOS app with a push side the test drives */
async function iosApp(
  permission: NativePushPermission,
  overrides: Partial<NativePush> = {},
) {
  g.__HOKO_PLATFORM__ = 'ios';
  const log: string[] = [];
  let state = permission;
  const push = stubNativePush({
    permission: async () => state,
    requestPermission: async () => {
      log.push('ask');
      state = state === 'prompt' ? 'granted' : state;
      return state;
    },
    register: async () => {
      log.push('register');
      return TOKEN;
    },
    environment: async () => 'production',
    ...overrides,
  });
  await initNativeShell('ios', async () => ({
    createCapacitorShell: async () => stubNativeShell({ push }),
  }));
  return { log, deny: () => (state = 'denied') };
}

const devices = () =>
  calls.filter((c) => c.url.includes('/notifications/devices'));

describe('deviceRegistration', () => {
  test('carries the environment the native side reports', () => {
    for (const environment of ['sandbox', 'production'] as const) {
      expect(
        deviceRegistration({
          token: TOKEN,
          environment,
          bundleId: 'finance.hoko.terminal',
          appVersion: '0.1.0',
          preferences: PREFS,
        }),
      ).toEqual({
        platform: 'ios',
        token: TOKEN,
        environment,
        bundleId: 'finance.hoko.terminal',
        appVersion: '0.1.0',
        preferences: PREFS,
      });
    }
  });

  test('leaves out what the shell could not read, and preferences before the refill', () => {
    expect(
      deviceRegistration({
        token: TOKEN,
        environment: 'sandbox',
        bundleId: null,
        appVersion: null,
      }),
    ).toEqual({ platform: 'ios', token: TOKEN, environment: 'sandbox' });
  });
});

describe('registerNativePush', () => {
  test('outside the iOS app: unavailable, nothing sent', async () => {
    expect((await registerNativePush({ ask: true })).kind).toBe('unavailable');
    expect(calls).toEqual([]);
  });

  test('granted: registers and sends token, environment, bundle, version, preferences', async () => {
    const app = await iosApp('granted');
    const s = await registerNativePush({ ask: false, preferences: PREFS });
    expect(s).toEqual({ kind: 'registered', configured: true });
    expect(app.log).toEqual(['register']);
    expect(devices()).toEqual([
      {
        method: 'POST',
        url: expect.stringContaining('/notifications/devices'),
        body: {
          platform: 'ios',
          token: TOKEN,
          environment: 'production',
          bundleId: 'finance.hoko.terminal',
          appVersion: '0.1.0',
          preferences: PREFS,
        },
      },
    ]);
  });

  test('every launch registers again (tokens rotate)', async () => {
    await iosApp('granted');
    await registerNativePush({ ask: false });
    resetNativePushForTest();
    await registerNativePush({ ask: false });
    expect(devices().map((c) => c.method)).toEqual(['POST', 'POST']);
  });

  test('never asked: reported, not asked, unless asked to', async () => {
    const app = await iosApp('prompt');
    expect((await registerNativePush({ ask: false })).kind).toBe('prompt');
    expect(app.log).toEqual([]);
    expect(calls).toEqual([]);
    expect((await registerNativePush({ ask: true })).kind).toBe('registered');
    expect(app.log).toEqual(['ask', 'register']);
  });

  test('denied: no dialog (iOS would not show one), nothing registered', async () => {
    const app = await iosApp('denied');
    expect((await registerNativePush({ ask: true })).kind).toBe('denied');
    expect(app.log).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('the server has no APNs key yet: registered, not configured', async () => {
    answer = { status: 200, body: { ok: true, configured: false } };
    await iosApp('granted');
    expect(await registerNativePush({ ask: false })).toEqual({
      kind: 'registered',
      configured: false,
    });
  });

  test('APNs refuses / the api fails: failed with the reason', async () => {
    await iosApp('granted', {
      register: async () => {
        throw new Error('no valid aps-environment');
      },
    });
    const s = await registerNativePush({ ask: false });
    expect(s.kind).toBe('failed');
    expect(s.kind === 'failed' && s.detail).toContain('aps-environment');
    expect(calls).toEqual([]);

    resetNativeShellForTest();
    await iosApp('granted');
    answer = { status: 500, body: {} };
    expect((await registerNativePush({ ask: false })).kind).toBe('failed');
  });
});

describe('releaseNativePush', () => {
  test('logout deletes the token the server was given', async () => {
    const app = await iosApp('granted');
    await registerNativePush({ ask: false });
    calls = [];
    await releaseNativePush();
    expect(devices()).toEqual([
      {
        method: 'DELETE',
        url: expect.stringContaining('/notifications/devices'),
        body: { platform: 'ios', token: TOKEN },
      },
    ]);
    expect(app.log).toEqual(['register']);
    expect(nativePushStatus().kind).toBe('idle');
  });

  test('logout before this launch registered: fetches the token to delete it', async () => {
    const app = await iosApp('granted');
    await releaseNativePush();
    expect(app.log).toEqual(['register']);
    expect(devices().map((c) => c.method)).toEqual(['DELETE']);
  });

  test('no permission: nothing to delete', async () => {
    await iosApp('denied');
    await releaseNativePush();
    expect(calls).toEqual([]);
  });

  test('account deletion only forgets: the server already dropped the rows', async () => {
    await iosApp('granted');
    await registerNativePush({ ask: false });
    calls = [];
    forgetNativePush();
    expect(nativePushStatus().kind).toBe('idle');
    expect(calls).toEqual([]);
  });
});

describe('nativePushPath', () => {
  test('in-app paths pass with query and hash', () => {
    expect(nativePushPath('/perps?symbol=BTC-USDT-PERP#tpsl')).toBe(
      '/perps?symbol=BTC-USDT-PERP#tpsl',
    );
    expect(nativePushPath('/notifications')).toBe('/notifications');
  });

  test('anything leading out of the app opens the notification center', () => {
    for (const raw of [
      'https://evil.example/phish',
      '//evil.example/x',
      'capacitor://evil/x',
      'javascript:alert(1)',
      '/\t/evil.example',
      'perps',
      '',
      42,
      null,
      undefined,
    ]) {
      expect(nativePushPath(raw)).toBe('/notifications');
    }
  });
});

describe('tap → page', () => {
  test('opens the push’s page through the router', async () => {
    const went: string[] = [];
    setNativePushNavigator((p) => went.push(p));
    handleNativePushTap({ id: '1', data: { url: '/positions' } });
    handleNativePushTap({ id: '2', data: { url: 'https://evil.example' } });
    expect(went).toEqual(['/positions', '/notifications']);
  });

  test('a tap before the router (cold start) waits for it', () => {
    handleNativePushTap({ id: '1', data: { url: '/perps' } });
    const went: string[] = [];
    setNativePushNavigator((p) => went.push(p));
    expect(went).toEqual(['/perps']);
  });

  test('behind the app lock: lands after unlock, not before', async () => {
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    expect(getAppLock().locked).toBe(true);
    const went: string[] = [];
    setNativePushNavigator((p) => went.push(p));
    handleNativePushTap({ id: '1', data: { url: '/perps' } });
    handleNativePushTap({ id: '2', data: { url: '/positions' } });
    expect(went).toEqual([]);
    dispatchAppLock({ type: 'unlocked', at: Date.now() });
    // The newer tap replaced the one still waiting
    expect(went).toEqual(['/positions']);
  });

  test('the tap that launched the app: held for the router and the lock, opened once', () => {
    // Cold start: the native relay hands the launch tap to the first
    // listener, which may come before the router and while the lock is up
    g.__HOKO_PLATFORM__ = 'ios';
    localStorage.setItem(APP_LOCK_KEY, '1');
    const launch = { id: 'launch-1', data: { url: '/notifications' } };
    handleNativePushTap(launch);
    const went: string[] = [];
    setNativePushNavigator((p) => went.push(p));
    expect(went).toEqual([]);
    dispatchAppLock({ type: 'unlocked', at: Date.now() });
    expect(went).toEqual(['/notifications']);
    // The same delivery again (a listener re-attached after a remount, a
    // native replay) opens nothing a second time
    handleNativePushTap(launch);
    expect(went).toEqual(['/notifications']);
    // A different push is a new tap
    handleNativePushTap({ id: 'launch-2', data: { url: '/perps' } });
    expect(went).toEqual(['/notifications', '/perps']);
  });
});

describe('foreground toasts', () => {
  const push = (id: string, data: Record<string, unknown>) => ({
    id,
    title: 'Filled',
    body: 'BTC 0.1',
    data,
  });

  test('the same delivery twice shows once', () => {
    const seen = new RecentIds();
    const m = push('a', { tag: 'fill:1', timestamp: 100, url: '/perps' });
    expect(foregroundToastOf(m, seen)).toEqual({
      toastId: 'native-push:fill:1',
      title: 'Filled',
      body: 'BTC 0.1',
      path: '/perps',
    });
    expect(foregroundToastOf({ ...m, id: 'b' }, seen)).toBeNull();
  });

  test('a newer push with the same tag reuses the toast id (replaces it)', () => {
    const seen = new RecentIds();
    const a = foregroundToastOf(push('a', { tag: 't', timestamp: 1 }), seen);
    const b = foregroundToastOf(push('b', { tag: 't', timestamp: 2 }), seen);
    expect(a?.toastId).toBe('native-push:t');
    expect(b?.toastId).toBe('native-push:t');
  });

  test('without a tag: one per delivery, unsafe url to the notification center', () => {
    const seen = new RecentIds();
    const a = foregroundToastOf(
      push('a', { url: 'https://evil.example' }),
      seen,
    );
    expect(a?.toastId).toBe('native-push:a');
    expect(a?.path).toBe('/notifications');
    expect(foregroundToastOf(push('a', {}), seen)).toBeNull();
    expect(foregroundToastOf(push('b', {}), seen)?.toastId).toBe(
      'native-push:b',
    );
  });
});
