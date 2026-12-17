import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { PerpPanelPosition, PositionTpslLeg } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { PriceLevel } from '@/lib/chart-overlays';
import { setupDom } from '../test/dom';

// Same as perp-chart-tpsl-split.test.tsx: under AUTH_ENABLED, apiFetch
// fetches a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { ChartTpslMergeAsk, useChartTpslAmend } = await import(
  './perp-chart-tpsl-amend'
);
const { PerpPositionTpslDialog } = await import(
  './tpsl/perp-position-tpsl-dialog'
);

/**
 * Host side of dragging a TP line onto another tier (#1433): the release
 * merges (`planMerge`, from = the dragged tier, into = the target) — the
 * request's shape per carrier (plan orders, platform legs, an exchange
 * whole-position leg replaced), when it goes through the editor, and what
 * the lines show in flight. fetch is stubbed per route like the split host's
 * test; the protection PUT's body is recorded.
 */

const realFetch = globalThis.fetch;
setupDom();

const WHO = 'long:cross';
const COND_A = '22222222-2222-4222-8222-222222222222';
const COND_B = '33333333-3333-4333-8333-333333333333';
let exchangeSide: unknown[] = [];
let platformSide: unknown[] = [];
let sent: unknown[] = [];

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
  updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
});

type Over = Partial<
  Pick<PerpPanelPosition, 'tpsl' | 'planTpsl' | 'platformTpsl'>
> & { exchange?: 'okx' | 'bitget' };
const position = ({ exchange = 'bitget', ...over }: Over) =>
  ({
    ref: { exchange, marketType: 'perp', symbol: 'ETH-USDT-PERP' },
    side: 'long',
    quantity: '0.04',
    entryPrice: '2000',
    markPrice: '2010',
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

const planOrder = (id: string, triggerPrice: string, quantity: string) => ({
  planOrderId: id,
  exchange: 'bitget',
  symbol: 'ETH-USDT-PERP',
  triggerPrice,
  triggerSource: 'mark',
  quantity,
  execution: 'market',
});
const platformLeg = (id: string, price: string, baseQty: string) => ({
  id,
  kind: 'tp',
  status: 'active',
  revision: 3,
  trigger: { source: 'mark', direction: 'risesTo', price },
  execution: { type: 'market' },
  quantity: '100',
  baseQty,
});
const exLeg = (
  leg: 'takeProfit' | 'stopLoss',
  orderId: string,
  triggerPrice: string,
) =>
  ({
    leg,
    orderId,
    triggerPrice,
    source: 'mark',
    execution: 'market',
  }) as PositionTpslLeg;

const level = (
  carrier: 'plan' | 'platform' | 'exchange',
  id: string,
  price: number,
  qty: number,
  exchange = 'bitget',
): PriceLevel => ({
  key: `tp:${carrier}:${id}:${price}:${WHO}`,
  kind: 'tp',
  price,
  tone: 'up',
  label: 'TP',
  who: WHO,
  leg: { carrier, id, side: 'tp' },
  estBasis: {
    side: 'long',
    entryPrice: 2000,
    quantity: qty,
    positionQuantity: 0.04,
    marginUsed: 8,
    exchange,
  },
});

async function mount(
  p: PerpPanelPosition,
  levels: PriceLevel[],
  exchange: 'okx' | 'bitget' = 'bitget',
  othersBusy?: (who: string) => boolean,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const ref: { host?: ReturnType<typeof useChartTpslAmend> } = {};
  function Harness() {
    ref.host = useChartTpslAmend({
      exchange,
      symbol: 'ETH-USDT-PERP',
      tick: '0.01',
      positions: [p],
      protection: levels,
      stale: false,
      readOnly: false,
      ...(othersBusy ? { othersBusy } : {}),
    });
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  // Let the conditional-order read and the instrument land: merging plans
  // against them
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await act(async () => {});
  return ref;
}

/** Drag `from` and release on `price` (0.1 per px: snap range 0.6) */
function dragOnto(
  ref: { host?: ReturnType<typeof useChartTpslAmend> },
  from: PriceLevel,
  price: number,
) {
  act(() => ref.host?.drag.start(from.key));
  act(() => ref.host?.drag.move(from.key, price, 0.1));
  act(() => ref.host?.drag.end(from.key, price, 0.1));
}

type AskProps = Parameters<typeof ChartTpslMergeAsk>[0];
/**
 * Released on another tier, the merge is always asked first (PR #1444
 * review): the dialog's props, after checking it's the question
 */
function asked(ref: { host?: ReturnType<typeof useChartTpslAmend> }) {
  const el = ref.host?.dialogs as ReactElement<AskProps> | null;
  expect(el?.type).toBe(ChartTpslMergeAsk);
  return (el as ReactElement<AskProps>).props;
}
/** Drag onto a tier and answer the question with "merge" */
function dragMerge(
  ref: { host?: ReturnType<typeof useChartTpslAmend> },
  from: PriceLevel,
  price: number,
) {
  dragOnto(ref, from, price);
  const { onMerge } = asked(ref);
  act(() => onMerge());
}

interface SentLeg {
  side: string;
  origin: {
    type: string;
    carrier?: string;
    planOrderId?: string;
    conditionalId?: string;
    orderId?: string;
  };
  trigger: string;
  qty?: string;
}
const legsOf = (req: unknown) =>
  (req as { legs: SentLeg[] }).legs.map((l) => {
    const o = l.origin;
    const id =
      o.type === 'new'
        ? 'new'
        : `${o.carrier}:${o.planOrderId ?? o.conditionalId ?? o.orderId}`;
    return `${id} ${l.side} ${l.trigger} ${l.qty ?? '-'}`;
  });

describe('TP line released on another tier: merge', () => {
  test('plan carriers: asked first, nothing sent until answered; merge → submitted directly — the dragged tier removed, the target takes both sizes; in flight shown', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    sent = [];
    exchangeSide = [
      planOrder('plan-1', '2080', '0.01'),
      planOrder('plan-2', '2120', '0.02'),
    ];
    platformSide = [];
    const a = level('plan', 'plan-1', 2080, 0.01);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const p = position({
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' },
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b]);
    dragOnto(ref, a, 2120.3);
    // Even with drag-amend off: a merge never goes out on the drag alone
    asked(ref);
    expect(sent).toEqual([]);
    act(() => asked(ref).onMerge());
    expect(ref.host?.dialogs).toBeNull();
    await waitFor(() => expect(sent.length).toBe(1));
    expect(legsOf(sent[0])).toEqual(['plan:plan-2 tp 2120 0.03']);
    const lines = ref.host?.decorate([
      {
        key: a.key,
        kind: 'tp',
        price: 2080,
        tone: 'up',
        phase: 'idle',
        label: 'TP',
        interactive: true,
        highlighted: false,
      },
      {
        key: b.key,
        kind: 'tp',
        price: 2120,
        tone: 'up',
        phase: 'idle',
        label: 'TP',
        interactive: true,
        highlighted: false,
      },
    ]);
    expect(lines?.map((l) => l.phase)).toEqual(['canceling', 'amending']);
  });

  test('platform legs: the dragged leg removed, the target resized in place', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    sent = [];
    exchangeSide = [];
    platformSide = [
      platformLeg(COND_A, '2080', '0.01'),
      platformLeg(COND_B, '2120', '0.01'),
    ];
    const a = level('platform', COND_A, 2080, 0.01);
    const b = level('platform', COND_B, 2120, 0.01);
    const p = position({
      platformTpsl: [
        { leg: 'takeProfit', triggerPrice: '2080', conditionalId: COND_A },
        { leg: 'takeProfit', triggerPrice: '2120', conditionalId: COND_B },
      ] as PerpPanelPosition['platformTpsl'],
    });
    const ref = await mount(p, [a, b]);
    dragMerge(ref, a, 2119.8);
    await waitFor(() => expect(sent.length).toBe(1));
    expect(legsOf(sent[0])).toEqual([`platform:${COND_B} tp 2120 0.02`]);
  });

  test('OKX exchange whole-position leg dragged onto a plan tier: the exchange leg goes, the plan tier takes the whole position', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    sent = [];
    exchangeSide = [planOrder('plan-2', '2120', '0.02')];
    platformSide = [];
    const a = level('exchange', 'ex-1', 2080, 0.04, 'okx');
    const b = level('plan', 'plan-2', 2120, 0.02, 'okx');
    const p = position({
      exchange: 'okx',
      tpsl: [exLeg('takeProfit', 'ex-1', '2080')],
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b], 'okx');
    dragMerge(ref, a, 2120);
    await waitFor(() => expect(sent.length).toBe(1));
    expect(legsOf(sent[0])).toEqual(['plan:plan-2 tp 2120 0.04']);
  });

  test('drag-amend on: the question is the confirmation — merge submits directly, no editor on top', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', true));
    sent = [];
    exchangeSide = [
      planOrder('plan-1', '2080', '0.01'),
      planOrder('plan-2', '2120', '0.02'),
    ];
    platformSide = [];
    const a = level('plan', 'plan-1', 2080, 0.01);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const p = position({
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' },
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b]);
    dragMerge(ref, a, 2120);
    expect(ref.host?.dialogs).toBeNull();
    await waitFor(() => expect(sent.length).toBe(1));
    expect(legsOf(sent[0])).toEqual(['plan:plan-2 tp 2120 0.03']);
  });

  test('re-price only: the #1049 amend to the release price (not the target’s), submitted directly; nothing merged', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', true));
    sent = [];
    exchangeSide = [
      planOrder('plan-1', '2080', '0.01'),
      planOrder('plan-2', '2120', '0.02'),
    ];
    platformSide = [];
    const a = level('plan', 'plan-1', 2080, 0.01);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const p = position({
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' },
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b]);
    dragOnto(ref, a, 2120.3);
    expect(asked(ref).price).toBe(2120.3);
    act(() => asked(ref).onReprice());
    const el = ref.host?.dialogs as ReactElement<{ trigger?: string }>;
    // The direct amend (no editor, even with drag-amend on), at 2120.30
    expect(el.type).not.toBe(PerpPositionTpslDialog);
    expect(el.type).not.toBe(ChartTpslMergeAsk);
    expect(el.props.trigger).toBe('2120.30');
  });

  test('discard: the line snaps back, nothing sent', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    sent = [];
    exchangeSide = [
      planOrder('plan-1', '2080', '0.01'),
      planOrder('plan-2', '2120', '0.02'),
    ];
    platformSide = [];
    const a = level('plan', 'plan-1', 2080, 0.01);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const p = position({
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' },
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b]);
    dragOnto(ref, a, 2120);
    act(() => asked(ref).onDiscard());
    expect(ref.host?.dialogs).toBeNull();
    const lines = ref.host?.decorate([
      {
        key: a.key,
        kind: 'tp',
        price: 2080,
        tone: 'up',
        phase: 'idle',
        label: 'TP',
        interactive: true,
        highlighted: false,
      },
    ]);
    expect(lines?.map((l) => [l.phase, l.price])).toEqual([['idle', 2080]]);
    await act(async () => {});
    expect(sent).toEqual([]);
  });

  test('Bitget attached pair dragged onto a plan tier: the editor, even with drag-amend off', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    sent = [];
    exchangeSide = [planOrder('plan-2', '2120', '0.02')];
    platformSide = [];
    const a = level('exchange', 'att-1', 2080, 0.04);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const p = position({
      tpsl: [
        exLeg('takeProfit', 'att-1', '2080'),
        exLeg('stopLoss', 'att-1', '1920'),
      ],
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b]);
    dragMerge(ref, a, 2120);
    expect((ref.host?.dialogs as ReactElement | null)?.type).toBe(
      PerpPositionTpslDialog,
    );
    expect(sent).toEqual([]);
  });

  test('out of the snap range: plain repricing (the #1049 amend), not a merge', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', true));
    sent = [];
    exchangeSide = [
      planOrder('plan-1', '2080', '0.01'),
      planOrder('plan-2', '2120', '0.02'),
    ];
    platformSide = [];
    const a = level('plan', 'plan-1', 2080, 0.01);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const p = position({
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' },
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b]);
    dragOnto(ref, a, 2110);
    const el = ref.host?.dialogs as ReactElement<{
      plan?: unknown;
      amend?: { trigger: string };
    }>;
    expect(el.type).toBe(PerpPositionTpslDialog);
    expect(el.props.plan).toBeUndefined();
    expect(el.props.amend?.trigger).toBe('2110.00');
  });
});

describe('the merge question', () => {
  const a = level('plan', 'plan-1', 2080, 0.01);
  const b = level('plan', 'plan-2', 2120, 0.02);
  const show = (price: number) => {
    const noop = () => {};
    const r = render(
      <ChartTpslMergeAsk
        from={a}
        into={b}
        price={price}
        tick='0.01'
        onMerge={noop}
        onReprice={noop}
        onDiscard={noop}
      />,
    );
    const names = [...document.body.querySelectorAll('button')].map(
      (x) => x.textContent ?? '',
    );
    r.unmount();
    return names;
  };
  test('released off the target price: merge / re-price to the release price / discard', () => {
    const names = show(2120.3);
    expect(names.some((n) => n.includes('2,120.30'))).toBe(true);
    expect(names.length).toBeGreaterThanOrEqual(3);
  });
  test('released exactly on the target price: no re-price (two tiers at one price is no re-price)', () => {
    const names = show(2120);
    expect(names.some((n) => n.includes('2,120'))).toBe(false);
  });
});

describe('a split of the same position in flight (PR #1444 review)', () => {
  test('dragging its lines does nothing: no merge question, nothing sent', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    sent = [];
    exchangeSide = [
      planOrder('plan-1', '2080', '0.01'),
      planOrder('plan-2', '2120', '0.02'),
    ];
    platformSide = [];
    const a = level('plan', 'plan-1', 2080, 0.01);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const p = position({
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' },
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b], 'bitget', (w) => w === WHO);
    dragOnto(ref, a, 2120);
    expect(ref.host?.dialogs).toBeNull();
    await act(async () => {});
    expect(sent).toEqual([]);
  });
});

describe('one protection change per position at a time (PR #1444 review)', () => {
  test('a merge in flight: the same position’s SL line is not draggable until it settles', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    sent = [];
    exchangeSide = [
      planOrder('plan-1', '2080', '0.01'),
      planOrder('plan-2', '2120', '0.02'),
    ];
    platformSide = [];
    const a = level('plan', 'plan-1', 2080, 0.01);
    const b = level('plan', 'plan-2', 2120, 0.02);
    const sl: PriceLevel = {
      ...a,
      key: `sl:plan:plan-9:1900:${WHO}`,
      kind: 'sl',
      price: 1900,
      tone: 'down',
      label: 'SL',
      leg: { carrier: 'plan', id: 'plan-9', side: 'sl' },
    };
    const p = position({
      planTpsl: [
        { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' },
        { leg: 'takeProfit', planOrderId: 'plan-2', triggerPrice: '2120' },
      ] as PerpPanelPosition['planTpsl'],
    });
    const ref = await mount(p, [a, b, sl]);
    const slLine = () =>
      ref.host
        ?.decorate([
          {
            key: sl.key,
            kind: 'sl',
            price: 1900,
            tone: 'down',
            phase: 'idle',
            label: 'SL',
            interactive: true,
            highlighted: false,
          },
        ])
        .find((l) => l.key === sl.key);
    expect(slLine()?.draggable).toBe(true);
    dragMerge(ref, a, 2120);
    await waitFor(() => expect(sent.length).toBe(1));
    expect(slLine()?.draggable).toBe(false);
  });
});
