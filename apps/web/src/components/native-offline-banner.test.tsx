import { afterEach, describe, expect, test } from 'bun:test';
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { t } from '@/i18n';
import { initNativeShell, resetNativeShellForTest } from '@/platform';
import { setupDom } from '../test/dom';
import { stubNativeShell } from '../test/native-shell';
import {
  NativeOfflineBanner,
  recoverAfterReconnect,
} from './native-offline-banner';

setupDom();

afterEach(() => {
  resetNativeShellForTest();
  onlineManager.setOnline(true);
});

/** An iOS shell whose network the test drives */
async function iosShell() {
  let report: ((connected: boolean) => void) | undefined;
  const shell = stubNativeShell({
    watchNetwork: async (onChange) => {
      report = onChange;
      return () => {
        report = undefined;
      };
    },
  });
  await initNativeShell('ios', async () => ({
    createCapacitorShell: async () => shell,
  }));
  return { set: (c: boolean) => report?.(c) };
}

function mount(platformIos: boolean) {
  (globalThis as { __HOKO_PLATFORM__?: string }).__HOKO_PLATFORM__ = platformIos
    ? 'ios'
    : undefined;
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <NativeOfflineBanner graceMs={0} />
    </QueryClientProvider>,
  );
  return { view, client };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const bannerText = t('shell-offline-reconnect-automatically');

describe('NativeOfflineBanner (#2340)', () => {
  test('a browser renders nothing and leaves onlineManager alone', async () => {
    const { view } = mount(false);
    await act(() => tick());
    expect(view.container.textContent).toBe('');
    expect(onlineManager.isOnline()).toBe(true);
  });

  test('iOS: offline shows the banner, back online removes it', async () => {
    const net = await iosShell();
    const { view } = mount(true);
    await act(() => tick());
    await act(async () => {
      net.set(false);
      await tick();
    });
    expect(view.container.textContent).toBe(bannerText);
    expect(onlineManager.isOnline()).toBe(false);
    await act(async () => {
      net.set(true);
      await tick();
    });
    expect(view.container.textContent).toBe('');
    expect(onlineManager.isOnline()).toBe(true);
    (globalThis as { __HOKO_PLATFORM__?: string }).__HOKO_PLATFORM__ =
      undefined;
  });
});

describe('recoverAfterReconnect', () => {
  test('reconnects the socket and refetches only failed active queries', async () => {
    const client = new QueryClient();
    let reconnects = 0;
    const seen: string[] = [];
    const orig = client.refetchQueries.bind(client);
    client.refetchQueries = ((filters) => {
      const pred = (filters as { predicate?: (q: unknown) => boolean })
        .predicate;
      seen.push(
        `${(filters as { type?: string }).type} ${pred?.({ state: { status: 'error' } })} ${pred?.({ state: { status: 'success' } })}`,
      );
      return orig(filters);
    }) as typeof client.refetchQueries;
    recoverAfterReconnect(client, {
      reconnectNow: () => {
        reconnects += 1;
      },
    });
    expect(reconnects).toBe(1);
    expect(seen).toEqual(['active true false']);
  });
});
