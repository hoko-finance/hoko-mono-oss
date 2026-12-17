import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { setupDom } from './test/dom';

/**
 * The live / paper host split (#1901). `IS_PAPER_HOST` is fixed when the
 * module evaluates, so the host-level checks go through `hostSurface(paper,
 * edition)` with both answers; the paper-only components are rendered
 * directly.
 */

// Under AUTH_ENABLED, apiFetch fetches a Privy token first
mock.module('./lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
// lib/api → lib/telemetry reads Vite-defined constants at evaluation
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { hostSurface, hostRouteElement, PAPER_HIDDEN_PATHS } = await import(
  './host-edition'
);
const { PaperEntryButton, PaperEntrySwitchOnly, PaperEntryWithLink } =
  await import('./components/paper-entry-button');
const { PaperBanner } = await import('./components/paper-banner');
const { usePaperReset, useNoResetBoundaries, usePaperResetBoundaries } =
  await import('./lib/paper-api');
const { PaperAnalyticsTab } = await import('./components/paper-analytics');
const { PaperEnsureGate } = await import('./components/paper-ensure-gate');
const { PaperWalletSummary, PaperEquityBlock, PaperWalletCard } = await import(
  './components/paper-wallet-summary'
);
const { LoadErrorProvider } = await import('./lib/load-errors');
const { useExchangeAccounts } = await import('./lib/exchange-accounts');
const { PAPER_ORIGIN, perpsUrl, isPaperHostname } = await import(
  './lib/paper-mode'
);
const { readPerpUrlTarget, withoutPerpUrlTarget } = await import(
  './lib/perp-url-target'
);
const { t } = await import('./i18n');
const { TooltipProvider } = await import('@hoko/ui');

setupDom();

const STATUS = {
  epoch: 3,
  initialBalance: '10000',
  balance: '10250.5',
  equity: '10300.25',
  available: '9800',
  resetAt: '2026-12-01T08:00:00.000Z',
  coins: [
    { currency: 'BTC', balance: '9.95', equity: '9.979', initial: '10' },
    { currency: 'ETH', balance: '100', equity: '100', initial: '100' },
  ],
};

const calls: { url: string; method: string }[] = [];
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url.endsWith('/paper/ensure')) {
        return json({ epoch: 3, accounts: [], created: 0 });
      }
      if (url.endsWith('/paper/reset')) {
        return json({
          status: { ...STATUS, epoch: 4, balance: '10000', resetAt: null },
          canceledOrders: 1,
          closedPositions: 2,
          sync: [],
        });
      }
      if (url.endsWith('/paper/status')) return json(STATUS);
      if (url.includes('/exchange-accounts')) return json([]);
      return json({});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function withClient(client: QueryClient, node: ReactNode) {
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter>
          <LoadErrorProvider>{node}</LoadErrorProvider>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function newClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: 0 } },
  });
}

const HostedPage = () => null;
const FAKE_EDITION = {
  EDITION_ROUTES: [{ path: '/hosted-extra', element: <HostedPage /> }],
  EDITION_PUBLIC_ROUTES: [{ path: '/hosted-extra', element: <HostedPage /> }],
  EDITION_DESKTOP_NAV: [],
  EDITION_SETTINGS_ENTRIES: [],
  bootEdition: mock(() => {}),
  EditionMounts: HostedPage,
  ACCOUNT_DELETION: { Notice: null },
};

describe('host detection', () => {
  test('paper. as the first label, nothing else', () => {
    expect(isPaperHostname('paper.hoko.finance')).toBe(true);
    expect(isPaperHostname('paper.localhost')).toBe(true);
    expect(isPaperHostname('hoko.finance')).toBe(false);
    expect(isPaperHostname('localhost')).toBe(false);
    expect(isPaperHostname('notpaper.hoko.finance')).toBe(false);
  });

  test('cross-host perps links carry venue and contract', () => {
    expect(
      perpsUrl('https://paper.hoko.finance', {
        exchange: 'bitget',
        symbol: 'ETH-USDT-PERP',
      }),
    ).toBe('https://paper.hoko.finance/perps?ex=bitget&symbol=ETH-USDT-PERP');
    expect(perpsUrl('https://app.hoko.finance', {})).toBe(
      'https://app.hoko.finance/perps',
    );
  });

  test('?ex=&symbol= is read only when it names a perps venue / contract', () => {
    expect(readPerpUrlTarget('?ex=bitget&symbol=eth-usdt-perp')).toEqual({
      exchange: 'bitget',
      symbol: 'ETH-USDT-PERP',
    });
    expect(readPerpUrlTarget('?ex=deribit&symbol=BTC-USD')).toEqual({
      exchange: undefined,
      symbol: undefined,
    });
    expect(withoutPerpUrlTarget('?ex=okx&symbol=BTC-USDT-PERP&x=1')).toBe(
      '?x=1',
    );
    expect(withoutPerpUrlTarget('?ex=okx')).toBe('');
  });
});

describe('live host', () => {
  // Entry switched on (VITE_PAPER_ENTRY=1): what the live host looks like
  // once the paper server is up
  const live = hostSurface(false, FAKE_EDITION, true);

  test('the paper entry stays hidden until VITE_PAPER_ENTRY=1', () => {
    // Off by default: a release must not link every live user to a paper
    // host that isn't deployed yet. Since #2352 the slot holds the in-page
    // switch, which renders nothing for a user without switch access
    expect(hostSurface(false, FAKE_EDITION).PerpsVenueExtra).toBe(
      PaperEntrySwitchOnly,
    );
    expect(hostSurface(false, FAKE_EDITION, false).PerpsVenueExtra).toBe(
      PaperEntrySwitchOnly,
    );
    const off = render(
      withClient(
        newClient(),
        <PaperEntrySwitchOnly
          entry='none'
          exchange='bitget'
          symbol='ETH-USDT-PERP'
        />,
      ),
    );
    expect(off.container.innerHTML).toBe('');
    off.unmount();
    // Nothing else on the live host depends on the switch
    const { PerpsVenueExtra: _on, ...restOn } = live;
    const { PerpsVenueExtra: _off, ...restOff } = hostSurface(
      false,
      FAKE_EDITION,
      false,
    );
    // Field by field: `notificationRows` is a fresh arrow per call, so a
    // deep equal would fail on function identity alone
    expect(Object.keys(restOff).sort()).toEqual(Object.keys(restOn).sort());
    for (const [k, v] of Object.entries(restOn)) {
      const other = restOff[k as keyof typeof restOff];
      if (typeof v === 'function') expect(typeof other).toBe('function');
      else expect(other).toEqual(v);
    }
  });

  test('the only addition is the paper entry on the perps venue row', () => {
    expect(live.PerpsVenueExtra).toBe(PaperEntryWithLink);
    expect(live.Banner).toBeNull();
    expect(live.BootGate).toBeNull();
    expect(live.AssetsSummary).toBeNull();
    expect(live.DashboardEquity).toBeNull();
    expect(live.DashboardWallet).toBeNull();
    // No analysis tab, no reset labelling (and no paper request behind it)
    expect(live.AssetsExtraTab).toBeNull();
    expect(live.useResetBoundaries).toBe(useNoResetBoundaries);
    expect(live.binding).toBe(true);
    expect(live.pushChannels).toBe(true);
    expect([...live.hiddenPaths]).toEqual([]);
    // The edition's extension points pass through untouched
    expect(live.editionRoutes).toBe(FAKE_EDITION.EDITION_ROUTES);
    expect(live.editionPublicRoutes).toBe(FAKE_EDITION.EDITION_PUBLIC_ROUTES);
    expect(live.editionDesktopNav).toBe(FAKE_EDITION.EDITION_DESKTOP_NAV);
    expect(live.editionSettingsEntries).toBe(
      FAKE_EDITION.EDITION_SETTINGS_ENTRIES,
    );
    expect(live.bootEdition).toBe(FAKE_EDITION.bootEdition);
    expect(live.EditionMounts).toBe(FAKE_EDITION.EditionMounts);
  });

  test('the entry button links to the paper perps page on the same market', () => {
    const { container } = render(
      withClient(
        newClient(),
        <PaperEntryButton exchange='bitget' symbol='ETH-USDT-PERP' />,
      ),
    );
    const link = within(container).getByRole('link');
    expect(link.textContent).toBe(t('paper-entry'));
    // #1930: below sm only the icon shows (the ticker row is full at 375px);
    // the name stays the accessible label and the full label from sm up
    expect(link.getAttribute('aria-label')).toBe(t('paper-entry'));
    const label = link.querySelector('span') as HTMLElement;
    expect(label.textContent).toBe(t('paper-entry'));
    expect(label.className).toBe('max-sm:hidden');
    expect(
      link.querySelector('[data-paper-entry-icon]')?.getAttribute('class'),
    ).toContain('sm:hidden');
    expect(link.getAttribute('href')).toBe(
      perpsUrl(PAPER_ORIGIN, { exchange: 'bitget', symbol: 'ETH-USDT-PERP' }),
    );
    expect(within(container).getAllByRole('link')).toHaveLength(1);
  });

  test('binding routes render their page', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/api-binding']}>
        <Routes>
          <Route
            path='/api-binding'
            element={hostRouteElement('/api-binding', <p>binding</p>, live)}
          />
          <Route path='/perps' element={<p>perps</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(container.textContent).toBe('binding');
  });
});

describe('paper host', () => {
  const paper = hostSurface(true, FAKE_EDITION);

  test('binding, push / Telegram and hosted extras are off', () => {
    expect(paper.binding).toBe(false);
    expect(paper.pushChannels).toBe(false);
    expect(paper.PerpsVenueExtra).toBeNull();
    // The entry switch is a live-host thing; it never puts the button here
    expect(hostSurface(true, FAKE_EDITION, true).PerpsVenueExtra).toBeNull();
    expect(paper.editionPublicRoutes).toEqual([]);
    expect(paper.editionDesktopNav).toEqual([]);
    expect(paper.editionSettingsEntries).toEqual([]);
    expect(paper.EditionMounts).toBeNull();
    // Account deletion is live-host only (#2333): paper has its own
    // database and wallets
    expect(paper.accountDeletion).toBeNull();
    expect(hostSurface(false, FAKE_EDITION).accountDeletion).toBe(
      FAKE_EDITION.ACCOUNT_DELETION,
    );
    paper.bootEdition();
    expect(FAKE_EDITION.bootEdition).not.toHaveBeenCalled();
    expect([...paper.hiddenPaths].sort()).toEqual(
      [...PAPER_HIDDEN_PATHS, '/hosted-extra'].sort(),
    );
    // Options trade on paper since epic #1997: their pages stay
    expect(paper.hiddenPaths.has('/options')).toBe(false);
    expect(paper.hiddenPaths.has('/options/pro')).toBe(false);
    expect(paper.Banner).toBe(PaperBanner);
    expect(paper.BootGate).toBe(PaperEnsureGate);
    expect(paper.AssetsSummary).toBe(PaperWalletSummary);
    expect(paper.DashboardEquity).toBe(PaperEquityBlock);
    expect(paper.DashboardWallet).toBe(PaperWalletCard);
    expect(paper.AssetsExtraTab?.Component).toBe(PaperAnalyticsTab);
    expect(paper.AssetsExtraTab?.label()).toBe(t('paper-analytics-tab'));
    expect(paper.useResetBoundaries).toBe(usePaperResetBoundaries);
    expect(document.documentElement.hasAttribute('data-paper-host')).toBe(true);
  });

  for (const path of ['/api-binding', '/exchange-api', '/hosted-extra']) {
    test(`${path} redirects to /perps`, () => {
      const edition = paper.editionRoutes.find((r) => r.path === path);
      const { container } = render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route
              path={path}
              element={
                edition?.element ?? hostRouteElement(path, <p>page</p>, paper)
              }
            />
            <Route path='/perps' element={<p>perps</p>} />
          </Routes>
        </MemoryRouter>,
      );
      expect(container.textContent).toBe('perps');
    });
  }

  test('ensure is called once, before any account query', async () => {
    calls.length = 0;
    function AccountReader() {
      const q = useExchangeAccounts();
      return <p>{q.isSuccess ? 'accounts' : 'waiting'}</p>;
    }
    const client = newClient();
    const { container } = render(
      withClient(
        client,
        <PaperEnsureGate>
          <AccountReader />
        </PaperEnsureGate>,
      ),
    );
    expect(container.textContent).toBe(t('paper-preparing'));
    await waitFor(() => expect(container.textContent).toBe('accounts'));
    const paths = calls.map((c) => new URL(c.url, 'http://x').pathname);
    expect(paths).toEqual(['/api/paper/ensure', '/api/exchange-accounts']);
    expect(calls[0]?.method).toBe('POST');
  });

  test('banner: virtual-funds badge, wallet balance and round', async () => {
    const client = newClient();
    client.setQueryData(['paper-status'], STATUS);
    // The paper host: 「回实盘」 links to the live origin (inPage defaults to
    // this process's live-host answer, so pass the paper host's)
    const { container } = render(
      withClient(client, <PaperBanner inPage={false} />),
    );
    const box = within(container);
    expect(box.getByText(t('paper-badge'))).toBeTruthy();
    expect(box.getByText('$10,250.50')).toBeTruthy();
    expect(box.getByText(t('paper-epoch', { epoch: 3 }))).toBeTruthy();
    expect(
      box.getByText(t('paper-back-to-live')).getAttribute('href'),
    ).toStartWith('https://');
  });

  /*
   * The confirm dialog itself isn't driven here: radix picks its layout
   * effect at module evaluation, before setupDom(), so the AlertDialog
   * portal never mounts under happy-dom (same note as
   * confirm-settings.test.tsx). The dialog was checked in the browser; this
   * drives the action behind its confirm button.
   */
  test('reset: POST /paper/reset, account queries invalidated, ensure kept', async () => {
    calls.length = 0;
    const client = newClient();
    client.setQueryData(['paper-status'], STATUS);
    client.setQueryData(['paper-ensure'], { epoch: 3, accounts: [] });
    client.setQueryData(['positions'], []);
    client.setQueryData(['exchange-accounts'], []);
    function ResetHarness() {
      const reset = usePaperReset();
      return (
        <button type='button' onClick={() => reset.mutate()}>
          {reset.isSuccess ? 'done' : 'go'}
        </button>
      );
    }
    const { container } = render(withClient(client, <ResetHarness />));
    fireEvent.click(within(container).getByRole('button'));
    await waitFor(() => expect(container.textContent).toBe('done'));
    expect(
      calls.filter((c) => c.url.endsWith('/paper/reset')).map((c) => c.method),
    ).toEqual(['POST']);
    expect(client.getQueryState(['positions'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['exchange-accounts'])?.isInvalidated).toBe(
      true,
    );
    // ensure's rows don't change on a reset
    expect(client.getQueryState(['paper-ensure'])?.isInvalidated).toBe(false);
    // The banner reads the new round straight from the reset's answer
    expect(
      (client.getQueryData(['paper-status']) as { epoch: number }).epoch,
    ).toBe(4);
  });

  test('dashboard: the equity is the wallet equity, with no binding entry', () => {
    const client = newClient();
    client.setQueryData(['paper-status'], STATUS);
    const { container } = render(
      withClient(
        client,
        <>
          <PaperEquityBlock />
          <PaperWalletCard />
        </>,
      ),
    );
    const box = within(container);
    expect(box.getByText(t('paper-wallet-equity'))).toBeTruthy();
    expect(box.getByText('$10,300.25')).toBeTruthy();
    expect(box.getByText('$10,250.50')).toBeTruthy();
    expect(box.getByText(t('paper-wallet-shared'))).toBeTruthy();
    expect(box.queryAllByRole('link')).toEqual([]);
    // BTC / ETH balance and equity, apart from the USDT figures (epic #1997)
    const coins = container.querySelector('[data-paper-coins]');
    if (!(coins instanceof HTMLElement)) throw new Error('coin rows missing');
    const c = within(coins);
    expect(c.getByText('9.9500 BTC')).toBeTruthy();
    expect(c.getByText('9.9790 BTC')).toBeTruthy();
    expect(c.getAllByText('100.0000 ETH')).toHaveLength(2);
  });

  test('assets: the wallet summary shows the one wallet, not a sum', () => {
    const client = newClient();
    client.setQueryData(['paper-status'], STATUS);
    const { container } = render(withClient(client, <PaperWalletSummary />));
    const box = within(container);
    expect(box.getByText(t('paper-wallet-balance'))).toBeTruthy();
    expect(box.getByText('$10,250.50')).toBeTruthy();
    expect(box.getByText('$10,300.25')).toBeTruthy();
    expect(box.getByText('$9,800.00')).toBeTruthy();
    expect(box.getByText(t('paper-wallet-shared'))).toBeTruthy();
    expect(box.queryByText(t('misc-total-equity'))).toBeNull();
    // A balance card and an equity card per coin (epic #1997)
    expect(
      box.getByText(t('paper-wallet-coin-equity', { ccy: 'BTC' })),
    ).toBeTruthy();
    expect(box.getByText('9.9500 BTC')).toBeTruthy();
    expect(box.getByText('9.9790 BTC')).toBeTruthy();
  });
});
