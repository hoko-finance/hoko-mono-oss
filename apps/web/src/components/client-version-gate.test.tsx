import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';
import type { ClientVersions } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, within } from '@testing-library/react';
import { setupDom } from '../test/dom';

setupDom();

const { ClientVersionGate, CLIENT_VERSION_KEY } = await import(
  './client-version-gate'
);
const { t } = await import('@/i18n');

let fetchCalls = 0;
const realFetch = globalThis.fetch;
beforeAll(() => {
  // Data is seeded into the cache; any request is counted, never sent
  globalThis.fetch = Object.assign(
    async () => {
      fetchCalls += 1;
      return new Response('{}', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const g = globalThis as { __HOKO_PLATFORM__?: string };
afterEach(() => {
  g.__HOKO_PLATFORM__ = undefined;
  window.hokoDesktop = undefined;
  fetchCalls = 0;
  localStorage.clear();
});

const NONE = { min: null, latest: null, url: null };
const POLICY: ClientVersions = {
  ios: NONE,
  android: NONE,
  desktop: {
    min: '1.2.0',
    latest: '1.5.0',
    url: 'https://downloads.example.com/',
  },
};

function mount(versions?: ClientVersions) {
  const client = new QueryClient({
    // 'always' like providers.tsx
    defaultOptions: { queries: { retry: false, networkMode: 'always' } },
  });
  if (versions) client.setQueryData(CLIENT_VERSION_KEY, versions);
  const view = render(
    <QueryClientProvider client={client}>
      <ClientVersionGate />
    </QueryClientProvider>,
  );
  return { ...view, client };
}

function desktop(version?: string) {
  window.hokoDesktop = { platform: 'electron', version };
}

describe('ClientVersionGate', () => {
  test('web platform never checks', async () => {
    const { container, client } = mount();
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    // No query was even created, let alone sent
    expect(client.getQueryCache().find({ queryKey: CLIENT_VERSION_KEY })).toBe(
      undefined,
    );
    expect(fetchCalls).toBe(0);
  });

  test('native without a cached policy starts a check, shows nothing meanwhile', async () => {
    desktop('1.0.0');
    const { container, client } = mount();
    await act(async () => {});
    // The request itself waits on the auth token first (lib/api.ts), so
    // look at the query rather than the wire
    expect(client.isFetching({ queryKey: CLIENT_VERSION_KEY })).toBe(1);
    // Nothing known yet: fail open
    expect(container.innerHTML).toBe('');
    // Abort it so the pending request can't outlive this file
    await client.cancelQueries();
  });

  test('nothing configured → nothing shown', () => {
    desktop('0.0.1');
    const { container } = mount({ ...POLICY, desktop: NONE });
    expect(container.innerHTML).toBe('');
  });

  test('below min → blocking page with the download link', () => {
    desktop('1.1.0');
    const { container } = mount(POLICY);
    const page = within(container).getByRole('alertdialog');
    expect(within(page).getByRole('heading').textContent).toBe(
      t('shell-app-update-required'),
    );
    expect(
      within(page).getByRole('button', { name: t('shell-app-update-go') }),
    ).toBeTruthy();
  });

  test('blocking page without a url still blocks, with no dead button', () => {
    desktop('1.1.0');
    const { container } = mount({
      ...POLICY,
      desktop: { ...POLICY.desktop, url: null },
    });
    const page = within(container).getByRole('alertdialog');
    expect(within(page).queryByRole('button')).toBeNull();
  });

  test('below latest only → dismissible hint, not a block', () => {
    desktop('1.3.0');
    const { container } = mount(POLICY);
    expect(within(container).queryByRole('alertdialog')).toBeNull();
    const hint = within(container).getByRole('status');
    expect(
      within(hint).getByText(
        t('shell-app-update-available', { latest: '1.5.0' }),
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(hint).getByRole('button', { name: t('shell-later') }),
    );
    expect(container.innerHTML).toBe('');
  });

  test('a dismissed hint stays quiet for that latest only', () => {
    desktop('1.3.0');
    localStorage.setItem('hoko-app-update-dismissed', '1.5.0');
    const first = mount(POLICY);
    expect(first.container.innerHTML).toBe('');
    first.unmount();
    const { container } = mount({
      ...POLICY,
      desktop: { ...POLICY.desktop, latest: '1.6.0' },
    });
    expect(within(container).getByRole('status')).toBeTruthy();
  });

  test('up to date → nothing shown', () => {
    desktop('1.5.0');
    const { container } = mount(POLICY);
    expect(container.innerHTML).toBe('');
  });

  test('shell that reports no version is never blocked', () => {
    desktop(undefined);
    const { container } = mount(POLICY);
    expect(container.innerHTML).toBe('');
  });

  test('a mobile shell reads its own platform', () => {
    g.__HOKO_PLATFORM__ = 'ios';
    // No native version bridge for iOS yet (shell issue): never blocks
    const { container } = mount({
      ...POLICY,
      ios: { min: '9.0.0', latest: null, url: null },
    });
    expect(container.innerHTML).toBe('');
  });
});
