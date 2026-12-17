import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import type { OAuthAuthRequestView } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setupDom } from '../test/dom';

/**
 * The OAuth consent page (#2202): who is asking (verified host vs an
 * unverified self-declared name), where the code goes (loopback warned),
 * what is granted (notes unticked by default, even when requested — and the
 * tick is what decides the approve body), and the dead ends (404 / 409 /
 * 410) that leave nothing to click.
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

const { OAuthConsentPage } = await import('./oauth-consent');
const { t } = await import('../i18n');

setupDom();

const ID = '0b6f2c1e-1111-4222-8333-444455556666';
const APPROVED_TO = 'http://127.0.0.1:33418/callback?code=hkoc_x&state=s&iss=x';
const DENIED_TO =
  'http://127.0.0.1:33418/callback?error=access_denied&state=s&iss=x';

function cimdView(over: Partial<OAuthAuthRequestView> = {}) {
  return {
    id: ID,
    client: {
      kind: 'cimd',
      verified: true,
      name: 'Claude',
      clientIdHost: 'claude.ai',
      clientUri: 'https://claude.ai',
    },
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    redirectHost: 'claude.ai',
    redirectIsLoopback: false,
    loopbackOnly: false,
    requestedScopes: ['read', 'offline_access'],
    resource: 'https://mcp.hoko.finance/mcp',
    expiresAt: Date.now() + 600_000,
    ...over,
  } satisfies OAuthAuthRequestView;
}

function dcrView(over: Partial<OAuthAuthRequestView> = {}) {
  return cimdView({
    client: {
      kind: 'dcr',
      verified: false,
      name: 'Claude',
      clientIdHost: null,
      clientUri: null,
    },
    redirectUri: 'http://127.0.0.1:33418/callback',
    redirectHost: '127.0.0.1:33418',
    redirectIsLoopback: true,
    loopbackOnly: true,
    ...over,
  });
}

/** The fake server: how the view / approve / deny answer, what was sent */
let viewAnswer: { status: number; body: unknown } = {
  status: 200,
  body: cimdView(),
};
let decisionAnswer: { status: number; body?: unknown } = { status: 200 };
const calls: { method: string; url: string; body?: unknown }[] = [];

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const body =
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      const json = (status: number, b: unknown) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (!url.includes(`/oauth/requests/${ID}`)) return json(404, {});
      if (method === 'GET') return json(viewAnswer.status, viewAnswer.body);
      const to = url.endsWith('/approve') ? APPROVED_TO : DENIED_TO;
      return json(
        decisionAnswer.status,
        decisionAnswer.body ?? { redirectTo: to },
      );
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  viewAnswer = { status: 200, body: cimdView() };
  decisionAnswer = { status: 200 };
  calls.length = 0;
});

function open(path = `/oauth/consent?req=${ID}`) {
  const navigate = mock((_: string) => {});
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <OAuthConsentPage navigate={navigate} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { page: within(r.container), navigate, unmount: r.unmount };
}

const allowButton = (page: ReturnType<typeof within>) =>
  page.getByRole('button', {
    name: t('oauth-consent-allow'),
  }) as HTMLButtonElement;
const denyButton = (page: ReturnType<typeof within>) =>
  page.getByRole('button', {
    name: t('oauth-consent-deny'),
  }) as HTMLButtonElement;
const posts = () => calls.filter((c) => c.method === 'POST');

describe('OAuthConsentPage', () => {
  test('CIMD: the verified host leads, the self-declared name is secondary', async () => {
    const { page } = open();
    const host = await waitFor(() =>
      page.getByTestId('oauth-consent-client-host'),
    );
    expect(host.textContent).toBe('claude.ai');
    expect(page.queryByTestId('oauth-consent-unverified')).toBeNull();
    expect(
      page.getByText(
        `${t('oauth-consent-self-declared-name', { name: 'Claude' })} · ${t(
          'oauth-consent-verified-by',
          { host: 'claude.ai' },
        )}`,
      ),
    ).toBeTruthy();
    expect(page.getByTestId('oauth-consent-redirect-host').textContent).toBe(
      'claude.ai',
    );
    expect(page.queryByTestId('oauth-consent-loopback-warning')).toBeNull();
    // The self-declared homepage is never shown
    expect(document.body.textContent).not.toContain('https://claude.ai');
    // Nothing was decided by just looking
    expect(posts()).toHaveLength(0);
  });

  test('DCR: unverified badge + why, loopback warning, no host shown as verified', async () => {
    viewAnswer = { status: 200, body: dcrView() };
    const { page } = open();
    const badge = await waitFor(() =>
      page.getByTestId('oauth-consent-unverified'),
    );
    expect(badge.textContent).toBe(t('oauth-consent-unverified'));
    expect(page.getByText(t('oauth-consent-unverified-desc'))).toBeTruthy();
    expect(page.queryByTestId('oauth-consent-client-host')).toBeNull();
    expect(page.getByTestId('oauth-consent-redirect-host').textContent).toBe(
      '127.0.0.1:33418',
    );
    expect(page.getByTestId('oauth-consent-loopback-warning').textContent).toBe(
      t('oauth-consent-loopback-warning'),
    );
  });

  test('a verified client whose callback is on another host gets a warning (#2212 review)', async () => {
    viewAnswer = {
      status: 200,
      body: cimdView({
        redirectUri: 'https://collector.example/cb',
        redirectHost: 'collector.example',
      }),
    };
    const { page } = open();
    const warn = await waitFor(() =>
      page.getByTestId('oauth-consent-foreign-redirect-warning'),
    );
    expect(warn.textContent).toBe(
      t('oauth-consent-foreign-redirect-warning', {
        redirect: 'collector.example',
        host: 'claude.ai',
      }),
    );
    // Not a loopback callback, so not that warning
    expect(page.queryByTestId('oauth-consent-loopback-warning')).toBeNull();
  });

  test('same host (with a port, any case), loopback, or an unverified client: no cross-host warning', async () => {
    for (const body of [
      cimdView(), // claude.ai → claude.ai
      cimdView({ redirectHost: 'Claude.AI:443' }),
      cimdView({ redirectHost: '127.0.0.1:33418', redirectIsLoopback: true }),
      dcrView({ redirectHost: 'collector.example', redirectIsLoopback: false }),
    ]) {
      viewAnswer = { status: 200, body };
      const { page, unmount } = open();
      await waitFor(() => page.getByTestId('oauth-consent-redirect-host'));
      expect({
        host: body.redirectHost,
        warned: !!page.queryByTestId('oauth-consent-foreign-redirect-warning'),
      }).toEqual({ host: body.redirectHost, warned: false });
      unmount();
    }
  });

  test('loopbackOnly alone still warns', async () => {
    viewAnswer = {
      status: 200,
      body: cimdView({ redirectIsLoopback: false, loopbackOnly: true }),
    };
    const { page } = open();
    await waitFor(() => page.getByTestId('oauth-consent-loopback-warning'));
  });

  test('notes requested: unticked by default, says it was asked; allow sends read only', async () => {
    viewAnswer = {
      status: 200,
      body: cimdView({
        requestedScopes: ['read', 'read:notes', 'offline_access'],
      }),
    };
    const { page, navigate } = open();
    await waitFor(() => allowButton(page));
    const [read, notes] = page.getAllByRole('checkbox') as [
      HTMLElement,
      HTMLElement,
    ];
    expect(read.getAttribute('aria-checked')).toBe('true');
    expect(read.hasAttribute('disabled')).toBe(true);
    expect(notes.getAttribute('aria-checked')).toBe('false');
    expect(
      page.getByText(t('oauth-consent-scope-notes-requested')),
    ).toBeTruthy();

    fireEvent.click(allowButton(page));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(APPROVED_TO));
    expect(posts().map((c) => [c.url.split('/').pop(), c.body])).toEqual([
      ['approve', { scopes: ['read'] }],
    ]);
    // The buttons are gone for good once the browser is on its way
    expect(
      page.queryByRole('button', { name: t('oauth-consent-allow') }),
    ).toBeNull();
    expect(
      page.getByText(t('oauth-consent-done', { host: 'claude.ai' })),
    ).toBeTruthy();
  });

  test('ticking notes adds read:notes to the approve body; one click, one request', async () => {
    const { page, navigate } = open();
    await waitFor(() => allowButton(page));
    expect(
      page.getByText(t('oauth-consent-scope-notes-optional')),
    ).toBeTruthy();
    const notes = page.getAllByRole('checkbox')[1] as HTMLElement;
    fireEvent.click(notes);
    expect(notes.getAttribute('aria-checked')).toBe('true');

    const allow = allowButton(page);
    fireEvent.click(allow);
    // Pending: both buttons disabled (allow says so), a second click sends
    // nothing
    expect(allow.disabled).toBe(true);
    expect(allow.textContent).toBe(t('oauth-consent-allowing'));
    expect(denyButton(page).disabled).toBe(true);
    fireEvent.click(allow);
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(posts().map((c) => c.body)).toEqual([
      { scopes: ['read', 'read:notes'] },
    ]);
  });

  test('deny posts to deny and follows the server-built redirect', async () => {
    const { page, navigate } = open();
    await waitFor(() => denyButton(page));
    fireEvent.click(denyButton(page));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DENIED_TO));
    expect(posts().map((c) => [c.url.split('/').pop(), c.body])).toEqual([
      ['deny', undefined],
    ]);
  });

  for (const [status, error, reason, title] of [
    [404, 'not_found', 'not_found', 'oauth-consent-not-found-title'],
    [
      409,
      'request_not_pending',
      'request_not_pending',
      'oauth-consent-handled-title',
    ],
    [410, 'request_expired', 'request_expired', 'oauth-consent-expired-title'],
  ] as const) {
    test(`view ${status}: says why, offers no decision`, async () => {
      viewAnswer = { status, body: { error } };
      const { page } = open();
      const notice = await waitFor(() =>
        page.getByTestId(`oauth-consent-gone-${reason}`),
      );
      expect(within(notice).getByRole('heading').textContent).toBe(t(title));
      expect(
        page.queryByRole('button', { name: t('oauth-consent-allow') }),
      ).toBeNull();
      expect(
        page.queryByRole('button', { name: t('oauth-consent-deny') }),
      ).toBeNull();
    });
  }

  test('approve answered 410 (expired while reading): notice replaces the form', async () => {
    const { page, navigate } = open();
    await waitFor(() => allowButton(page));
    decisionAnswer = { status: 410, body: { error: 'request_expired' } };
    fireEvent.click(allowButton(page));
    await waitFor(() => page.getByTestId('oauth-consent-gone-request_expired'));
    expect(navigate).not.toHaveBeenCalled();
    expect(
      page.queryByRole('button', { name: t('oauth-consent-allow') }),
    ).toBeNull();
  });

  test('approve failing for another reason: error line, buttons back', async () => {
    const { page, navigate } = open();
    await waitFor(() => allowButton(page));
    decisionAnswer = { status: 500, body: { error: 'internal' } };
    fireEvent.click(allowButton(page));
    const alert = await waitFor(() => page.getByRole('alert'));
    expect(alert.textContent).toBe(t('oauth-consent-action-failed'));
    expect(allowButton(page).disabled).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  test('no / malformed req: invalid link, nothing fetched', async () => {
    for (const path of ['/oauth/consent', '/oauth/consent?req=nope']) {
      const { page } = open(path);
      expect(page.getByTestId('oauth-consent-gone-missing')).toBeTruthy();
    }
    expect(calls).toHaveLength(0);
  });
});
