import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import type { ExchangeAccount, PerpPanelPosition } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, within } from '@testing-library/react';
import { setupDom } from '../test/dom';

// Same as perp-chart-pick-order.test.tsx: apiFetch waits for a Privy token
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

// Vite's define injects these; lib/telemetry reads them at evaluation
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { t } = await import('@/i18n');
const { perpMarketQuery } = await import('@/lib/perp-market');
const { BREAK_EVEN_STOP_BUTTON } = await import('@/lib/vela/break-even-stop');
const { usePerpChartHost } = await import('./perp-chart-host');

setupDom();

const SYMBOL = 'ETH-USDT-PERP';
const WHO = 'long:cross';

const realFetch = globalThis.fetch;
beforeAll(() => {
  // What isn't seeded below never answers
  globalThis.fetch = Object.assign(() => new Promise<Response>(() => {}), {
    preconnect: () => {},
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

/** The host both pages use, with one long; `mark` = the ticker's */
function mount(mark: string, breakEvenPrice?: string) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
    },
  });
  client.setQueryData(['exchange-accounts'], [
    { id: 'a', exchange: 'bitget', simulated: true, status: 'active' },
  ] as ExchangeAccount[]);
  client.setQueryData(['perp-positions'], {
    positions: [
      {
        ref: { exchange: 'bitget', marketType: 'perp', symbol: SYMBOL },
        side: 'long',
        quantity: '0.04',
        entryPrice: '2000',
        markPrice: mark,
        unrealizedPnl: '0',
        marginMode: 'cross',
        leverage: 10,
        simulated: true,
        accountId: 'a',
        tpsl: [],
        planTpsl: [],
        platformTpsl: [],
        ...(breakEvenPrice ? { breakEvenPrice } : {}),
      } as unknown as PerpPanelPosition,
    ],
  });
  client.setQueryData(perpMarketQuery('bitget', true, SYMBOL).queryKey, {
    ticker: { last: mark, markPrice: mark },
  });
  let host: ReturnType<typeof usePerpChartHost> | undefined;
  function Chart() {
    host = usePerpChartHost({
      exchange: 'bitget',
      simulated: true,
      symbol: SYMBOL,
      base: 'ETH',
      tick: '0.01',
      compact: false,
      priceType: 'last',
      popover: false,
      limitOrders: true,
    });
    return host.overlays;
  }
  render(
    <QueryClientProvider client={client}>
      <Chart />
    </QueryClientProvider>,
  );
  const entry = () => host?.chart.orderLines.find((l) => l.kind === 'entry');
  const key = entry()?.key ?? '';
  const actions = () => {
    if (!host) throw new Error('no host');
    return host.chart.lineActions;
  };
  return {
    ref: () => entry()?.ref,
    button: () =>
      entry()?.buttons?.find((b) => b.id === BREAK_EVEN_STOP_BUTTON),
    hover: () => act(() => actions().hover(key, undefined)),
    press: () => act(() => actions().button(key, BREAK_EVEN_STOP_BUTTON, 0)),
    title: () => actions().buttonTitle?.(key, BREAK_EVEN_STOP_BUTTON),
    dialog: () =>
      within(document.body).queryByText(t('perp-chart-break-even-stop-title')),
  };
}

test('desktop break-even stop (#2541): on hover, says the price, opens the touch menu’s own dialog', () => {
  const c = mount('2050', '2002.4');
  expect(c.ref()).toBe(WHO);
  expect(c.button()).toBeUndefined();
  c.hover();
  expect(c.button()?.muted).toBeUndefined();
  expect(c.button()?.text).toBe(t('perp-chart-break-even-stop-button'));
  expect(c.title()).toBe(
    t('perp-chart-break-even-stop-button-title', { v0: '2,002.40' }),
  );
  expect(c.dialog()).toBeNull();
  c.press();
  expect(c.dialog()).not.toBeNull();
});

test('price not past break-even: disabled, the tooltip says why, a press opens nothing', () => {
  const c = mount('2001', '2002.4');
  c.hover();
  expect(c.button()?.muted).toBe(true);
  expect(c.title()).toBe(
    t('perp-chart-menu-blocked', {
      v0: t('perp-chart-menu-stop-break-even'),
      v1: t('perp-chart-break-even-stop-not-past'),
    }),
  );
  c.press();
  expect(c.dialog()).toBeNull();
});

test('no break-even price from the exchange: no button', () => {
  const c = mount('2050');
  c.hover();
  expect(c.ref()).toBe(WHO);
  expect(c.button()).toBeUndefined();
});
