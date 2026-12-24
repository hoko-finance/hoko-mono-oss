import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PerpPanelPosition } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from '@testing-library/react';
import { type PriceLevel, protectionLevels } from '@/lib/chart-overlays';
import { setupDom } from '../test/dom';

// Same as perp-chart-tpsl-merge.test.tsx: under AUTH_ENABLED, apiFetch
// fetches a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { t } = await import('@/i18n');
const { useChartBreakEvenStop } = await import('./perp-chart-break-even-stop');
const { useChartTpslAmend } = await import('./perp-chart-tpsl-amend');
const { useChartTpslDrag } = await import('./perp-chart-tpsl-drag');
const { ChartTapMenu } = await import('./perp-chart-tap-menu');

/**
 * "保本止损" (Break-even stop, #2527) wired the way the chart panel does it:
 * the dialog, then the drag-out host (new stop) or the amend host (moved
 * stop). fetch is stubbed per route; the protection PUT's body is recorded.
 * The confirmation settings keep their defaults (both on): the menu's own
 * dialog is the only one.
 */

const realFetch = globalThis.fetch;
setupDom();

const WHO = 'long:cross';
const COND = '22222222-2222-4222-8222-222222222222';
let exchangeSide: unknown[] = [];
let platformSide: unknown[] = [];
let sent: Record<string, unknown>[] = [];

beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.includes('accounts')) return json([]);
      if (url.includes('trigger-orders'))
        return json({ exchangeSide, platformSide });
      if (url.includes('/perps/instrument'))
        return json({
          tickSize: '0.01',
          lotSize: '0.001',
          minTradeSize: '0.001',
        });
      if (url.includes('/perps/positions/protection')) {
        const body =
          init?.body ??
          (input instanceof Request ? await input.text() : undefined);
        sent.push(JSON.parse(String(body)));
        return json({ ok: true, results: [] });
      }
      return json({});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const position = (over: Partial<PerpPanelPosition> = {}) =>
  ({
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
    side: 'long',
    quantity: '0.04',
    entryPrice: '2000',
    // Off the 0.01 grid: a long rounds up
    breakEvenPrice: '2002.003',
    markPrice: '2050',
    unrealizedPnl: '0',
    marginMode: 'cross',
    leverage: 10,
    simulated: true,
    accountId: '11111111-1111-4111-8111-111111111111',
    tpsl: [],
    planTpsl: [],
    platformTpsl: [],
    ...over,
  }) as unknown as PerpPanelPosition;
const planStop = (over: Record<string, unknown> = {}) => ({
  planOrderId: 'plan-1',
  exchange: 'okx',
  symbol: 'ETH-USDT-PERP',
  triggerPrice: '1950',
  triggerSource: 'mark',
  quantity: '0.04',
  execution: 'market',
  ...over,
});
const withPlanStop = (over: Partial<PerpPanelPosition> = {}) =>
  position({
    planTpsl: [
      { leg: 'stopLoss', planOrderId: 'plan-1', triggerPrice: '1950' },
    ] as PerpPanelPosition['planTpsl'],
    ...over,
  });

async function mount(
  first: PerpPanelPosition,
  /** A host that won't take the change (busy with another position) */
  refuse?: { current: boolean },
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  type Host = ReturnType<typeof useChartBreakEvenStop>;
  const ref: {
    host?: Host;
    drag?: ReturnType<typeof useChartTpslDrag>;
    amend?: ReturnType<typeof useChartTpslAmend>;
  } = {};
  function Harness({ p }: { p: PerpPanelPosition }) {
    const protection: PriceLevel[] = protectionLevels([p], {
      exchangeSide: exchangeSide as never,
      platformSide: platformSide as never,
    });
    // readOnly = the small screen
    const common = {
      exchange: 'okx' as const,
      tick: '0.01',
      positions: [p],
      protection,
      stale: false,
      readOnly: true,
    };
    const drag = useChartTpslDrag({ ...common, always: false });
    const amend = useChartTpslAmend({ ...common, symbol: 'ETH-USDT-PERP' });
    ref.drag = drag;
    ref.amend = amend;
    ref.host = useChartBreakEvenStop({
      ...common,
      busy: (who) => drag.busyWhos.has(who) || amend.busyWhos.has(who),
      place: (who, price) =>
        refuse?.current !== true && drag.placeAt(who, 'sl', price),
      move: amend.moveTo,
    });
    return (
      <>
        {drag.dialogs}
        {amend.dialogs}
        {ref.host.dialogs}
      </>
    );
  }
  const tree = (p: PerpPanelPosition) => (
    <QueryClientProvider client={client}>
      <Harness p={p} />
    </QueryClientProvider>
  );
  const view = render(tree(first));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await act(async () => {});
  const body = () => within(document.body);
  return {
    hosts: ref,
    item: () => ref.host?.itemOf(WHO),
    open: async () => {
      act(() => ref.host?.open(WHO));
      await waitFor(() => expect(client.isFetching()).toBe(0));
      await act(async () => {});
    },
    confirm: () =>
      body().queryByRole('button', {
        name: t('perp-chart-break-even-stop-confirm'),
      }) as HTMLButtonElement | null,
    has: (text: string) => body().queryByText(text) !== null,
    update: (p: PerpPanelPosition) => act(() => view.rerender(tree(p))),
  };
}
const legsOf = (req: Record<string, unknown> | undefined) =>
  (req?.legs ?? []) as Record<string, unknown>[];
const click = (b: HTMLElement | null) =>
  act(() => {
    if (b) fireEvent.click(b);
  });

describe('break-even stop from the touch position menu', () => {
  test('no stop: nothing sent until confirmed, then one new whole-position stop at the rounded-up break-even, mark + market', async () => {
    sent = [];
    exchangeSide = [];
    platformSide = [];
    const ui = await mount(position());
    expect(ui.item()).toEqual({ listed: true, price: 2002.01 });
    await ui.open();
    expect(sent).toEqual([]);
    expect(ui.has(t('perp-chart-break-even-stop-intro'))).toBe(true);
    expect(
      ui.has(
        t('perp-chart-break-even-stop-hint-market', {
          v0: t('order-mark-price'),
          v1: '2,002.01',
        }),
      ),
    ).toBe(true);
    await click(ui.confirm());
    await waitFor(() => expect(sent.length).toBe(1));
    expect(legsOf(sent[0]).length).toBe(1);
    expect(legsOf(sent[0])[0]).toMatchObject({
      side: 'sl',
      kind: 'fixed',
      trigger: '2002.01',
      qty: '0.04',
      exec: { type: 'market' },
      src: 'mark',
      origin: { type: 'new' },
    });
    expect(sent[0]?.remove).toEqual([]);
    // In flight until the new stop shows on the list: not offered again
    expect(ui.item()?.blocked).toBe(t('perp-chart-break-even-stop-busy'));
  });

  test('one stop: that leg moved in place, its size and execution kept (a limit moves along)', async () => {
    sent = [];
    platformSide = [];
    exchangeSide = [planStop({ execution: 'limit', price: '1948' })];
    const ui = await mount(withPlanStop());
    await ui.open();
    expect(ui.has('1,950.00 → 2,002.01')).toBe(true);
    expect(
      ui.has(
        t('perp-chart-break-even-stop-hint-limit', {
          v0: t('order-mark-price'),
          v1: '2,002.01',
          v2: '2,000.01',
        }),
      ),
    ).toBe(true);
    await click(ui.confirm());
    await waitFor(() => expect(sent.length).toBe(1));
    expect(legsOf(sent[0]).length).toBe(1);
    expect(legsOf(sent[0])[0]).toMatchObject({
      trigger: '2002.01',
      qty: '0.04',
      exec: { type: 'limit', price: '2000.01' },
      origin: { type: 'existing', carrier: 'plan', planOrderId: 'plan-1' },
    });
    expect(sent[0]?.remove).toEqual([]);
  });

  test('breakeven and its ladder go back as they were', async () => {
    sent = [];
    exchangeSide = [];
    const tp = (id: string, price: string, baseQty: string) => ({
      id,
      kind: 'tp',
      status: 'active',
      revision: 1,
      trigger: { source: 'mark', direction: 'risesTo', price },
      execution: { type: 'market' },
      quantity: '100',
      baseQty,
    });
    const T1 = '33333333-3333-4333-8333-333333333331';
    const T2 = '33333333-3333-4333-8333-333333333332';
    platformSide = [
      {
        ...tp(COND, '1950', '0.04'),
        kind: 'sl',
        trigger: { source: 'mark', direction: 'fallsTo', price: '1950' },
        breakevenAfterTp: true,
        breakevenMode: 'ladder',
      },
      tp(T1, '2100', '0.01'),
      tp(T2, '2200', '0.01'),
    ];
    const ui = await mount(
      position({
        platformTpsl: [
          { leg: 'stopLoss', triggerPrice: '1950', conditionalId: COND },
          { leg: 'takeProfit', triggerPrice: '2100', conditionalId: T1 },
          { leg: 'takeProfit', triggerPrice: '2200', conditionalId: T2 },
        ] as PerpPanelPosition['platformTpsl'],
      }),
    );
    await ui.open();
    await click(ui.confirm());
    await waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0]).toMatchObject({ breakeven: true, breakevenMode: 'ladder' });
    expect(legsOf(sent[0]).map((l) => `${l.side} ${l.trigger}`)).toEqual([
      'sl 2002.01',
      'tp 2100',
      'tp 2200',
    ]);
  });

  test('a stop on part of the position opens the editor instead; nothing sent', async () => {
    sent = [];
    platformSide = [];
    exchangeSide = [planStop({ quantity: '0.01' })];
    const ui = await mount(withPlanStop());
    await ui.open();
    expect(ui.confirm()).toBeNull();
    expect(ui.has(t('tpsl-tp-sl'))).toBe(true);
    expect(sent).toEqual([]);
  });

  test('price falls back past break-even while the dialog is open: confirm off, with the reason', async () => {
    sent = [];
    exchangeSide = [];
    platformSide = [];
    const ui = await mount(position());
    await ui.open();
    expect(ui.confirm()?.disabled).toBe(false);
    await ui.update(position({ markPrice: '2001' }));
    expect(ui.confirm()?.disabled).toBe(true);
    expect(ui.has(t('perp-chart-break-even-stop-not-past'))).toBe(true);
    expect(sent).toEqual([]);
  });

  test('break-even price gone while the dialog is open: confirm off, with the reason', async () => {
    sent = [];
    exchangeSide = [];
    platformSide = [];
    const ui = await mount(position());
    await ui.open();
    const { breakEvenPrice: _none, ...bare } = position();
    await ui.update(bare as PerpPanelPosition);
    expect(ui.confirm()?.disabled).toBe(true);
    expect(ui.has(t('perp-chart-break-even-stop-no-price'))).toBe(true);
    expect(ui.has(t('perp-chart-tpsl-loading'))).toBe(false);
    expect(sent).toEqual([]);
  });

  test("the stop's details can't be read: greyed, the editor doesn't open", async () => {
    sent = [];
    exchangeSide = [];
    platformSide = [];
    const ui = await mount(withPlanStop());
    expect(ui.item()?.blocked).toBe(t('perp-chart-break-even-stop-unread'));
    await ui.open();
    expect(ui.confirm()).toBeNull();
    expect(ui.has(t('tpsl-tp-sl'))).toBe(false);
  });

  test("the host doesn't take it: the dialog stays, nothing sent, confirming again works", async () => {
    sent = [];
    exchangeSide = [];
    platformSide = [];
    const refuse = { current: true };
    const ui = await mount(position(), refuse);
    await ui.open();
    await click(ui.confirm());
    expect(ui.confirm()?.disabled).toBe(false);
    expect(sent).toEqual([]);
    refuse.current = false;
    await click(ui.confirm());
    await waitFor(() => expect(sent.length).toBe(1));
    expect(ui.confirm()).toBeNull();
  });

  test('both hosts say when they refuse: another change open, or the line / position gone', async () => {
    platformSide = [];
    exchangeSide = [planStop()];
    const ui = await mount(withPlanStop());
    const key = `sl:p:plan-1:1950:${WHO}`;
    const { drag, amend } = ui.hosts;
    expect(amend?.moveTo('sl:p:gone:1:x', 2002.01, 'editor')).toBe(false);
    expect(drag?.placeAt('short:cross', 'sl', 2002.01)).toBe(false);
    act(() => {
      expect(amend?.moveTo(key, 2002.01, 'editor')).toBe(true);
      drag?.openEditor(WHO, 'tp');
    });
    expect(ui.hosts.amend?.moveTo(key, 2002.01, 'editor')).toBe(false);
    expect(ui.hosts.drag?.placeAt(WHO, 'sl', 2002.01)).toBe(false);
  });

  test('no break-even price from the exchange: not listed (the average entry is never used)', async () => {
    exchangeSide = [];
    platformSide = [];
    const { breakEvenPrice: _none, ...bare } = position();
    const ui = await mount(bare as PerpPanelPosition);
    expect(ui.item()).toEqual({ listed: false });
  });
});

test('tap menu: a blocked item is greyed and says why; the others stay tappable', async () => {
  const picked: string[] = [];
  const why = t('perp-chart-break-even-stop-not-past');
  const view = render(
    <ChartTapMenu
      title='Long'
      items={['close-all', 'stop-break-even']}
      tick='0.01'
      blocked={{ 'stop-break-even': why }}
      onPick={(it) => picked.push(it)}
      onClose={() => {}}
    />,
  );
  const body = within(view.baseElement as HTMLElement);
  const label = t('perp-chart-menu-stop-break-even');
  const item = body.getByRole('button', { name: label }) as HTMLButtonElement;
  expect(item.disabled).toBe(true);
  expect(
    body.queryByText(t('perp-chart-menu-blocked', { v0: label, v1: why })),
  ).not.toBeNull();
  await click(item);
  await click(
    body.getByRole('button', { name: t('perp-chart-menu-close-all') }),
  );
  expect(picked).toEqual(['close-all']);
});

/**
 * The chart host itself is too heavy to mount here, and the hosts next to this one
 * do gate on the layer (`layers.tpsl ? protection : NO_LEVELS`), so "aligning"
 * the amend host with them reads like a cleanup: a hidden stop could then
 * neither be moved nor be seen as this position's stop (PR #2530 review)
 */
test('chart host wiring: moving a stop reads every protection line, drawn or not', () => {
  const src = readFileSync(
    join(import.meta.dir, 'perp-chart-host.tsx'),
    'utf8',
  );
  for (const host of [
    'useChartTpslAmend',
    'useChartTpslDrag',
    'useChartBreakEvenStop',
  ]) {
    const call = src.split(`= ${host}({`)[1]?.split('\n  });')[0] ?? '';
    expect(call).toMatch(/^ {4}protection,$/m);
    expect(call).toMatch(/^ {4}positions: trackPositions,$/m);
  }
  expect(src).toContain('withTrackPrices(positions, {');
});
