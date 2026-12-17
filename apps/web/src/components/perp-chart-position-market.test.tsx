import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, within } from '@testing-library/react';
import { setupDom } from '../test/dom';

// Same as perp-chart-pick-order.test.tsx: apiFetch waits for a Privy token
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { ChartPositionMarket } = await import('./perp-chart-position-market');
const { updateTradePrefs } = await import('@/lib/trade-prefs');
const { useQuickTradeBridge } = await import('@/lib/vela/quick-trade-bridge');
type QuickTradeForm = import('@/lib/vela/quick-trade-bridge').QuickTradeForm;
type PositionTool = import('@/lib/vela/position-order').PositionTool;
const { draftTpslTemplate } = await import('@/lib/vela/draft-tpsl');
const { t } = await import('@/i18n');

const realFetch = globalThis.fetch;
setupDom();

const ACC = '11111111-1111-4111-8111-111111111111';
const SYMBOL = 'BTC-USDT-PERP';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

let orders: Record<string, unknown>[] = [];
let adhocs: Record<string, unknown>[] = [];
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : undefined;
      const url = String(req ? req.url : input);
      const method = (req?.method ?? init?.method ?? 'GET').toUpperCase();
      const body = async () =>
        JSON.parse(req ? await req.text() : String(init?.body ?? ''));
      if (url.includes('/perps/orders') && method === 'POST') {
        orders.push(await body());
        return json({
          orderId: 'o-1',
          quantity: '0.1',
          filledQuantity: '0.1',
          status: 'filled',
        });
      }
      if (url.includes('/templates/adhoc') && method === 'POST') {
        adhocs.push(await body());
        return json({ id: '22222222-2222-4222-8222-222222222222' });
      }
      if (url.includes('/exchange-accounts'))
        return json([
          {
            id: ACC,
            exchange: 'okx',
            status: 'active',
            simulated: true,
            label: 'test',
          },
        ]);
      if (url.includes('/perps/account'))
        return json({
          accountId: ACC,
          availableMargin: '100000',
          walletBalance: '100000',
        });
      if (url.includes('/perps/instrument'))
        return json({
          lotSize: '0.0001',
          minTradeSize: '0.0001',
          contractMultiplier: '1',
          tickSize: '0.1',
        });
      return json({});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  updateTradePrefs(() => ({}));
  useQuickTradeBridge.setState({ form: undefined });
});
beforeEach(() => {
  orders = [];
  adhocs = [];
  updateTradePrefs(() => ({}));
});

function form(over: Partial<QuickTradeForm> = {}): QuickTradeForm {
  return {
    exchange: 'okx',
    symbol: SYMBOL,
    base: 'BTC',
    lastPrice: 65000,
    markPrice: 65010,
    book: undefined,
    qtyUnit: 'base',
    qtyUnits: ['base'],
    setQtyUnit: () => {},
    marginMode: 'cross',
    leverage: { long: 10, short: 10 },
    leverageSynced: true,
    template: undefined,
    templatesUnready: undefined,
    templateBlocked: undefined,
    ...over,
  };
}

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

/** Long, entry 64,990: the last price 65,000 is 0.015% past it */
const tool: PositionTool = {
  side: 'buy',
  entry: 64990,
  stop: 64000,
  target: 67000,
  lossAmount: 100,
};

async function mount(p: PositionTool, over: Partial<QuickTradeForm> = {}) {
  useQuickTradeBridge.setState({ form: form(over) });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let closed = 0;
  render(
    <QueryClientProvider client={client}>
      <ChartPositionMarket
        exchange='okx'
        symbol={SYMBOL}
        tool={p}
        onClose={() => {
          closed++;
        }}
      />
    </QueryClientProvider>,
  );
  for (let i = 0; i < 6; i++) await flush();
  return { closed: () => closed };
}

const button = () =>
  within(document.body).getByRole('button', {
    name: t('perp-chart-position-order-buy-market'),
  }) as HTMLButtonElement;

describe('market from the position drawing (#2077)', () => {
  test('sized at the last price, legs converted from the mark, sent on confirm only', async () => {
    const { closed } = await mount(tool);
    expect(orders.length).toBe(0);
    // 100 ÷ (65,000 − 64,000) = 0.1
    expect(document.body.textContent ?? '').toContain(
      t('perp-chart-pick-loss-size-v0-v1', { v0: '0.1 BTC', v1: '100 USDT' }),
    );
    fireEvent.click(button());
    for (let i = 0; i < 6; i++) await flush();
    expect(adhocs).toEqual([
      draftTpslTemplate(
        { side: 'buy', kind: 'limit' },
        { sl: '64000.0', tp: [{ id: 1, price: '67000.0', ratio: '100' }] },
        65010,
        0.1,
      ) as unknown as Record<string, unknown>,
    ]);
    expect(orders.length).toBe(1);
    expect(orders[0]).toMatchObject({
      type: 'market',
      side: 'buy',
      quantity: '0.1',
      templateId: '22222222-2222-4222-8222-222222222222',
    });
    expect(closed()).toBe(1);
  });

  test('past the slippage: the reason shows, the button is off, nothing sent', async () => {
    // Entry 64,900 → the last 65,000 is 0.154% past it; slippage 0.1%
    await mount({ ...tool, entry: 64900, stop: 63000 });
    expect(button().disabled).toBe(true);
    expect(document.body.textContent ?? '').toContain(
      t('perp-chart-position-order-over-slippage-v0-v1', {
        v0: '0.154%',
        v1: '0.1%',
      }),
    );
    expect(orders.length).toBe(0);
  });
});
