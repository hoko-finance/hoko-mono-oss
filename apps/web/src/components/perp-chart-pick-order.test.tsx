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

// Same as quick-trade-overlay.test.tsx: with AUTH_ENABLED apiFetch first gets
// a Privy token, and without a Privy bridge it waits forever
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { ChartPickOrder } = await import('./perp-chart-pick-order');
type ChartPick = import('./perp-chart-pick-order').ChartPick;
const { updateTradePrefs } = await import('@/lib/trade-prefs');
const { useQuickTradeBridge } = await import('@/lib/vela/quick-trade-bridge');
type QuickTradeForm = import('@/lib/vela/quick-trade-bridge').QuickTradeForm;
const { EMPTY_QUICK_QTY, useQuickTradeQtyStore } = await import(
  '@/lib/vela/quick-trade-qty'
);
const { PerpRequestError, planPlaceErrorText } = await import(
  '@/lib/perp-orders'
);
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

/** Request bodies sent, by endpoint */
let orders: Record<string, unknown>[] = [];
let plans: Record<string, unknown>[] = [];
/** One-off strategy bodies (`POST /templates/adhoc`) */
let adhocs: Record<string, unknown>[] = [];
/** Next plan-order response: accepted, or a 422 with this code */
let planReject: string | undefined;
/** The contract's limit price band (Bitget's), absent = none (OKX) */
let priceBand: { buy: number; sell: number } | undefined;
/** The account read held until released (an account switch's first read) */
let holdAccount: Promise<void> | undefined;
/** Closed 1h bars `/perps/candles` answers with (#2514), or a failure */
let candleBars: number | 'fail' = 100;
/** Bars of a flat 2% range (ATR = 2% of the close), the last one forming */
function flatCandles(n: number) {
  const hour = 3_600_000;
  const now = Math.floor(Date.now() / hour) * hour;
  return Array.from({ length: n + 1 }, (_, i) => ({
    ts: now - (n - i) * hour,
    open: '100',
    // The forming bar's wild range must not count
    high: i === n ? '500' : '101',
    low: i === n ? '1' : '99',
    close: '100',
    volume: '1',
  }));
}
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : undefined;
      const url = String(req ? req.url : input);
      const method = (req?.method ?? init?.method ?? 'GET').toUpperCase();
      const body = async () =>
        JSON.parse(req ? await req.text() : String(init?.body ?? ''));
      if (url.includes('/perps/plan-orders') && method === 'POST') {
        const b = await body();
        plans.push(b);
        if (planReject) return json({ error: planReject }, 422);
        return json({
          planOrderId: 'p-1',
          triggerPrice: b.triggerPrice,
          quantity: b.quantity,
        });
      }
      if (url.includes('/perps/orders') && method === 'POST') {
        orders.push(await body());
        return json({
          orderId: 'o-1',
          quantity: '0.01',
          filledQuantity: '0',
          status: 'live',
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
      if (url.includes('/perps/candles')) {
        if (candleBars === 'fail') return json({ error: 'upstream' }, 502);
        return json(flatCandles(candleBars));
      }
      if (url.includes('/perps/account') && holdAccount) await holdAccount;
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
          ...(priceBand
            ? { perp: { inverse: false, maxLeverage: 100, priceBand } }
            : {}),
        });
      return json({});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
  updateTradePrefs(() => ({}));
  useQuickTradeBridge.setState({ form: undefined });
});
beforeEach(() => {
  orders = [];
  plans = [];
  adhocs = [];
  planReject = undefined;
  priceBand = undefined;
  candleBars = 100;
  updateTradePrefs(() => ({}));
  useQuickTradeQtyStore.setState({ symbol: undefined, qty: EMPTY_QUICK_QTY });
});

function form(over: Partial<QuickTradeForm> = {}): QuickTradeForm {
  return {
    exchange: 'okx',
    symbol: SYMBOL,
    base: 'BTC',
    lastPrice: 65000,
    markPrice: 65000,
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

const buyStop: ChartPick = {
  order: { side: 'buy', kind: 'stop' },
  price: '66000.0',
};
const buyStopLimit: ChartPick = {
  order: { side: 'buy', kind: 'stop-limit' },
  price: '66000.0',
};
const sellStopLimit: ChartPick = {
  order: { side: 'sell', kind: 'stop-limit' },
  price: '64000.0',
};
const sellLimit: ChartPick = {
  order: { side: 'sell', kind: 'limit' },
  price: '66000.0',
};

async function mount(
  pick: ChartPick,
  priceType: 'last' | 'mark' = 'mark',
  over: Partial<QuickTradeForm> = {},
  exchange: QuickTradeForm['exchange'] = 'okx',
  /** The market popover on screen (`pickPopoverShown`) */
  popoverShown = true,
) {
  useQuickTradeBridge.setState({ form: form({ exchange, ...over }) });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let closed = 0;
  const view = render(
    <QueryClientProvider client={client}>
      <ChartPickOrder
        exchange={exchange}
        symbol={SYMBOL}
        pick={pick}
        priceType={priceType}
        popoverShown={popoverShown}
        onClose={() => {
          closed++;
        }}
      />
    </QueryClientProvider>,
  );
  for (let i = 0; i < 6; i++) await flush();
  return { view, closed: () => closed };
}

const confirmButton = (label: string) =>
  within(document.body).getByRole('button', {
    name: label,
  }) as HTMLButtonElement;

describe('with quick-order confirmation on', () => {
  beforeEach(() => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
  });

  test('Buy Stop: a confirm dialog, no size form, nothing sent until confirmed', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    await mount(buyStop);
    const body = document.body.textContent ?? '';
    expect(body).toContain(
      t('perp-chart-pick-confirm-v0', { v0: t('perp-chart-pick-buy-stop') }),
    );
    expect(body).toContain('≥');
    expect(document.body.querySelector('input')).toBeNull();
    expect(plans.length).toBe(0);
  });

  test('confirming sends a plan order with the picked direction and the chart basis', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    const { closed } = await mount(buyStop, 'mark');
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans.length).toBe(1);
    expect(plans[0]).toMatchObject({
      side: 'buy',
      quantity: '0.01',
      triggerPrice: '66000.0',
      triggerSource: 'mark',
      triggerDirection: 'risesTo',
      execution: 'market',
      marginMode: 'cross',
      leverage: 10,
    });
    expect(orders.length).toBe(0);
    expect(closed()).toBe(1);
  });

  test('no size in the popover: the contract minimum, and the dialog says so', async () => {
    await mount(buyStop);
    const body = document.body.textContent ?? '';
    expect(body).toContain(t('perp-chart-pick-min-size-hint'));
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans[0]?.quantity).toBe('0.0001');
  });

  test('a size typed for another contract is not used', async () => {
    useQuickTradeQtyStore
      .getState()
      .set('ETH-USDT-PERP', { kind: 'input', value: '5' });
    await mount(buyStop);
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans[0]?.quantity).toBe('0.0001');
  });

  test('Sell Limit: a plain limit order at the picked price', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    await mount(sellLimit);
    fireEvent.click(confirmButton(t('perp-chart-pick-sell-limit')));
    for (let i = 0; i < 4; i++) await flush();
    expect(orders.length).toBe(1);
    expect(orders[0]).toMatchObject({
      side: 'sell',
      type: 'limit',
      price: '66000.0',
      quantity: '0.01',
    });
    expect(plans.length).toBe(0);
  });

  test('a limit on the far side of the last price warns it fills at once', async () => {
    await mount({ order: { side: 'sell', kind: 'limit' }, price: '64000.0' });
    expect(document.body.textContent).toContain(
      t('perp-chart-limit-fills-now-sell'),
    );
  });

  test('the stop-limit hint links to 交易设置 › 预设, opened over the confirm (#1830)', async () => {
    await mount(buyStopLimit, 'mark');
    const link = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent === t('perp-chart-pick-settings-presets'),
    );
    if (!link) throw new Error('no presets link in the stop-limit hint');
    fireEvent.click(link);
    for (let i = 0; i < 4; i++) await flush();
    const selected = document.body.querySelector(
      '[role=tab][data-state=active]',
    );
    expect(selected?.textContent).toBe(t('perp-trade-settings-tab-presets'));
    // The confirm stays underneath: closing the settings goes back to it
    expect(
      confirmButton(t('perp-chart-pick-buy-stop-limit')),
    ).not.toBeUndefined();
  });

  test('Buy Stop Limit (#1166): the same plan order, executing as a limit the default 0.1% above the trigger', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    await mount(buyStopLimit, 'mark');
    const body = document.body.textContent ?? '';
    // The dialog states both prices: 66,000 × 1.001 = 66,066
    expect(body).toContain(t('perp-chart-pick-row-limit'));
    expect(body).toContain('66,066.0');
    // The hint's {link} is a button that opens 交易设置 › 预设 (#1830)
    const [before = ''] = t('perp-chart-pick-stop-limit-hint').split('{link}');
    expect(body).toContain(before);
    expect(body).toContain(t('perp-chart-pick-settings-presets'));
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop-limit')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans.length).toBe(1);
    expect(plans[0]).toMatchObject({
      side: 'buy',
      triggerPrice: '66000.0',
      triggerSource: 'mark',
      triggerDirection: 'risesTo',
      execution: 'limit',
      price: '66066.0',
    });
  });

  test('the preset TTL: 15 minutes when never set, on limits and stops alike, and the dialog says so', async () => {
    const { view } = await mount(sellLimit);
    expect(document.body.textContent).toContain(
      t('perp-chart-pick-ttl-v0-v1', { v0: 15, v1: t('option-minutes') }),
    );
    fireEvent.click(confirmButton(t('perp-chart-pick-sell-limit')));
    for (let i = 0; i < 4; i++) await flush();
    expect(orders[0]).toMatchObject({ type: 'limit', ttlMinutes: 15 });
    view.unmount();
    for (const [pick, label] of [
      [buyStop, 'perp-chart-pick-buy-stop'],
      [sellStopLimit, 'perp-chart-pick-sell-stop-limit'],
    ] as const) {
      const m = await mount(pick);
      fireEvent.click(confirmButton(t(label)));
      for (let i = 0; i < 4; i++) await flush();
      m.view.unmount();
    }
    expect(plans.map((p) => p.ttlMinutes)).toEqual([15, 15]);
  });

  test('the preset TTL: hours are sent in minutes; cleared sends none', async () => {
    updateTradePrefs(() => ({ pendingOrderTtl: { value: 2, unit: 'hour' } }));
    const { view } = await mount(buyStop);
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 4; i++) await flush();
    view.unmount();
    updateTradePrefs(() => ({ pendingOrderTtl: null }));
    await mount(buyStop);
    expect(document.body.textContent).toContain(t('option-unlimited'));
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans[0]?.ttlMinutes).toBe(120);
    expect(plans[1]).toBeDefined();
    expect(plans[1]).not.toHaveProperty('ttlMinutes');
  });

  test('Sell Stop Limit follows the trade settings slippage, rounded down to the tick', async () => {
    // 64,000 × (1 − 0.37%) = 63,763.2
    updateTradePrefs(() => ({ slippagePct: 0.37 }));
    await mount(sellStopLimit);
    fireEvent.click(confirmButton(t('perp-chart-pick-sell-stop-limit')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans[0]).toMatchObject({
      side: 'sell',
      triggerPrice: '64000.0',
      triggerDirection: 'fallsTo',
      execution: 'limit',
      price: '63763.2',
    });
  });

  test("a stop limit past the contract's price band is held to it, and the dialog says the slippage was capped", async () => {
    // Bitget refuses a limit more than its ratio past the trigger (#1166
    // demo probe): 66,000 × 1.02 = 67,320, not 66,000 × 1.05 = 69,300
    priceBand = { buy: 0.02, sell: 0.02 };
    updateTradePrefs(() => ({ slippagePct: 5 }));
    await mount(buyStopLimit);
    const body = document.body.textContent ?? '';
    expect(body).toContain('67,320.0');
    expect(body).toContain(
      t('perp-chart-pick-slippage-v0-capped-at-v1', { v0: '5%', v1: '2%' }),
    );
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop-limit')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans[0]).toMatchObject({
      side: 'buy',
      triggerPrice: '66000.0',
      execution: 'limit',
      price: '67320.0',
    });
  });

  test('a Sell Stop Limit is held to the sell ratio; inside the band nothing is capped', async () => {
    priceBand = { buy: 0.02, sell: 0.03 };
    updateTradePrefs(() => ({ slippagePct: 5 }));
    const first = await mount(sellStopLimit);
    // 64,000 × 0.97 = 62,080
    expect(document.body.textContent ?? '').toContain(
      t('perp-chart-pick-slippage-v0-capped-at-v1', { v0: '5%', v1: '3%' }),
    );
    fireEvent.click(confirmButton(t('perp-chart-pick-sell-stop-limit')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans[0]).toMatchObject({ side: 'sell', price: '62080.0' });
    first.view.unmount();

    updateTradePrefs(() => ({ slippagePct: 2 }));
    await mount(sellStopLimit);
    const body = document.body.textContent ?? '';
    expect(body).toContain(
      `(${t('perp-chart-pick-slippage-v0', { v0: '2%' })})`,
    );
    expect(body).not.toContain(
      t('perp-chart-pick-slippage-v0-capped-at-v1', { v0: '2%', v1: '3%' }),
    );
  });

  test('a crossed stop is rejected and the dialog closes', async () => {
    planReject = 'trigger_price_crossed';
    const { closed } = await mount(buyStop);
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans.length).toBe(1);
    expect(closed()).toBe(1);
  });
});

describe('with quick-order confirmation off (one-click)', () => {
  beforeEach(() => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
  });

  test('places on mount, exactly once, without a dialog', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    const { closed } = await mount(buyStop);
    expect(plans.length).toBe(1);
    expect(plans[0]?.triggerDirection).toBe('risesTo');
    expect(closed()).toBe(1);
  });

  test('a real block (over the available margin) shows the dialog with the reason instead', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '1000000' });
    await mount(buyStop);
    expect(plans.length).toBe(0);
    expect(confirmButton(t('perp-chart-pick-buy-stop')).disabled).toBe(true);
  });

  test('a touch pick still confirms (#1161): nothing sent until the button', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    const { closed } = await mount({ ...buyStop, touch: true });
    expect(plans.length).toBe(0);
    expect(document.body.textContent).toContain(
      t('perp-chart-pick-confirm-v0', { v0: t('perp-chart-pick-buy-stop') }),
    );
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 4; i++) await flush();
    expect(plans.length).toBe(1);
    expect(closed()).toBe(1);
  });
});

describe('confirmed on the draft line (chart-pick-line)', () => {
  beforeEach(() => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
  });

  test('places on mount without the dialog even with quick-order confirmation on: the line was the confirmation', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    const { closed } = await mount({ ...buyStop, confirmed: true });
    expect(plans.length).toBe(1);
    expect(plans[0]?.triggerDirection).toBe('risesTo');
    expect(closed()).toBe(1);
  });

  test('a real block (over the available margin) sends nothing and shows no dialog: it closes (the reason is a toast)', async () => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '1000000' });
    const { closed } = await mount({ ...buyStop, confirmed: true });
    expect(plans.length).toBe(0);
    expect(
      within(document.body).queryByRole('button', {
        name: t('perp-chart-pick-buy-stop'),
      }),
    ).toBeNull();
    expect(closed()).toBe(1);
  });
});

describe('the risk preset on a confirmed draft (#1819)', () => {
  /** Buy Stop at 66,000 with its SL 1,000 below: 100 U → 0.1 BTC */
  const sized: ChartPick = {
    ...buyStop,
    confirmed: true,
    tpsl: { tp: [{ id: 1, price: '68000.0', ratio: '100' }], sl: '65000.0' },
    risk: { lossAmount: 100 },
  };
  const preset = (over: Record<string, unknown> = {}) =>
    updateTradePrefs((d) => ({
      ...d,
      draftRisk: { enabled: true, mode: 'amount', ...over },
    }));
  beforeEach(() => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
  });

  test('the size is the loss amount over the stop distance, not the popover size', async () => {
    preset();
    const { closed } = await mount(sized);
    expect(plans.length).toBe(1);
    expect(plans[0]?.quantity).toBe('0.1');
    expect(closed()).toBe(1);
  });

  test('preset off: the stamp is ignored, the popover size goes out', async () => {
    preset({ enabled: false });
    await mount(sized);
    expect(plans[0]?.quantity).toBe('0.01');
  });

  test('a size above max-open sends nothing (never clamped)', async () => {
    preset();
    await mount({ ...sized, risk: { lossAmount: 1_000_000 } });
    expect(plans.length).toBe(0);
  });

  test('isolated: an SL past the estimated liquidation sends nothing; cross only warns', async () => {
    preset();
    const deep: ChartPick = { ...sized, tpsl: { sl: '50000.0' } };
    useQuickTradeBridge.setState({ form: form({ marginMode: 'isolated' }) });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <ChartPickOrder
          exchange='okx'
          symbol={SYMBOL}
          pick={deep}
          priceType='mark'
          popoverShown
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );
    for (let i = 0; i < 6; i++) await flush();
    expect(plans.length).toBe(0);
    view.unmount();
    await mount(deep);
    expect(plans.length).toBe(1);
  });
});

/**
 * The popover in the "亏损额" (Loss) unit (#1974, user 2026-12-04): the
 * right-click / ⊕ order is sized from its loss amount and carries the same
 * one-off stop + TP as the panel and the popover (lossStopTemplate). 10x,
 * stop 50% → 5% from the anchor; R:R 2 → TP 10% from it
 */
describe('the popover in the Loss unit (#1974)', () => {
  const lossUnit = {
    qtyUnit: 'loss' as const,
    qtyUnits: ['base' as const, 'loss' as const],
  };
  const typed = (value: string) =>
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value }, 'loss');
  const strategy = (sl: string, tp: string) => ({
    rules: [
      {
        kind: 'fixed',
        side: 'sl',
        basis: 'change',
        value: sl,
        ratio: '100',
        exec: 'market',
      },
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'change',
        value: tp,
        ratio: '100',
        exec: 'limit',
      },
    ],
    triggerPriceType: 'last',
    tpTriggerPriceType: 'last',
    slTriggerPriceType: 'mark',
  });

  test('Sell Limit: sized from the loss at the limit, the dialog says so, the order carries one SL + one TP', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    typed('10');
    await mount(sellLimit, 'mark', lossUnit);
    const body = document.body.textContent ?? '';
    // 10 ÷ (66,000 × 5%) = 0.00303… → the 0.0001 lot
    expect(body).toContain(
      t('perp-chart-pick-loss-size-v0-v1', { v0: '0.003 BTC', v1: '10 USDT' }),
    );
    expect(body).toContain(
      t('perp-loss-sl-row-v0-v1', { v0: '69,300.0', v1: '+5.00%' }),
    );
    expect(body).toContain(
      t('perp-loss-tp-row-v0-v1-v2', { v0: '59,400.0', v1: '−10.00%', v2: 2 }),
    );
    expect(body).toContain(t('perp-chart-pick-loss-hint'));
    expect(body).not.toContain(t('perp-chart-pick-min-size-hint'));
    expect(orders.length).toBe(0);
    fireEvent.click(confirmButton(t('perp-chart-pick-sell-limit')));
    for (let i = 0; i < 6; i++) await flush();
    expect(adhocs).toEqual([strategy('5', '10')]);
    expect(orders.length).toBe(1);
    expect(orders[0]?.quantity).toBe('0.003');
    expect(orders[0]?.templateId).toBe('22222222-2222-4222-8222-222222222222');
  });

  test('one-click Buy Stop: the plan order carries the same strategy, sized at the trigger', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    typed('10');
    const { closed } = await mount(buyStop, 'mark', lossUnit);
    expect(adhocs).toEqual([strategy('5', '10')]);
    expect(plans.length).toBe(1);
    expect(plans[0]?.quantity).toBe('0.003');
    expect(plans[0]?.templateId).toBe('22222222-2222-4222-8222-222222222222');
    expect(closed()).toBe(1);
  });

  test('an empty box goes by the trade settings’ loss amount (default 100)', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    await mount(buyStop, 'mark', lossUnit);
    // 100 ÷ 3,300 = 0.0303…
    expect(plans[0]?.quantity).toBe('0.0303');
  });

  test('the reward:risk from the trade settings sets the TP (3.5 → 17.5%)', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    updateTradePrefs((d) => ({ ...d, draftRisk: { rewardRisk: 3.5 } }));
    typed('10');
    await mount(buyStop, 'mark', lossUnit);
    expect(adhocs).toEqual([strategy('5', '17.5')]);
  });

  test('Bitget plan orders: the dialog says the legs come from the platform once filled', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    typed('10');
    await mount(buyStop, 'mark', lossUnit, 'bitget');
    expect(document.body.textContent).toContain(
      t('perp-chart-pick-loss-platform-tpsl'),
    );
  });

  test('OKX plan orders and limits: no such note', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    typed('10');
    await mount(buyStop, 'mark', lossUnit);
    expect(document.body.textContent).not.toContain(
      t('perp-chart-pick-loss-platform-tpsl'),
    );
  });

  test('a percentage tier: sized by the tier, the order still carries the stop + TP (#1976)', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'pct', pct: 50 }, 'loss');
    await mount(buyStop, 'mark', lossUnit);
    const body = document.body.textContent ?? '';
    // No amount to size from: the tier's hint, not the loss-sized one
    expect(body).toContain(t('perp-chart-pick-loss-legs-hint'));
    expect(body).not.toContain(t('perp-chart-pick-loss-hint'));
    expect(body).toContain(
      t('perp-loss-sl-row-v0-v1', { v0: '62,700.0', v1: '−5.00%' }),
    );
    expect(body).toContain(
      t('perp-loss-tp-row-v0-v1-v2', { v0: '72,600.0', v1: '+10.00%', v2: 2 }),
    );
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 6; i++) await flush();
    // Used to go out bare: no strategy, no templateId
    expect(adhocs).toEqual([strategy('5', '10')]);
    expect(plans.length).toBe(1);
    expect(plans[0]?.templateId).toBe('22222222-2222-4222-8222-222222222222');
    // Half of max-open (BTC), nowhere near the default loss amount's 0.0303
    expect(Number(plans[0]?.quantity)).toBeGreaterThan(1);
  });

  /** ATR 2% × 1.5 = 3% (#2514); the bars before the grace use one fewer */
  const atrPrefs = () =>
    updateTradePrefs((d) => ({ ...d, draftRisk: { stopBasis: 'atr' } }));

  test.each([10, 3])(
    'ATR stop: 3%% away and the same size at %sx (#2514)',
    async (lev) => {
      updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
      atrPrefs();
      typed('10');
      await mount(buyStop, 'mark', {
        ...lossUnit,
        leverage: { long: lev, short: lev },
      });
      expect(adhocs).toEqual([strategy('3', '6')]);
      // 10 ÷ (66,000 × 3%) = 0.00505…
      expect(plans[0]?.quantity).toBe('0.005');
    },
  );

  test.each([
    ['fail' as const, () => t('perp-loss-atr-failed')],
    [5, () => t('perp-loss-atr-short-v0', { v0: '1.5×ATR(14, 1h)' })],
  ])(
    'no ATR (%s): blocked with the reason, never the stop percent instead',
    async (bars, why) => {
      updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
      atrPrefs();
      candleBars = bars;
      typed('10');
      await mount(buyStop, 'mark', lossUnit);
      expect(document.body.textContent).toContain(why());
      expect(confirmButton(t('perp-chart-pick-buy-stop')).disabled).toBe(true);
      expect(adhocs).toEqual([]);
      expect(plans.length).toBe(0);
    },
  );

  test('ATR stop past the est. liquidation price: isolated blocked, cross warned', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    atrPrefs();
    typed('10');
    // 50x: liquidated ~1.4% away, the stop is 3% away
    const at50 = { ...lossUnit, leverage: { long: 50, short: 50 } };
    const first = await mount(buyStop, 'mark', {
      ...at50,
      marginMode: 'isolated',
    });
    expect(confirmButton(t('perp-chart-pick-buy-stop')).disabled).toBe(true);
    expect(document.body.textContent).toContain(
      t('perp-loss-atr-beyond-liq-v0-v1-v2', {
        v0: t('perp-loss-stop-atr-v0', { v0: '1.5×ATR(14, 1h)' }),
        v1: '3.00%',
        v2: '50x',
      }),
    );
    first.view.unmount();
    await mount(buyStop, 'mark', { ...at50, marginMode: 'cross' });
    expect(confirmButton(t('perp-chart-pick-buy-stop')).disabled).toBe(false);
    expect(document.body.textContent).toContain(t('perp-loss-row-note'));
  });

  test('a short whose TP would sit at or below zero: blocked with its own reason, nothing sent (#1976)', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    typed('10');
    // 50% at 1x with R:R 2 → the TP needs a 100% fall
    const at1x = { ...lossUnit, leverage: { long: 1, short: 1 } };
    await mount(sellLimit, 'mark', at1x);
    const body = document.body.textContent ?? '';
    // One-click falls back to the dialog, which says why
    expect(body).toContain(
      t('perp-loss-short-tp-beyond-zero-v0-v1-v2-v3', {
        v0: '100',
        v1: '50%',
        v2: '1x',
        v3: 2,
      }),
    );
    expect(body).not.toContain(t('perp-loss-no-leverage'));
    expect(confirmButton(t('perp-chart-pick-sell-limit')).disabled).toBe(true);
    expect(adhocs).toEqual([]);
    expect(orders.length).toBe(0);
  });

  test('the long at the same settings goes out (TP at +100%)', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    typed('10');
    await mount(buyStop, 'mark', {
      ...lossUnit,
      leverage: { long: 1, short: 1 },
    });
    expect(adhocs).toEqual([strategy('50', '100')]);
    expect(plans.length).toBe(1);
  });

  test('other units: exactly as before — the popover size, no strategy', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' }, 'base');
    await mount(buyStop);
    expect(adhocs).toEqual([]);
    expect(plans[0]?.quantity).toBe('0.01');
    expect(plans[0]?.templateId).toBeUndefined();
  });

  /**
   * The popover off screen (turned off or collapsed; user 2026-12-07): the
   * order goes by the trade settings' loss amount as if the popover sat in
   * the Loss unit with an empty box — whatever unit / size the hidden box
   * holds
   */
  test('popover hidden: a Sell Limit goes by the settings’ loss amount and carries the SL + TP, whatever the hidden box holds', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' }, 'base');
    await mount(sellLimit, 'mark', {}, 'okx', false);
    const body = document.body.textContent ?? '';
    // 100 ÷ (66,000 × 5%) = 0.0303…
    expect(body).toContain(
      t('perp-chart-pick-loss-size-v0-v1', {
        v0: '0.0303 BTC',
        v1: '100 USDT',
      }),
    );
    expect(body).toContain(t('perp-chart-pick-loss-hint'));
    fireEvent.click(confirmButton(t('perp-chart-pick-sell-limit')));
    for (let i = 0; i < 6; i++) await flush();
    expect(adhocs).toEqual([strategy('5', '10')]);
    expect(orders[0]?.quantity).toBe('0.0303');
    expect(orders[0]?.templateId).toBe('22222222-2222-4222-8222-222222222222');
  });

  test('popover hidden, one-click Buy Stop: the settings’ amount (10 → 0.003), a percentage tier in the box ignored', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    updateTradePrefs((d) => ({ ...d, draftRisk: { lossAmount: 10 } }));
    useQuickTradeQtyStore.getState().set(SYMBOL, { kind: 'pct', pct: 50 });
    await mount(buyStop, 'mark', {}, 'okx', false);
    expect(adhocs).toEqual([strategy('5', '10')]);
    expect(plans[0]?.quantity).toBe('0.003');
  });

  test('the stamp wins: picked with the popover hidden, still the loss amount after it opens', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' }, 'base');
    // Live: the popover is on screen now; the pick was made with it hidden
    await mount({ ...sellLimit, popoverShown: false }, 'mark', {}, 'okx', true);
    expect(document.body.textContent ?? '').toContain(
      t('perp-chart-pick-loss-size-v0-v1', {
        v0: '0.0303 BTC',
        v1: '100 USDT',
      }),
    );
    fireEvent.click(confirmButton(t('perp-chart-pick-sell-limit')));
    for (let i = 0; i < 6; i++) await flush();
    expect(adhocs).toEqual([strategy('5', '10')]);
    expect(orders[0]?.quantity).toBe('0.0303');
  });

  test('the stamp wins the other way: picked with the popover shown, its size after it is collapsed', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' }, 'base');
    await mount({ ...buyStop, popoverShown: true }, 'mark', {}, 'okx', false);
    expect(adhocs).toEqual([]);
    expect(plans[0]?.quantity).toBe('0.01');
  });

  test('a draft drawn with the popover shown and its legs gone: the popover size, popover since collapsed', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' }, 'base');
    await mount(
      { ...buyStop, confirmed: true, popoverShown: true },
      'mark',
      {},
      'okx',
      false,
    );
    expect(plans[0]?.quantity).toBe('0.01');
  });

  test('popover hidden: a draft confirmed on the line keeps its own size (the line sized it)', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    await mount({ ...buyStop, confirmed: true }, 'mark', {}, 'okx', false);
    expect(adhocs).toEqual([]);
    expect(plans[0]?.quantity).toBe('0.0001');
  });
});

describe('reading the account (an account switch): wait, not "no tradable account"', () => {
  test('a confirmed pick neither closes nor reports while the account is still loading, then goes out', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    let release: () => void = () => {};
    holdAccount = new Promise((r) => {
      release = r;
    });
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
    const { closed } = await mount({ ...buyStop, confirmed: true });
    // Used to: block = "no tradable account connected" at once → toast + close
    expect(closed()).toBe(0);
    expect(plans.length).toBe(0);
    release();
    for (let i = 0; i < 6; i++) await flush();
    holdAccount = undefined;
    expect(plans.length).toBe(1);
    expect(closed()).toBe(1);
  });
});

test('planPlaceErrorText: a crossed trigger says so, not the TP/SL copy', () => {
  const crossed = new PerpRequestError('generic', {
    status: 422,
    code: 'trigger_price_crossed',
    ackUnknown: false,
  });
  expect(planPlaceErrorText(crossed)).toBe(t('perp-chart-stop-price-crossed'));
  expect(planPlaceErrorText(new Error('other'))).toBe('other');
});

/**
 * From a long / short position drawing (#2077): the drawing's stop and
 * target ride, the size is the drawing's loss over the stop distance, and
 * it always asks — on the draft line the line was the confirmation
 */
describe('a pick from the position drawing (#2077)', () => {
  /** Buy Stop at 66,000, stop 65,000, target 68,000, loss 100 → 0.1 BTC */
  const fromPosition: ChartPick = {
    ...buyStop,
    source: 'position',
    tpsl: { tp: [{ id: 1, price: '68000.0', ratio: '100' }], sl: '65000.0' },
    risk: { lossAmount: 100, lossUnit: true },
  };
  beforeEach(() => {
    useQuickTradeQtyStore
      .getState()
      .set(SYMBOL, { kind: 'input', value: '0.01' });
  });

  test('one-click off or on, it asks; the dialog spells out the loss-led size and both legs', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', false));
    await mount(fromPosition);
    expect(plans.length).toBe(0);
    const body = document.body.textContent ?? '';
    expect(body).toContain(
      t('perp-chart-pick-loss-size-v0-v1', { v0: '0.1 BTC', v1: '100 USDT' }),
    );
    expect(body).toContain(t('perp-chart-position-order-hint'));
    expect(body).toContain('68,000.0');
    expect(body).toContain('65,000.0');
    expect(body).not.toContain(t('perp-chart-pick-min-size-hint'));
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 6; i++) await flush();
    expect(adhocs.length).toBe(1);
    expect(plans.length).toBe(1);
    expect(plans[0]?.quantity).toBe('0.1');
    expect(plans[0]?.templateId).toBe('22222222-2222-4222-8222-222222222222');
  });

  test('the popover’s Loss unit adds none of its own legs', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'quick-order', true));
    await mount(fromPosition, 'mark', {
      qtyUnit: 'loss',
      qtyUnits: ['base', 'loss'],
    });
    expect(document.body.textContent ?? '').not.toContain(
      t('perp-chart-pick-loss-hint'),
    );
    fireEvent.click(confirmButton(t('perp-chart-pick-buy-stop')));
    for (let i = 0; i < 6; i++) await flush();
    // One strategy: the drawing's SL + TP, nothing from the popover's unit
    expect(adhocs.length).toBe(1);
    const rules = (adhocs[0]?.rules ?? []) as { side: string }[];
    expect(rules.map((r) => r.side).sort()).toEqual(['sl', 'tp']);
    expect(plans[0]?.quantity).toBe('0.1');
  });

  test('confirmed on the line: loss-sized with the preset off too', async () => {
    updateTradePrefs((d) => ({ ...d, draftRisk: { enabled: false } }));
    await mount({ ...fromPosition, confirmed: true });
    expect(plans.length).toBe(1);
    expect(plans[0]?.quantity).toBe('0.1');
  });
});
