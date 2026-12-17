import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ToastContainer } from 'react-toastify';
import { t } from '@/i18n';
import { resetAppLockForTest } from '@/lib/app-lock';
import { registerNativePush, resetNativePushForTest } from '@/lib/native-push';
import { resetNotificationSyncForTest } from '@/lib/notifications';
import { providePrivyTokenSource } from '@/lib/privy-token';
import {
  initNativeShell,
  type NativePush,
  type NativePushMessage,
  type NativePushPermission,
  resetNativeShellForTest,
} from '@/platform';
import { setupDom } from '../test/dom';
import { stubNativePush, stubNativeShell } from '../test/native-shell';

// notification-settings → lib/pwa imports Vite's virtual module, which
// exists only under Vite (same stub as paper-branding.test.tsx)
mock.module('virtual:pwa-register/react', () => ({
  useRegisterSW: () => ({
    needRefresh: [false, () => {}],
    offlineReady: [false, () => {}],
    updateServiceWorker: async () => {},
  }),
}));
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { NativePushRuntime } = await import('./native-push-runtime');
const { NativePushCard, nativePushCard } = await import(
  './notification-settings'
);

/**
 * The iOS app's push (#2343) as the user meets it: the settings card for
 * each registration state, and taps / foreground pushes through the runtime.
 */

setupDom();
providePrivyTokenSource(async () => 'tok');

const g = globalThis as { __HOKO_PLATFORM__?: string };
let configured = true;
const posted: unknown[] = [];
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && typeof init.body === 'string') {
        posted.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ ok: true, configured }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
// The launch registration waits for the preference refill; an earlier file
// in the same bun test process may already have marked it done, and then the
// runtime registers on mount on its own (#2401's CI: two registrations where
// one was expected). Every test starts unhydrated, the first one included
beforeEach(() => {
  resetNotificationSyncForTest();
});

afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  configured = true;
  posted.length = 0;
  resetNativeShellForTest();
  resetNativePushForTest();
  // The runtime reads the lock (taps wait for it): leave no cached state
  // for the next file's cold start
  resetAppLockForTest();
});

async function iosApp(
  permission: NativePushPermission,
  overrides: Partial<NativePush> = {},
) {
  g.__HOKO_PLATFORM__ = 'ios';
  let state = permission;
  const opened: string[] = [];
  const push = stubNativePush({
    permission: async () => state,
    requestPermission: async () => {
      if (state === 'prompt') state = 'granted';
      return state;
    },
    openSettings: async () => {
      opened.push('settings');
    },
    ...overrides,
  });
  await initNativeShell('ios', async () => ({
    createCapacitorShell: async () => stubNativeShell({ push }),
  }));
  return { opened };
}

function wrap(children: ReactNode, path = '/') {
  const client = new QueryClient();
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

describe('settings card', () => {
  test('each state says what to do', () => {
    expect(nativePushCard({ kind: 'prompt' }).action).toBe('enable');
    expect(nativePushCard({ kind: 'denied' }).action).toBe('settings');
    expect(nativePushCard({ kind: 'failed' }).action).toBe('retry');
    expect(nativePushCard({ kind: 'registered', configured: true })).toEqual({
      title: 'notify-native-push-on-title',
      tone: 'up',
      desc: 'notify-native-push-on-desc',
      action: 'test',
    });
    expect(nativePushCard({ kind: 'registered', configured: false })).toEqual({
      title: 'notify-native-push-on-title',
      tone: 'warning',
      desc: 'notify-native-push-not-configured',
      action: null,
    });
  });

  test('denied: points to iOS Settings and opens it', async () => {
    const app = await iosApp('denied');
    await registerNativePush({ ask: false });
    const { container } = render(wrap(<NativePushCard />));
    const card = within(container);
    card.getByText(t('notify-native-push-denied-title'));
    card.getByText(t('notify-native-push-denied-desc'));
    fireEvent.click(
      card.getByRole('button', { name: t('notify-native-push-open-settings') }),
    );
    await waitFor(() => expect(app.opened).toEqual(['settings']));
  });

  test('server not configured: says push is not available yet', async () => {
    configured = false;
    await iosApp('granted');
    await registerNativePush({ ask: false });
    const { container } = render(wrap(<NativePushCard />));
    within(container).getByText(t('notify-native-push-not-configured'));
    expect(within(container).queryAllByRole('button')).toEqual([]);
  });

  test('granted and configured: on, with a server test', async () => {
    await iosApp('granted');
    await registerNativePush({ ask: false });
    const { container } = render(wrap(<NativePushCard />));
    within(container).getByText(t('notify-native-push-on-title'));
    within(container).getByRole('button', {
      name: t('notify-native-push-test'),
    });
  });

  test('never asked: the button asks, then registers with preferences', async () => {
    await iosApp('prompt');
    const { container } = render(wrap(<NativePushCard />));
    const card = within(container);
    const button = await card.findByRole('button', {
      name: t('notify-native-push-enable'),
    });
    fireEvent.click(button);
    await card.findByText(t('notify-native-push-on-title'));
    expect(posted).toEqual([
      expect.objectContaining({
        platform: 'ios',
        environment: 'sandbox',
        preferences: expect.objectContaining({ quietHours: true }),
      }),
    ]);
  });
});

describe('runtime', () => {
  function Where() {
    const loc = useLocation();
    return <div data-testid='where'>{loc.pathname + loc.search}</div>;
  }

  async function withRuntime(
    path = '/',
    permission: NativePushPermission = 'denied',
    overrides: Partial<NativePush> = {},
  ) {
    let tapped: ((m: NativePushMessage) => void) | undefined;
    let received: ((m: NativePushMessage) => void) | undefined;
    // Permission denied keeps the launch registration out of the way
    await iosApp(permission, {
      onTapped: async (h) => {
        tapped = h;
        return () => {};
      },
      onReceived: async (h) => {
        received = h;
        return () => {};
      },
      ...overrides,
    });
    const view = render(
      wrap(
        <>
          <NativePushRuntime />
          <Where />
          <ToastContainer />
        </>,
        path,
      ),
    );
    await waitFor(() => expect(tapped && received).toBeTruthy());
    return {
      where: () => within(view.container).getByTestId('where').textContent,
      tap: (m: NativePushMessage) => act(() => tapped?.(m)),
      receive: (m: NativePushMessage) => act(() => received?.(m)),
      view,
    };
  }

  const fill = (timestamp: number): NativePushMessage => ({
    id: `req-${timestamp}`,
    title: 'Filled',
    body: 'BTC 0.1',
    data: { url: '/perps?symbol=BTC', tag: 'fill:1', timestamp },
  });

  test('listeners do not wait for a token: an unsigned build never gets one', async () => {
    let registerCalls = 0;
    const r = await withRuntime('/', 'granted', {
      // The simulator without a push entitlement: APNs never hands one out
      register: async () => {
        registerCalls += 1;
        throw new Error('no valid aps-environment entitlement');
      },
    });
    // The registration fails (the runtime's own waits for the preference
    // refill; this is the same call, run now)
    expect((await registerNativePush({ ask: false })).kind).toBe('failed');
    expect(registerCalls).toBe(1);
    r.receive(fill(1));
    await within(r.view.container).findByText('Filled');
    r.tap({ id: 't', data: { url: '/positions' } });
    await waitFor(() => expect(r.where()).toBe('/positions'));
  });

  test('in the foreground: a toast, once per delivery, opening the page', async () => {
    const r = await withRuntime();
    const page = within(r.view.container);
    r.receive(fill(1));
    await page.findByText('Filled');
    within(r.view.container).getByText('BTC 0.1');
    // The same delivery again (a listener re-attached, a redelivery)
    r.receive({ ...fill(1), id: 'other-request' });
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(page.getAllByText('Filled')).toHaveLength(1);
    fireEvent.click(page.getByText('Filled'));
    await waitFor(() => expect(r.where()).toBe('/perps?symbol=BTC'));
  });

  test('a tap opens the push’s page in place', async () => {
    const r = await withRuntime();
    r.tap({ id: '1', data: { url: '/perps?symbol=ETH' } });
    await waitFor(() => expect(r.where()).toBe('/perps?symbol=ETH'));
  });

  test('a tap never leaves the app', async () => {
    const r = await withRuntime('/perps');
    r.tap({ id: '1', data: { url: 'https://evil.example/x' } });
    await waitFor(() => expect(r.where()).toBe('/notifications'));
  });

  test('outside the iOS app nothing is wired', () => {
    const { container } = render(wrap(<NativePushRuntime />));
    expect(container.innerHTML).toBe('');
  });
});
