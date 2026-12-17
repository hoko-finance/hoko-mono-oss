import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { setupDom } from '../test/dom';
import type { ProductSwitcherItem } from './paper-product-switcher';

/**
 * The live ↔ paper entries (#2352) in the four cases the issue names:
 * live without switch access / live with access / live switched to paper /
 * paper host. The page's own answers (host, mode, allowlist) are fixed at
 * module evaluation — live host, live mode in this process — so each entry
 * takes them as props (`entry`, `mode`, `inPage`) and the decision itself
 * is `switchEntryFor` (lib/paper-switch/fallback.test.ts walks it).
 *
 * "Live with access" cases are skipped in the paper-only build (#2383): there
 * the page is paper for good — `CAN_SWITCH_TRADE_MODE` is false, so a switch
 * click keeps no flag and reloads nothing, and `BRAND` is the paper brand.
 * Their props say "live host"; the module constants can't, and a live host
 * doesn't exist in that build.
 */

mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
// notification-settings → lib/pwa imports Vite's virtual module, which
// exists only under Vite (same stub as paper-branding.test.tsx: idle)
mock.module('virtual:pwa-register/react', () => ({
  useRegisterSW: () => ({
    needRefresh: [false, () => {}],
    offlineReady: [false, () => {}],
    updateServiceWorker: async () => {},
  }),
}));
// lib/api → lib/telemetry reads Vite-defined constants at evaluation
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { TradeModeRow } = await import('./trade-mode-row');
const {
  LiveTopLeftBrand,
  otherProductLinkProps,
  PaperProductSwitcher,
  productSwitcherItems,
} = await import('./paper-product-switcher');
const { PaperEntryButton, PaperEntrySwitchOnly, PaperEntryWithLink } =
  await import('./paper-entry-button');
const { PaperBanner } = await import('./paper-banner');
const { PaperLiveCta, PaperLoginLiveHint } = await import('./paper-live-cta');
const { TradeModeWatch } = await import('./trade-mode-watch');
const { NotificationSettingsPanel } = await import('./notification-settings');
const { PAPER_FALLBACK_KEY } = await import('../lib/paper-switch/fallback');
const { LIVE_ORIGIN, PAPER_ORIGIN, perpsUrl, TRADE_MODE_KEY } = await import(
  '../lib/paper-mode'
);
const { productBrand } = await import('../lib/product-brand');
const { t } = await import('../i18n');
const { TooltipProvider } = await import('@hoko/ui');
const { ToastContainer } = await import('react-toastify');

setupDom();

const liveBrand = productBrand(false, t);
const paperBrand = productBrand(true, t);

const realFetch = globalThis.fetch;
let reloads = 0;
beforeAll(() => {
  // The allowlist query (the entries' own hook) and any account read: a
  // "no" / nothing that never reaches the network. Lists stay lists: an open
  // menu stays mounted long enough for the switcher's account read to land
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) =>
      new Response(
        JSON.stringify(
          String(input instanceof Request ? input.url : input).includes(
            'paper-switch',
          )
            ? { allowed: false }
            : [],
        ),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
  // switchTradeMode reloads in place: count instead of navigating
  Object.defineProperty(window.location, 'reload', {
    configurable: true,
    value: () => {
      reloads++;
    },
  });
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
afterEach(() => {
  reloads = 0;
  localStorage.removeItem(TRADE_MODE_KEY);
});

function wrap(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter>{node}</MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

describe('settings row', () => {
  test('live without access, paper host: not there', () => {
    for (const entry of ['none', 'link'] as const) {
      const { container, unmount } = render(
        wrap(<TradeModeRow entry={entry} />),
      );
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });

  test.skipIf(PAPER_ONLY_BUILD)(
    'live with access: 实盘 pressed, 模拟 switches in place',
    () => {
      const { container } = render(
        wrap(<TradeModeRow entry='in-page' mode='live' />),
      );
      const box = within(container);
      const live = box.getByRole('button', {
        name: t('paper-trade-mode-live'),
      });
      const paper = box.getByRole('button', {
        name: t('paper-trade-mode-paper'),
      });
      expect(live.getAttribute('aria-pressed')).toBe('true');
      expect(paper.getAttribute('aria-pressed')).toBe('false');
      // The current mode does nothing (a reload would only lose form state)
      fireEvent.click(live);
      expect(reloads).toBe(0);
      fireEvent.click(paper);
      expect(localStorage.getItem(TRADE_MODE_KEY)).toBe('paper');
      expect(reloads).toBe(1);
    },
  );

  test('switched to paper: there, 模拟 pressed (the way back)', () => {
    const { container } = render(
      wrap(<TradeModeRow entry='in-page' mode='paper' />),
    );
    const box = within(container);
    expect(
      box
        .getByRole('button', { name: t('paper-trade-mode-paper') })
        .getAttribute('aria-pressed'),
    ).toBe('true');
  });
});

describe('top-left', () => {
  test('live without access: the plain logo link, no menu', () => {
    const { container } = render(wrap(<LiveTopLeftBrand entry='none' />));
    const link = within(container).getByRole('link');
    expect(link.getAttribute('href')).toBe('/');
    expect(link.textContent).toBe('Hoko Terminal');
    expect(within(container).queryByRole('button')).toBeNull();
  });

  test.skipIf(PAPER_ONLY_BUILD)(
    'live with access: the switcher; paper switches in place',
    () => {
      const { container } = render(wrap(<LiveTopLeftBrand entry='in-page' />));
      const trigger = within(container).getByRole('button', {
        name: t('paper-switcher-label'),
      });
      expect(trigger.textContent).toBe('Hoko Terminal');
      const items = productSwitcherItems(liveBrand, {}, true);
      expect(items.map((i) => [i.key, i.current, i.href, i.switchTo])).toEqual([
        ['terminal', true, '/', undefined],
        ['paper', false, undefined, 'paper'],
      ]);
      expect(items[1]?.name).toBe(t('paper-brand-name'));
    },
  );

  test('switched to paper: Terminal switches back in place', () => {
    const items = productSwitcherItems(
      paperBrand,
      { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      true,
    );
    expect(items.map((i) => [i.key, i.current, i.href, i.switchTo])).toEqual([
      ['terminal', false, undefined, 'live'],
      ['paper', true, '/', undefined],
    ]);
    const { container } = render(
      wrap(<PaperProductSwitcher brand={paperBrand} inPage />),
    );
    expect(
      within(container).getByRole('button', {
        name: t('paper-switcher-label'),
      }).textContent,
    ).toBe(t('paper-brand-name'));
  });

  test('paper host: unchanged, a link to the live origin', () => {
    const items = productSwitcherItems(paperBrand, { symbol: 'X' }, false);
    expect(items[0]?.href).toStartWith('https://');
    expect(items.every((i) => i.switchTo === undefined)).toBe(true);
    // Same tab, nothing disabled: the notes are for declared services only
    expect(items.some((i) => i.external || i.disabled)).toBe(false);
  });
});

/**
 * Self-hosted copy that started one backend (#2375): `unavailable` entries
 * with the service that isn't running (`missing`). The hosted hosts never
 * get here (no declaration), so the cases above are their behaviour.
 */
describe('self-hosted, one service started', () => {
  test('settings row, paper only: there, disabled, "live not started"', () => {
    const { container } = render(
      wrap(<TradeModeRow entry='unavailable' mode='paper' missing='live' />),
    );
    const box = within(container);
    expect(box.getByText(t('paper-services-live-off'))).toBeTruthy();
    expect(box.queryByText(t('paper-trade-mode-desc'))).toBeNull();
    const buttons = box.getAllByRole('button') as HTMLButtonElement[];
    expect(
      buttons.map((b) => [b.disabled, b.getAttribute('aria-pressed')]),
    ).toEqual([
      [true, 'false'],
      [true, 'true'],
    ]);
    fireEvent.click(buttons[0] as HTMLButtonElement);
    expect(localStorage.getItem(TRADE_MODE_KEY)).toBeNull();
    expect(reloads).toBe(0);
  });

  test('settings row, live only: "paper not started"', () => {
    const { container } = render(
      wrap(<TradeModeRow entry='unavailable' mode='live' missing='paper' />),
    );
    const box = within(container);
    expect(box.getByText(t('paper-services-paper-off'))).toBeTruthy();
    expect(
      (box.getAllByRole('button') as HTMLButtonElement[]).every(
        (b) => b.disabled,
      ),
    ).toBe(true);
  });

  test('settings row with both started (in-page): no note', () => {
    const { container } = render(
      wrap(<TradeModeRow entry='in-page' mode='live' />),
    );
    expect(container.querySelector('[data-trade-mode-hint]')).toBeNull();
    expect(
      within(container).getByText(t('paper-trade-mode-desc')),
    ).toBeTruthy();
  });

  test('menu, paper only: Terminal opens the hosted terminal in a new window', () => {
    const items = productSwitcherItems(
      paperBrand,
      { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
      false,
      'live',
    );
    expect(LIVE_ORIGIN).toBe('https://app.hoko.finance');
    expect(
      items.map((i) => [i.key, i.current, i.href, i.switchTo, i.external]),
    ).toEqual([
      ['terminal', false, LIVE_ORIGIN, undefined, true],
      ['paper', true, '/', undefined, undefined],
    ]);
    expect(items[0]?.desc).toBe(t('paper-services-open-hosted'));
  });

  test('menu, paper only: a new-window noopener link; others same tab', () => {
    const [terminal] = productSwitcherItems(paperBrand, {}, false, 'live');
    expect(otherProductLinkProps(terminal as ProductSwitcherItem)).toEqual({
      href: LIVE_ORIGIN,
      target: '_blank',
      rel: 'noopener noreferrer',
    });
    // The paper host's link (no declaration) keeps the same tab
    const [hosted] = productSwitcherItems(paperBrand, { symbol: 'X' }, false);
    expect(otherProductLinkProps(hosted as ProductSwitcherItem)).toEqual({
      href: hosted?.href,
    });
    const { container } = render(
      wrap(
        <PaperProductSwitcher
          brand={paperBrand}
          inPage={false}
          missing='live'
        />,
      ),
    );
    expect(
      within(container).getByRole('button', {
        name: t('paper-switcher-label'),
      }),
    ).toBeTruthy();
  });

  test('menu, live only: the switcher with paper disabled, no link', () => {
    const items = productSwitcherItems(
      liveBrand,
      { symbol: 'X' },
      false,
      'paper',
    );
    expect(
      items.map((i) => [i.key, i.current, i.href, i.switchTo, i.disabled]),
    ).toEqual([
      ['terminal', true, '/', undefined, undefined],
      ['paper', false, undefined, undefined, true],
    ]);
    expect(items[1]?.desc).toBe(t('paper-services-paper-off'));

    const { container } = render(
      wrap(<LiveTopLeftBrand entry='unavailable' missing='paper' />),
    );
    // The menu, not the plain logo link
    expect(
      within(container).getByRole('button', {
        name: t('paper-switcher-label'),
      }),
    ).toBeTruthy();
  });

  test('perps venue, live only: no entry, not even the link', () => {
    const at = { exchange: 'okx', symbol: 'BTC-USDT-PERP' } as const;
    for (const Entry of [PaperEntrySwitchOnly, PaperEntryWithLink]) {
      const { container, unmount } = render(
        wrap(<Entry entry='unavailable' {...at} />),
      );
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });
});

describe('perps venue entry', () => {
  const at = { exchange: 'bitget', symbol: 'ETH-USDT-PERP' } as const;

  test('live without access: nothing (entry off) / the link (entry on)', () => {
    const off = render(wrap(<PaperEntrySwitchOnly entry='none' {...at} />));
    expect(off.container.innerHTML).toBe('');
    off.unmount();
    const on = render(wrap(<PaperEntryWithLink entry='none' {...at} />));
    expect(within(on.container).getByRole('link').getAttribute('href')).toBe(
      perpsUrl(PAPER_ORIGIN, at),
    );
  });

  test.skipIf(PAPER_ONLY_BUILD)(
    'live with access: a button that switches in place, either way',
    () => {
      for (const Entry of [PaperEntrySwitchOnly, PaperEntryWithLink]) {
        const { container, unmount } = render(
          wrap(<Entry entry='in-page' {...at} />),
        );
        expect(within(container).queryByRole('link')).toBeNull();
        const button = within(container).getByRole('button', {
          name: t('paper-entry'),
        });
        fireEvent.click(button);
        expect(localStorage.getItem(TRADE_MODE_KEY)).toBe('paper');
        expect(reloads).toBe(1);
        localStorage.removeItem(TRADE_MODE_KEY);
        reloads = 0;
        unmount();
      }
    },
  );

  test('same look either way: label hidden below sm, icon above', () => {
    const { container } = render(wrap(<PaperEntryButton inPage {...at} />));
    const button = within(container).getByRole('button');
    expect(button.querySelector('span')?.className).toBe('max-sm:hidden');
    expect(
      button.querySelector('[data-paper-entry-icon]')?.getAttribute('class'),
    ).toContain('sm:hidden');
  });
});

describe('ways back to live inside the paper surface', () => {
  test('switched page: buttons, no cross-origin links', () => {
    const banner = render(wrap(<PaperBanner inPage />));
    expect(
      within(banner.container).getByRole('button', {
        name: t('paper-back-to-live'),
      }),
    ).toBeTruthy();
    expect(within(banner.container).queryByRole('link')).toBeNull();
    banner.unmount();

    const cta = render(wrap(<PaperLiveCta inPage />));
    expect(within(cta.container).queryByRole('link')).toBeNull();
    expect(
      within(cta.container).getByRole('button', {
        name: t('paper-live-cta-action'),
      }),
    ).toBeTruthy();
    cta.unmount();

    const hint = render(wrap(<PaperLoginLiveHint inPage />));
    expect(within(hint.container).queryByRole('link')).toBeNull();
    expect(
      within(hint.container).getByRole('button', {
        name: t('paper-go-to-terminal'),
      }),
    ).toBeTruthy();
  });

  test('paper host: the links as before', () => {
    const banner = render(wrap(<PaperBanner inPage={false} />));
    expect(
      within(banner.container)
        .getByRole('link', { name: t('paper-back-to-live') })
        .getAttribute('href'),
    ).toStartWith('https://');
    banner.unmount();
    const hint = render(wrap(<PaperLoginLiveHint inPage={false} />));
    expect(within(hint.container).getByRole('link')).toBeTruthy();
  });
});

describe('notification settings in a switched page', () => {
  // One set of settings on the live api (#2362), channels set in live mode
  // only: a note and the way back, not paper rows over live settings
  test('a note with the switch back, no form', () => {
    const { container } = render(wrap(<NotificationSettingsPanel liveOnly />));
    const box = within(container);
    expect(box.getByText(t('paper-notification-live-only-title'))).toBeTruthy();
    expect(
      box.getByRole('button', { name: t('paper-notification-switch-live') }),
    ).toBeTruthy();
    expect(box.queryAllByRole('switch')).toHaveLength(0);
    expect(container.querySelector('[data-channel-tag]')).toBeNull();
  });
});

describe('after a fallback', () => {
  test('the live page says why, once', async () => {
    const store = new Map<string, string>([
      [PAPER_FALLBACK_KEY, JSON.stringify({ problem: 'not_allowed', at: 1 })],
    ]);
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => void store.delete(k),
    };
    const { container } = render(
      <>
        <ToastContainer />
        <TradeModeWatch mode='live' storage={storage} />
      </>,
    );
    await waitFor(() =>
      expect(container.textContent).toContain(t('paper-fallback-not-allowed')),
    );
    expect(store.has(PAPER_FALLBACK_KEY)).toBe(false);
  });

  test('a paper page leaves the marker alone (the loop guard reads it)', () => {
    const store = new Map<string, string>([
      [PAPER_FALLBACK_KEY, JSON.stringify({ problem: 'not_allowed', at: 1 })],
    ]);
    render(
      <TradeModeWatch
        mode='paper'
        storage={{
          getItem: (k) => store.get(k) ?? null,
          removeItem: (k) => void store.delete(k),
        }}
      />,
    );
    expect(store.has(PAPER_FALLBACK_KEY)).toBe(true);
  });
});
