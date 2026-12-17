import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { API_KEY_MAX_PER_USER, type ApiKeyView } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { setupDom, typeInto } from '../test/dom';

/**
 * Settings › Hoko API Key (#2184): the plaintext key exists only in the
 * create dialog's success state, revoking always asks first, and the cap
 * (10, expired keys included) is enforced in the UI and when the server
 * answers 409 `api_key_limit`.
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

const { ApiKeysSection } = await import('./api-keys-section');
const { t } = await import('../i18n');

setupDom();

const DAY = 86_400_000;
const NOW = Date.now();
const PLAINTEXT = `hk_${'A'.repeat(43)}`;

function view(i: number, over: Partial<ApiKeyView> = {}): ApiKeyView {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    name: `key ${i}`,
    prefix: `hk_abcdefg${i}`.slice(0, 12),
    scopes: ['read'],
    createdAt: NOW - 3 * DAY,
    lastUsedAt: null,
    expiresAt: NOW + 87 * DAY,
    ...over,
  };
}

/** The fake server: its list, how the next POST answers, what was sent */
let keys: ApiKeyView[] = [];
let postAnswer: 'created' | 'limit' = 'created';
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
      if (!url.includes('/api-keys')) return json(404, {});
      if (method === 'GET') return json(200, { keys });
      if (method === 'POST') {
        if (postAnswer === 'limit') {
          return json(409, {
            error: 'api_key_limit',
            limit: API_KEY_MAX_PER_USER,
          });
        }
        const v = view(99, {
          name: body.name,
          prefix: PLAINTEXT.slice(0, 12),
          scopes: body.scopes,
          createdAt: Date.now(),
        });
        keys = [v, ...keys];
        return json(201, { ...v, key: PLAINTEXT });
      }
      if (method === 'DELETE') {
        const id = url.split('/').pop();
        keys = keys.filter((k) => k.id !== id);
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
  keys = [];
  postAnswer = 'created';
  calls.length = 0;
});

function open() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <ApiKeysSection />
    </QueryClientProvider>,
  );
  return {
    client,
    section: within(r.container),
    // ModalSheet portals to body
    body: within(document.body),
  };
}

const createButton = (section: ReturnType<typeof within>) =>
  section.getByRole('button', {
    name: t('api-key-create'),
  }) as HTMLButtonElement;

describe('ApiKeysSection', () => {
  test('lists name, prefix, scopes, never used and expired', async () => {
    keys = [
      view(1, { scopes: ['read', 'read:notes'] }),
      view(2, { expiresAt: NOW - DAY, lastUsedAt: NOW - DAY }),
    ];
    const { section } = open();
    await waitFor(() =>
      expect(section.getAllByTestId('api-key-row')).toHaveLength(2),
    );
    const [a, b] = section.getAllByTestId('api-key-row') as [
      HTMLElement,
      HTMLElement,
    ];
    expect(within(a).getByText(`${keys[0]?.prefix}…`)).toBeTruthy();
    expect(within(a).getByText(t('api-key-scope-notes'))).toBeTruthy();
    expect(within(a).getByText(t('api-key-never-used'))).toBeTruthy();
    expect(within(b).queryByText(t('api-key-never-used'))).toBeNull();
    // Badge next to the name and the expiry line
    expect(within(b).getAllByText(t('api-key-expired'))).toHaveLength(2);
    expect(within(a).queryByText(t('api-key-expired'))).toBeNull();
  });

  test('create with notes: plaintext only in the success state, gone after close', async () => {
    const { section, body, client } = open();
    await waitFor(() => expect(createButton(section).disabled).toBe(false));
    expect(document.body.textContent).not.toContain(PLAINTEXT);

    fireEvent.click(createButton(section));
    typeInto(
      body.getByPlaceholderText(
        t('api-key-name-placeholder'),
      ) as HTMLInputElement,
      '  Claude Desktop ',
    );
    fireEvent.click(body.getByRole('checkbox'));
    // Not yet: the form has no key in it
    expect(document.body.textContent).not.toContain(PLAINTEXT);
    fireEvent.submit(
      body
        .getByPlaceholderText(t('api-key-name-placeholder'))
        .closest('form') as HTMLFormElement,
    );

    const shown = await waitFor(() => body.getByTestId('api-key-plaintext'));
    expect(shown.textContent).toBe(PLAINTEXT);
    // Long-press selection is off site-wide; the key opts back in
    expect(shown.classList.contains('hoko-copyable')).toBe(true);
    expect(body.getByText(t('api-key-created-warning'))).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual(
      [
        {
          name: 'Claude Desktop',
          scopes: ['read', 'read:notes'],
          expiresInDays: 90,
        },
      ],
    );
    // Never in react-query's caches (query data, mutation results)
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(PLAINTEXT);
    expect(client.getMutationCache().getAll()).toHaveLength(0);

    const writeText = mock(async (_: string) => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    fireEvent.click(body.getByRole('button', { name: t('api-key-copy') }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PLAINTEXT));

    // The new row arrives through the list refetch, without the key
    await waitFor(() =>
      expect(section.getAllByTestId('api-key-row')).toHaveLength(1),
    );
    fireEvent.click(body.getByRole('button', { name: t('api-key-done') }));
    expect(body.queryByTestId('api-key-plaintext')).toBeNull();
    expect(document.body.textContent).not.toContain(PLAINTEXT);
    expect(section.getByText(`${PLAINTEXT.slice(0, 12)}…`)).toBeTruthy();
  });

  test('an empty name is refused without a request', async () => {
    const { section, body } = open();
    await waitFor(() => expect(createButton(section).disabled).toBe(false));
    fireEvent.click(createButton(section));
    fireEvent.submit(
      body
        .getByPlaceholderText(t('api-key-name-placeholder'))
        .closest('form') as HTMLFormElement,
    );
    expect(body.getByText(t('api-key-name-empty'))).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  test('revoke asks first; cancel sends nothing, confirm revokes', async () => {
    keys = [view(1), view(2)];
    const { section, body } = open();
    await waitFor(() =>
      expect(section.getAllByTestId('api-key-row')).toHaveLength(2),
    );
    const revokeFirst = () =>
      within(section.getAllByTestId('api-key-row')[0] as HTMLElement).getByRole(
        'button',
        { name: t('api-key-revoke') },
      );

    fireEvent.click(revokeFirst());
    expect(body.getByRole('alertdialog')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    fireEvent.click(
      body.getByRole('button', { name: t('api-key-revoke-cancel') }),
    );
    expect(body.queryByRole('alertdialog')).toBeNull();
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);

    fireEvent.click(revokeFirst());
    fireEvent.click(
      within(body.getByRole('alertdialog')).getByRole('button', {
        name: t('api-key-revoke'),
      }),
    );
    await waitFor(() =>
      expect(section.getAllByTestId('api-key-row')).toHaveLength(1),
    );
    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.url.endsWith(`/api-keys/${view(1).id}`)).toBe(true);
    expect(body.queryByRole('alertdialog')).toBeNull();
  });

  test('at the cap (expired keys count) create is disabled with the reason', async () => {
    keys = Array.from({ length: API_KEY_MAX_PER_USER }, (_, i) =>
      view(i + 1, i === 0 ? { expiresAt: NOW - DAY } : {}),
    );
    const { section } = open();
    await waitFor(() =>
      expect(section.getAllByTestId('api-key-row')).toHaveLength(
        API_KEY_MAX_PER_USER,
      ),
    );
    expect(createButton(section).disabled).toBe(true);
    expect(section.getByTestId('api-key-cap').textContent).toBe(
      t('api-key-limit-reached', { limit: API_KEY_MAX_PER_USER }),
    );
  });

  test('409 api_key_limit: says why, shows no key, refreshes the list', async () => {
    keys = [view(1)];
    postAnswer = 'limit';
    const { section, body } = open();
    await waitFor(() => expect(createButton(section).disabled).toBe(false));
    fireEvent.click(createButton(section));
    typeInto(
      body.getByPlaceholderText(
        t('api-key-name-placeholder'),
      ) as HTMLInputElement,
      'Codex',
    );
    const gets = () => calls.filter((c) => c.method === 'GET').length;
    const before = gets();
    fireEvent.submit(
      body
        .getByPlaceholderText(t('api-key-name-placeholder'))
        .closest('form') as HTMLFormElement,
    );
    const alert = await waitFor(() => body.getByRole('alert'));
    expect(alert.textContent).toBe(
      t('api-key-limit-reached', { limit: API_KEY_MAX_PER_USER }),
    );
    expect(body.queryByTestId('api-key-plaintext')).toBeNull();
    await waitFor(() => expect(gets()).toBeGreaterThan(before));
  });
});
