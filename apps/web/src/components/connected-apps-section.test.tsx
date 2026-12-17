import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import type { OAuthGrantView } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { setupDom } from '../test/dom';

/**
 * Settings › Connected apps (#2202): each grant named the way the consent
 * page named it (verified host, or an unverified self-declared name), its
 * redirect host, scopes and dates; revoking always asks first.
 */

mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { ConnectedAppsSection } = await import('./connected-apps-section');
const { t } = await import('../i18n');

setupDom();

const DAY = 86_400_000;
const NOW = Date.now();

function grant(i: number, over: Partial<OAuthGrantView> = {}): OAuthGrantView {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    client: {
      kind: 'cimd',
      verified: true,
      name: 'Claude',
      clientIdHost: 'claude.ai',
    },
    redirectHost: 'claude.ai',
    scopes: ['read'],
    createdAt: NOW - 3 * DAY,
    lastUsedAt: null,
    ...over,
  };
}

let grants: OAuthGrantView[] = [];
const calls: { method: string; url: string }[] = [];

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });
      const json = (status: number, b: unknown) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (!url.includes('/oauth/grants')) return json(404, {});
      if (method === 'GET') return json(200, { grants });
      if (method === 'DELETE') {
        const id = url.split('/').pop();
        grants = grants.filter((g) => g.id !== id);
        return json(200, { ok: true });
      }
      return json(405, {});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  grants = [];
  calls.length = 0;
});

function open() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <ConnectedAppsSection />
    </QueryClientProvider>,
  );
  return { section: within(r.container), body: within(document.body) };
}

const rows = (section: ReturnType<typeof within>) =>
  section.getAllByTestId('oauth-grant-row') as HTMLElement[];

describe('ConnectedAppsSection', () => {
  test('empty state', async () => {
    const { section } = open();
    await waitFor(() => section.getByText(t('oauth-apps-empty')));
    expect(section.queryAllByTestId('oauth-grant-row')).toHaveLength(0);
  });

  test('verified host vs unverified name, redirect host, scopes, last used', async () => {
    grants = [
      grant(1, { scopes: ['read', 'read:notes'], lastUsedAt: NOW - DAY }),
      grant(2, {
        client: {
          kind: 'dcr',
          verified: false,
          name: 'My Agent',
          clientIdHost: null,
        },
        redirectHost: '127.0.0.1:33418',
      }),
    ];
    const { section } = open();
    await waitFor(() => expect(rows(section)).toHaveLength(2));
    const [a, b] = rows(section) as [HTMLElement, HTMLElement];

    expect(within(a).getByText('claude.ai')).toBeTruthy();
    expect(within(a).getByText('Claude')).toBeTruthy();
    expect(within(a).queryByText(t('oauth-consent-unverified'))).toBeNull();
    expect(
      within(a).getByText(t('oauth-apps-redirect', { host: 'claude.ai' })),
    ).toBeTruthy();
    expect(within(a).getByText(t('api-key-scope-notes'))).toBeTruthy();
    expect(within(a).queryByText(t('api-key-never-used'))).toBeNull();

    expect(within(b).getByText('My Agent')).toBeTruthy();
    expect(within(b).getByText(t('oauth-consent-unverified'))).toBeTruthy();
    expect(
      within(b).getByText(
        t('oauth-apps-redirect', { host: '127.0.0.1:33418' }),
      ),
    ).toBeTruthy();
    expect(within(b).getByText(t('api-key-never-used'))).toBeTruthy();
    expect(within(b).queryByText(t('api-key-scope-notes'))).toBeNull();
  });

  test('revoke asks first; cancel sends nothing, confirm revokes', async () => {
    grants = [grant(1), grant(2)];
    const { section, body } = open();
    await waitFor(() => expect(rows(section)).toHaveLength(2));
    const revokeFirst = () =>
      within(rows(section)[0] as HTMLElement).getByRole('button', {
        name: t('oauth-apps-revoke'),
      });
    const deletes = () => calls.filter((c) => c.method === 'DELETE');

    fireEvent.click(revokeFirst());
    const dialog = body.getByRole('alertdialog');
    expect(dialog.getAttribute('aria-label')).toBe(
      t('oauth-apps-revoke-title', { name: 'claude.ai' }),
    );
    fireEvent.click(
      body.getByRole('button', { name: t('oauth-apps-revoke-cancel') }),
    );
    expect(body.queryByRole('alertdialog')).toBeNull();
    expect(deletes()).toHaveLength(0);

    fireEvent.click(revokeFirst());
    fireEvent.click(
      within(body.getByRole('alertdialog')).getByRole('button', {
        name: t('oauth-apps-revoke'),
      }),
    );
    await waitFor(() => expect(rows(section)).toHaveLength(1));
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]?.url.endsWith(`/oauth/grants/${grant(1).id}`)).toBe(
      true,
    );
    expect(body.queryByRole('alertdialog')).toBeNull();
    // Let the mutation's last re-render land before the file's DOM goes
    // away: React schedules that commit's passive effects on a macrotask,
    // and run after `afterAll` unregisters happy-dom they throw
    // "window is not defined"
    await new Promise((r) => setTimeout(r, 20));
  });
});
