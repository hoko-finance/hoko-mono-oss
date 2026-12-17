import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { PerpPanelPosition, PositionTpslLeg } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { PriceLevel } from '@/lib/chart-overlays';
import { setupDom } from '../test/dom';

// Same as perp-chart-tpsl-drag.test.tsx: under AUTH_ENABLED, apiFetch
// fetches a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { useChartTpslSplit } = await import('./perp-chart-tpsl-split');
const { PerpPositionTpslDialog } = await import(
  './tpsl/perp-position-tpsl-dialog'
);
const { DRAG_SPLIT_BUTTON } = await import('@/lib/vela/tpsl-split-drag');

/**
 * Host side of the `+TP` split (#1431): which way a release goes — the
 * request submitted directly when the plan allows it and the `drag-tpsl`
 * confirmation is off, the editor otherwise — and the request's shape.
 * fetch is stubbed per route: the conditional-order read (plan carrier
 * details), the instrument (lot grid / min size), and the protection PUT,
 * whose body is recorded.
 */

const realFetch = globalThis.fetch;
setupDom();

const WHO = 'long:cross';
const PLAN_ORDER = {
  planOrderId: 'plan-1',
  exchange: 'bitget',
  symbol: 'ETH-USDT-PERP',
  triggerPrice: '2080',
  triggerSource: 'mark',
  quantity: '0.02',
  execution: 'market',
};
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
      // The account list (useExchangeSimulated) reads an array
      if (url.includes('accounts')) return json([]);
      if (url.includes('trigger-orders'))
        return json({ exchangeSide: [PLAN_ORDER], platformSide: [] });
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

const position = (tpsl: PositionTpslLeg[] = []) =>
  ({
    ref: { exchange: 'bitget', marketType: 'perp', symbol: 'ETH-USDT-PERP' },
    side: 'long',
    quantity: '0.04',
    entryPrice: '2000',
    markPrice: '2010',
    unrealizedPnl: '0',
    marginMode: 'cross',
    leverage: 10,
    simulated: true,
    accountId: '11111111-1111-4111-8111-111111111111',
    tpsl,
    planTpsl:
      tpsl.length > 0
        ? []
        : [{ leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '2080' }],
    platformTpsl: [],
  }) as unknown as PerpPanelPosition;

const level = (carrier: 'plan' | 'exchange', id: string): PriceLevel => ({
  key: `tp:${carrier}:${id}:2080:${WHO}`,
  kind: 'tp',
  price: 2080,
  tone: 'up',
  label: 'TP',
  who: WHO,
  leg: { carrier, id, side: 'tp' },
  estBasis: {
    side: 'long',
    entryPrice: 2000,
    quantity: carrier === 'plan' ? 0.02 : 0.04,
    positionQuantity: 0.04,
    marginUsed: 8,
    exchange: 'bitget',
  },
});

async function mount(
  p: PerpPanelPosition,
  lv: PriceLevel,
  {
    readOnly = false,
    extra = [],
  }: { readOnly?: boolean; extra?: PriceLevel[] } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const ref: {
    host?: ReturnType<typeof useChartTpslSplit>;
    /** Re-renders with these props changed (after the wait below) */
    update?: (o: {
      stale?: boolean;
      positions?: PerpPanelPosition[];
      othersBusy?: ReadonlySet<string>;
    }) => void;
  } = {};
  function Harness({
    stale = false,
    positions = [p],
    othersBusy,
  }: {
    stale?: boolean;
    positions?: PerpPanelPosition[];
    othersBusy?: ReadonlySet<string>;
  }) {
    ref.host = useChartTpslSplit({
      exchange: 'bitget',
      symbol: 'ETH-USDT-PERP',
      tick: '0.01',
      positions,
      protection: [lv, ...extra],
      stale,
      readOnly,
      always: true,
      ...(othersBusy ? { othersBusy } : {}),
    });
    return null;
  }
  const r = render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  ref.update = (o) =>
    act(() => {
      r.rerender(
        <QueryClientProvider client={client}>
          <Harness {...o} />
        </QueryClientProvider>,
      );
    });
  // `+TP` only once the current set is seeded and the grid known
  await waitFor(() =>
    expect(
      readOnly
        ? ref.host?.tapSplit.can(lv.key)
        : ref.host?.lineActions.buttonDrag?.can(lv.key, DRAG_SPLIT_BUTTON),
    ).toBe(true),
  );
  return ref;
}

const legsOf = (req: unknown) =>
  (
    req as {
      legs: {
        origin: { type: string; planOrderId?: string };
        trigger: string;
        qty: string;
      }[];
    }
  ).legs.map(
    (l) =>
      `${l.origin.type === 'new' ? 'new' : `plan:${l.origin.planOrderId}`} ${l.trigger} ${l.qty}`,
  );

describe('+TP release', () => {
  test('plan tier, drag-tpsl off: submitted directly — tier amended to Q − x, one new tier; in flight shown', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', false));
    sent = [];
    const lv = level('plan', 'plan-1');
    const ref = await mount(position(), lv);
    act(() => {
      ref.host?.lineActions.buttonDrag?.end(lv.key, DRAG_SPLIT_BUTTON, 2110);
    });
    expect(ref.host?.dialogs).toBeNull();
    await waitFor(() => expect(sent.length).toBe(1));
    expect(legsOf(sent[0])).toEqual([
      'plan:plan-1 2080 0.01',
      'new 2110.00 0.01',
    ]);
    const lines = ref.host?.decorate([]) ?? [];
    expect(lines.map((l) => [l.phase, l.price])).toEqual([['placing', 2110]]);
    // Published for the re-price / merge host (PR #1444 review)
    expect(ref.host?.busyWhos.has(lv.who as string)).toBe(true);
  });

  test('split in flight: the same position’s other lines lose `draggable` in this render; another position’s keep it (PR #1444 review)', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', false));
    sent = [];
    const lv = level('plan', 'plan-1');
    const sl: PriceLevel = {
      ...lv,
      key: `sl:plan:plan-9:1900:${WHO}`,
      kind: 'sl',
      price: 1900,
      tone: 'down',
      label: 'SL',
      leg: { carrier: 'plan', id: 'plan-9', side: 'sl' },
    };
    const other: PriceLevel = {
      ...sl,
      key: 'sl:plan:plan-8:1900:short:cross',
      who: 'short:cross',
      leg: { carrier: 'plan', id: 'plan-8', side: 'sl' },
    };
    const ref = await mount(position(), lv, { extra: [sl, other] });
    const draw = (l: PriceLevel) => ({
      key: l.key,
      kind: l.kind as 'tp' | 'sl',
      price: l.price,
      tone: l.tone,
      phase: 'idle' as const,
      label: l.label,
      interactive: true,
      highlighted: false,
      draggable: true,
    });
    const before = ref.host?.decorate([draw(sl), draw(other)]) ?? [];
    expect(before.map((l) => l.draggable)).toEqual([true, true]);
    act(() => {
      ref.host?.lineActions.buttonDrag?.end(lv.key, DRAG_SPLIT_BUTTON, 2110);
    });
    const after = ref.host?.decorate([draw(sl), draw(other)]) ?? [];
    expect(
      after.filter((l) => l.kind === 'sl').map((l) => [l.key, l.draggable]),
    ).toEqual([
      [sl.key, false],
      [other.key, true],
    ]);
  });

  test('plan tier, drag-tpsl on: the editor opens with the plan', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', true));
    sent = [];
    const lv = level('plan', 'plan-1');
    const ref = await mount(position(), lv);
    act(() => {
      ref.host?.lineActions.buttonDrag?.end(lv.key, DRAG_SPLIT_BUTTON, 2110);
    });
    const el = ref.host?.dialogs as ReactElement<{ plan?: unknown }>;
    expect(el.type).toBe(PerpPositionTpslDialog);
    expect(typeof el.props.plan).toBe('function');
    expect(sent).toEqual([]);
    // Awaiting the editor counts as busy too
    expect(ref.host?.busyWhos.has(lv.who as string)).toBe(true);
  });

  test('Bitget attached pair: always the editor, even with drag-tpsl off', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', false));
    sent = [];
    const lv = level('exchange', 'att-1');
    const p = position([
      {
        leg: 'takeProfit',
        orderId: 'att-1',
        triggerPrice: '2080',
        source: 'mark',
        execution: 'market',
      },
      {
        leg: 'stopLoss',
        orderId: 'att-1',
        triggerPrice: '1920',
        source: 'mark',
        execution: 'market',
      },
    ] as PositionTpslLeg[]);
    const ref = await mount(p, lv);
    act(() => {
      ref.host?.lineActions.buttonDrag?.end(lv.key, DRAG_SPLIT_BUTTON, 2110);
    });
    const el = ref.host?.dialogs as ReactElement | undefined;
    expect(el?.type).toBe(PerpPositionTpslDialog);
    expect(sent).toEqual([]);
  });

  test('past the mark price: refused, nothing sent, no editor', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', false));
    sent = [];
    const lv = level('plan', 'plan-1');
    const ref = await mount(position(), lv);
    act(() => {
      ref.host?.lineActions.buttonDrag?.end(lv.key, DRAG_SPLIT_BUTTON, 2000);
    });
    expect(ref.host?.dialogs).toBeNull();
    expect(sent).toEqual([]);
    expect(ref.host?.decorate([])).toEqual([]);
  });
});

/**
 * The touch tap-label menu's 「拆分止盈」 (#1434): small screens (readOnly)
 * don't drag, so the split always goes through the editor, planned at the
 * account's ratio with the new tier's trigger left empty
 */
describe('tap-label menu split', () => {
  test('small screen: offered though the drag is not; opens the editor (never submits), the plan forks the ratio with an empty trigger', async () => {
    // Even with the drag confirmation off: there's no price to submit
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', false));
    sent = [];
    const lv = level('plan', 'plan-1');
    const ref = await mount(position(), lv, { readOnly: true });
    expect(
      ref.host?.lineActions.buttonDrag?.can(lv.key, DRAG_SPLIT_BUTTON),
    ).toBe(false);
    act(() => {
      ref.host?.tapSplit.open(lv.key);
    });
    const el = ref.host?.dialogs as ReactElement<{ plan?: unknown }>;
    expect(typeof el.props.plan).toBe('function');
    expect(el.type).toBe(PerpPositionTpslDialog);
    expect(sent).toEqual([]);
    // Nothing drawn at a price: there is none yet
    expect(ref.host?.decorate([])).toEqual([]);
  });

  test('position data stale: not offered', async () => {
    const lv = level('plan', 'plan-1');
    const ref = await mount(position(), lv, { readOnly: true });
    ref.update?.({ stale: true });
    expect(ref.host?.tapSplit.can(lv.key)).toBe(false);
  });

  test('a re-price / merge of the same position in flight in the amend host: neither `+TP` nor the menu split is offered (PR #1444 review)', async () => {
    const lv = level('plan', 'plan-1');
    const ref = await mount(position(), lv);
    ref.update?.({ othersBusy: new Set([lv.who as string]) });
    expect(
      ref.host?.lineActions.buttonDrag?.can(lv.key, DRAG_SPLIT_BUTTON),
    ).toBe(false);
    expect(ref.host?.tapSplit.can(lv.key)).toBe(false);
    // Another position's change doesn't hide it
    ref.update?.({ othersBusy: new Set(['other:who']) });
    expect(
      ref.host?.lineActions.buttonDrag?.can(lv.key, DRAG_SPLIT_BUTTON),
    ).toBe(true);
  });

  test('while a split is already open in the editor: not offered again', async () => {
    const lv = level('plan', 'plan-1');
    const ref = await mount(position(), lv, { readOnly: true });
    act(() => {
      ref.host?.tapSplit.open(lv.key);
    });
    expect(ref.host?.tapSplit.can(lv.key)).toBe(false);
  });
});
