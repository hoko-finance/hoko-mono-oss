import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import type { AccountDeletionPreview } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { setupDom, typeInto } from '../test/dom';

/**
 * Settings › Delete account (#2333): the dialog spells out what stops and
 * what stays on the exchange from the server's counts, shows the edition's
 * extra lines, says the login email leaves the login service too (#2399),
 * and only sends once something is typed; a mismatch keeps the
 * dialog open with the reason.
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

const { DeleteAccountDialog, deletionLines } = await import(
  './delete-account-section'
);
const { t } = await import('../i18n');

setupDom();

const PREVIEW: AccountDeletionPreview = {
  confirm: 'email',
  conditionalOrders: 3,
  priceAlerts: 0,
  templatePropagations: 0,
  exchangeAccounts: 2,
  exchangeOpenOrders: 4,
  exchangeOrdersWithLifetime: 1,
  agentAccess: 1,
  notificationChannels: 0,
  edition: { hello: 'edition' },
};

let deleteAnswer: 200 | 422 = 422;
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
      if (url.includes('/account/deletion-preview')) return json(200, PREVIEW);
      if (url.includes('/account/delete')) {
        return deleteAnswer === 200
          ? json(200, { ok: true, privyDeleted: true })
          : json(422, { error: 'confirm_mismatch' });
      }
      return json(404, {});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  calls.length = 0;
  deleteAnswer = 422;
});

function Notice({ data }: { data: unknown }) {
  return <li data-testid='edition-notice'>{JSON.stringify(data)}</li>;
}

function open() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <DeleteAccountDialog Notice={Notice} onClose={() => {}} />
    </QueryClientProvider>,
  );
  // ModalSheet portals to body
  return within(document.body);
}

describe('delete account dialog (#2333)', () => {
  test('only non-zero counts get a line, in a fixed order', () => {
    expect(deletionLines(PREVIEW)).toEqual([
      { key: 'account-delete-item-conditional', n: 3 },
      { key: 'account-delete-item-accounts', n: 2 },
      { key: 'account-delete-item-agent', n: 1 },
    ]);
  });

  test('lists what stops, the edition lines, and what stays on the exchange', async () => {
    const body = open();
    const list = await waitFor(() => body.getByTestId('account-delete-lines'));
    expect(
      [...list.querySelectorAll('li')].map((li) => li.textContent),
    ).toEqual([
      t('account-delete-item-conditional', { n: 3 }),
      t('account-delete-item-accounts', { n: 2 }),
      t('account-delete-item-agent', { n: 1 }),
      t('account-delete-item-personal'),
      // #2399: the login (email included) goes from Privy too
      t('account-delete-item-login'),
      JSON.stringify(PREVIEW.edition),
    ]);
    expect(body.getByText(t('account-delete-exchange-untouched'))).toBeTruthy();
    expect(
      body.getByText(
        `${t('account-delete-exchange-orders', { n: 4 })} ${t(
          'account-delete-exchange-lifetime',
          { n: 1 },
        )}`,
      ),
    ).toBeTruthy();
    expect(body.getByText(t('account-delete-irreversible'))).toBeTruthy();
    expect(body.getByText(t('account-delete-confirm-email'))).toBeTruthy();
  });

  test('nothing is sent until something is typed; a mismatch keeps the dialog with the reason', async () => {
    const body = open();
    const submit = await waitFor(() =>
      body.getByRole('button', { name: t('account-delete-submit') }),
    );
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    const input = body.getByLabelText(
      t('account-delete-confirm-email'),
    ) as HTMLInputElement;
    typeInto(input, 'wrong@example.com');
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() =>
      expect(body.getByText(t('account-delete-confirm-mismatch'))).toBeTruthy(),
    );
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ confirm: 'wrong@example.com' });
  });
});
