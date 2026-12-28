import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import type { ExchangeAccount } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, within } from '@testing-library/react';
import { setupDom } from '../../test/dom';

// Same as perp-chart-pick-order.test.tsx: apiFetch waits for a Privy token
mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

// Vite's define injects these; lib/telemetry reads them at evaluation
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { toast } = await import('react-toastify');
const { t } = await import('@/i18n');
const { readThemeColors } = await import('@/lib/chart-theme');
const { perpMarketQuery } = await import('@/lib/perp-market');
const { useTradeAccountStore } = await import('@/lib/trade-account-store');
const chartTrading = await import('@/lib/vela/chart-trading');
const alertStore = await import('@/lib/price-alerts/store');
const { fakeServer, newAlert } = await import(
  '@/lib/price-alerts/test-fixtures'
);
const { MarketsWindowTrading } = await import('./markets-window-trading');
type WindowTradeHandle = import('./markets-window-trading').WindowTradeHandle;

setupDom();

const BTC = 'BTC-USDT-PERP';
const ETH = 'ETH-USDT-PERP';

const realFetch = globalThis.fetch;
beforeAll(() => {
  // What isn't seeded below never answers: "not read yet"
  globalThis.fetch = Object.assign(() => new Promise<Response>(() => {}), {
    preconnect: () => {},
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

let client: QueryClient;
beforeEach(() => {
  useTradeAccountStore.setState({ byExchange: {} });
  client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
    },
  });
  client.setQueryData(['exchange-accounts'], [
    { id: 'a', exchange: 'bitget', simulated: true, status: 'active' },
  ] as ExchangeAccount[]);
  client.setQueryData(['perp-positions'], { positions: [] });
  for (const symbol of [BTC, ETH]) {
    client.setQueryData(perpMarketQuery('bitget', true, symbol).queryKey, {
      ticker: { last: '100', markPrice: '100' },
    });
    leverage(symbol, { long: 10, short: 10 });
  }
});
const leverage = (symbol: string, v: object) =>
  client.setQueryData(['perp-leverage', 'bitget', 'a', symbol, 'isolated'], v);

/** One window's cell: what the trading layers ask of a Vela chart */
function fakeCell() {
  return {
    id: 'm1',
    host: document.createElement('div'),
    chart: {
      data: {},
      market: { symbol: `bitget_demo:${BTC}`, timeframe: '60' },
      ready: async () => {},
      on: () => () => {},
      indicators: () => [],
      addNativeIndicator: () => {},
      getVisibleRange: () => undefined,
    },
  };
}

/** The page's side: `tradesRef`, plus the order things were said in */
function page(tick: string | null = '0.1') {
  const cell = fakeCell();
  const handles = new Map<unknown, WindowTradeHandle>();
  const said: string[] = [];
  let showing = '';
  const onHandle = (chart: unknown, h: WindowTradeHandle | null) => {
    said.push(h ? showing : 'gone');
    if (h) handles.set(chart, h);
    else handles.delete(chart);
  };
  const ui = (symbol: string | null) => {
    showing = symbol ?? '';
    return (
      <QueryClientProvider client={client}>
        {symbol === null ? null : (
          <MarketsWindowTrading
            // As the page: another contract is another instance
            key={symbol}
            cell={cell as never}
            exchange='bitget'
            simulated
            symbol={symbol}
            tick={tick ?? undefined}
            colors={readThemeColors()}
            hours={null}
            latestTick={() => undefined}
            onHandle={onHandle}
            onDrawHline={() => {}}
            onAddAlert={() => {}}
            onEditAlert={() => {}}
          />
        )}
      </QueryClientProvider>
    );
  };
  const view = render(ui(BTC));
  return {
    handle: () => handles.get(cell.chart),
    said,
    show: (symbol: string | null) => view.rerender(ui(symbol)),
  };
}

describe('what the page’s menus find a window by (review of #2532)', () => {
  test('another contract: the old one’s goodbye comes before the new one’s hello', () => {
    const p = page();
    expect(p.handle()).toBeDefined();
    p.said.length = 0;
    p.show(ETH);
    // The other way round the window has no handle until something happens
    // to re-render it: dead order buttons on the drawings' bars and menus
    expect(p.said[0]).toBe('gone');
    expect(p.said.lastIndexOf('gone')).toBe(0);
    expect(p.said).toContain(ETH);
    expect(p.handle()).toBeDefined();
  });

  test('a window that stops trading has none', () => {
    const p = page();
    p.show(null);
    expect(p.handle()).toBeUndefined();
  });
});

describe('nothing is picked before the leverage and the tick size are read', () => {
  const tool = {
    side: 'buy' as const,
    entry: 100,
    stop: 95,
    target: 110,
    lossAmount: 10,
  };
  const pick = (p: ReturnType<typeof page>) => {
    const said = spyOn(toast, 'info').mockImplementation(() => 'id');
    try {
      act(() => p.handle()?.positionOrder?.pick(tool, 'market', false, 100));
      return said.mock.calls.map((c) => c[0]);
    } finally {
      said.mockRestore();
    }
  };
  const dialog = () =>
    within(document.body).queryByRole('button', {
      name: t('perp-chart-position-order-buy-market'),
    });

  test('both read: the order opens', () => {
    expect(pick(page())).toEqual([]);
    expect(dialog()).not.toBeNull();
  });

  test('no tick size, neither the chart’s nor the contract’s', () => {
    expect(pick(page(null))).toEqual([t('perp-quick-panel-not-ready')]);
    expect(dialog()).toBeNull();
  });

  test('one side’s leverage still missing; then a read that failed', () => {
    client.removeQueries({ queryKey: ['perp-leverage'] });
    expect(pick(page())).toEqual([t('perp-quick-reading-leverage')]);
    expect(dialog()).toBeNull();
    leverage(ETH, { error: 'timeout' });
    const p = page();
    p.show(ETH);
    expect(pick(p)).toEqual([t('perp-failed-load-leverage-settings')]);
    expect(dialog()).toBeNull();
  });

  test('never set on the exchange: the dialog to set it, then the order opens', async () => {
    const never = globalThis.fetch;
    const wrote: unknown[] = [];
    const json = (v: unknown) =>
      new Response(JSON.stringify(v), {
        headers: { 'content-type': 'application/json' },
      });
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(new URL(String(input), 'http://x'), init);
        if (!new URL(req.url).pathname.endsWith('/perps/leverage'))
          return new Promise<Response>(() => {});
        if (req.method === 'POST') {
          wrote.push(await req.json());
          return json({ ok: true });
        }
        return json({ marginMode: 'isolated', perSide: true });
      },
      { preconnect: () => {} },
    ) as typeof fetch;
    try {
      leverage(BTC, { marginMode: 'isolated', perSide: true });
      const p = page();
      const body = within(document.body);
      // No failure said, no order dialog: the leverage dialog, with why
      expect(pick(p)).toEqual([]);
      expect(dialog()).toBeNull();
      expect(
        body.getByText(
          t('perp-leverage-not-set-v0', { v0: t('positions-isolated') }),
        ),
      ).not.toBeNull();
      // Read again first; then both sides, at 1x: nothing picked for the user
      await body.findByText(t('perp-long-leverage'));
      expect(wrote).toEqual([]);
      await act(async () => {
        fireEvent.click(body.getByRole('button', { name: t('order-confirm') }));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(wrote).toEqual([
        {
          exchange: 'bitget',
          accountId: 'a',
          symbol: BTC,
          marginMode: 'isolated',
          long: 1,
          short: 1,
        },
      ]);
      expect(body.queryByText(t('perp-adjust-leverage'))).toBeNull();
      expect(pick(p)).toEqual([]);
      expect(dialog()).not.toBeNull();
    } finally {
      globalThis.fetch = never;
    }
  });
});

test('its price alerts are drawn with its orders, on its own feed only', async () => {
  const push = spyOn(chartTrading, 'pushOrderLines');
  alertStore.setPriceAlertsTransport(fakeServer().transport);
  await alertStore.loadPriceAlerts('u1');
  const alert = { exchange: 'bitget', symbol: BTC } as const;
  alertStore.createPriceAlert(newAlert({ ...alert, env: 'demo' }));
  alertStore.createPriceAlert(newAlert({ ...alert, env: 'live' }));
  page();
  expect(push.mock.calls.at(-1)?.[2]?.map((l) => l.label)).toEqual([
    '🔔 100.0',
  ]);
  push.mockRestore();
  await act(() => alertStore.loadPriceAlerts(null));
});
