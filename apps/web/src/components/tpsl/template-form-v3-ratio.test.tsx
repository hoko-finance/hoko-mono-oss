/**
 * #979: a single rule's close ratio > 100 is rejected locally (server
 * (0, 100]); "先到先得" (First come, first served) only applies to the
 * total; save errors (server 400 / 409 / 428 etc.) are toasted, not only
 * rendered at the end of the scroll area.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import type { TpslTemplate } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { toast } from 'react-toastify';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';

// The save goes through apiFetch, which with VITE_PRIVY_APP_ID in the root
// .env waits for a Privy token first — without a Privy bridge it waits
// forever, the request never goes out and the failure toast never comes.
// Run alone this file failed on that; in the full run another file's mock
// of privy-token happened to be in place. Mock it here (as the other api
// tests do), and make the save fail deterministically below rather than by
// whatever the real network does
mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
const { TemplateFormV3Sheet } = await import('./template-form-v3-sheet');

setupDom();

/** Saved before happy-dom swaps the global (see setupDom) */
const realFetch = globalThis.fetch;
beforeAll(() => {
  // Every request fails with a server error: the save path under test
  globalThis.fetch = Object.assign(
    async () =>
      new Response(JSON.stringify({ error: 'internal' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const ID = '00000000-0000-4000-8000-000000000979';
const tpl = (rules: unknown[]) =>
  ({
    id: ID,
    name: 'ratio',
    scope: 'perp',
    mode: 'all',
    triggerPriceType: 'mark',
    breakevenAfterTp: false,
    trailingStop: false,
    laddered: false,
    isDefault: false,
    version: 1,
    rules,
  }) as unknown as TpslTemplate;
const tp = (value: string, ratio: string) => ({
  kind: 'fixed',
  side: 'tp',
  basis: 'change',
  value,
  ratio,
  exec: 'market',
});

function renderForm(rules: unknown[]) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  // In-flight order count: 0 (save goes through a plain PUT, no three-way
  // sync prompt)
  client.setQueryData(['template-inflight', ID], {
    count: 0,
    excluded: { perpUnsupported: 0 },
  });
  render(
    <QueryClientProvider client={client}>
      <TemplateFormV3Sheet editing={tpl(rules)} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return within(document.body);
}

describe('template per-rule close ratio and save errors (#979)', () => {
  test('single rule at 150%: the group header reports the per-rule error, not "first come first served"; save rejected locally', () => {
    const err = spyOn(toast, 'error');
    const q = renderForm([tp('5', '150')]);
    const msg = t('tpsl-label-close-ratio-max-100', {
      label: t('perp-take-profit'),
    });
    expect(q.getByText(msg)).toBeTruthy();
    expect(
      q.queryByText(
        t('tpsl-total-cover-whichever-triggers-first-closes', { cover: 150 }),
      ),
    ).toBeNull();
    fireEvent.click(q.getByRole('button', { name: t('tpsl-save-strategy') }));
    expect(err).toHaveBeenCalledWith(msg);
    err.mockRestore();
  });

  test('two rules of 80% each (total 160): allowed, the group header hints first come first served', () => {
    const q = renderForm([tp('5', '80'), tp('8', '80')]);
    expect(
      q.getByText(
        t('tpsl-total-cover-whichever-triggers-first-closes', { cover: 160 }),
      ),
    ).toBeTruthy();
  });

  /**
   * Save failure (server 4xx / the request itself failing): the toast is the
   * verbatim red line at the end of the scroll area. In the test environment
   * the request fails at fetching the Privy token (see the probe-page section
   * of apps/web/AGENTS.md), so the 409 branch can't be reached — this locks
   * the "mutation errors always toast" path, independent of error codes; the
   * 409 / 400 / 428 copy mapping lives in lib/tpsl-templates.ts, not here.
   */
  test('save failure: a toast appears with the same content as the red text (not only at the end of the scroll area)', async () => {
    const err = spyOn(toast, 'error');
    const q = renderForm([tp('5', '50')]);
    fireEvent.click(q.getByRole('button', { name: t('tpsl-save-strategy') }));
    await waitFor(() => expect(err).toHaveBeenCalled());
    const msg = String(err.mock.calls[0]?.[0]);
    expect(q.getByText(msg)).toBeTruthy();
    err.mockRestore();
  });
});
