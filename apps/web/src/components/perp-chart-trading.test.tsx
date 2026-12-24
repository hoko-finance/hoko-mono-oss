import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import type { ActivityOrder } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { setupDom } from '../test/dom';

// Same as perp-chart-position-actions.test.tsx: under AUTH_ENABLED,
// apiFetch fetches a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

// The modules under test pull in lib/telemetry, which reads constants
// injected by Vite define at module evaluation; under bun we provide them.
// Run alone this file threw `__POSTHOG_TOKEN__ is not defined` and only
// passed in the full run, where another file had set them first. Same values
// as perp-account-mode-gate.test.tsx / tests/web-exception-scrub.test.ts (one
// shared module registry: whoever evaluates first pins them), reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { useChartTrading } = await import('./perp-chart-trading');
const { t } = await import('@/i18n');
const { AmendOrderDialog } = await import('./perp-positions-panel');
const { ORDER_SL_BUTTON, ORDER_TP_BUTTON } = await import(
  '@/lib/vela/order-tpsl'
);

/**
 * Dragging an order line to amend (#942) is governed by trade settings ›
 * confirmations "拖线改单（委托 / 止盈止损）" (Drag to amend (orders /
 * TP/SL)) (`drag-amend`): on = releasing opens the amend dialog
 * (AmendOrderDialog, new price prefilled); off = an amend is sent directly
 * at the release price (the same mutation as the dialog). fetch is a stub
 * that only records what was sent; no network.
 */

/**
 * Real fetch saved before setupDom (see perp-chart-position-actions.test.tsx
 * for why)
 */
const realFetch = globalThis.fetch;

setupDom();

/**
 * Non-GET requests sent (URL and body); toggling saves prefs, which also
 * land here
 */
let writes: { url: string; body: Record<string, unknown> }[] = [];
/**
 * Amend answers held until released, then rejected (422): the order of "sent"
 * and "answered" is what drops mutate-level callbacks
 */
let holdAmends: Promise<void> | undefined;
/** Attached TP/SL amends answered 409 amend_in_progress */
let rejectTpsl = false;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : undefined;
      const method = (req?.method ?? init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') {
        const raw = req ? await req.text() : String(init?.body ?? '{}');
        writes.push({
          url: String(req ? req.url : input),
          body: JSON.parse(raw),
        });
      }
      const url = String(req ? req.url : input);
      if (rejectTpsl && url.includes('/orders/tpsl')) {
        return new Response('{"error":"amend_in_progress","message":"busy"}', {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      // An accepted attached TP/SL amend answers with the legs it now has
      // (the mutation's onSuccess reads them)
      if (url.includes('/orders/tpsl')) {
        return new Response('{"amended":true,"legs":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (holdAmends && url.includes('/orders/amend')) {
        await holdAmends;
        return new Response('{"error":"rejected"}', {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
});
beforeEach(() => {
  writes = [];
});

const ORDER = {
  orderId: 'o-1',
  accountId: '11111111-1111-4111-8111-111111111111',
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'buy',
  type: 'limit',
  price: '65000',
  quantity: '0.01',
  filledQuantity: '0',
  status: 'live',
  hasExchangeId: true,
  chasing: false,
  reduceOnly: false,
  createdAt: '2026-10-17T00:00:00.000Z',
} as unknown as ActivityOrder;

/** Whether the element tree contains a component (without rendering it) */
function hasType(node: ReactNode, type: unknown): boolean {
  if (Array.isArray(node)) return node.some((n) => hasType(n, type));
  if (!isValidElement(node)) return false;
  if (node.type === type) return true;
  return hasType((node.props as { children?: ReactNode }).children, type);
}

/** The first element in the tree matching `pred` (without rendering it) */
function findEl(
  node: ReactNode,
  pred: (props: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findEl(n, pred);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as Record<string, unknown>;
  if (pred(props)) return props;
  return findEl(props.children as ReactNode, pred);
}

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

/**
 * Drag this order's line from 65000 to 64000 and release; returns the
 * dialog the host gives at that moment
 */
async function dropAt64000(): Promise<ReactNode> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let host: ReturnType<typeof useChartTrading> | undefined;
  function Harness() {
    host = useChartTrading({
      exchange: 'okx',
      simulated: true,
      base: 'BTC',
      tick: '0.1',
      openOrders: [ORDER],
    });
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  const key = host?.orderLines.find((l) => l.kind === 'order')?.key;
  expect(key).toBeDefined();
  act(() => {
    host?.orderDrag.start?.(key as string);
  });
  act(() => {
    host?.orderDrag.end?.(key as string, 64000);
  });
  await flush();
  await flush();
  return host?.dialogs;
}

describe('dragging an order line to amend is governed by the drag-amend switch', () => {
  test('on: releasing opens the amend dialog, sends no request', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', true));
    const dialogs = await dropAt64000();
    expect(hasType(dialogs, AmendOrderDialog)).toBe(true);
    // Saving the toggle itself (prefs follow the account) is also a write;
    // only look at amends
    expect(writes.filter((w) => w.url.includes('/orders/')).length).toBe(0);
  });

  test('off: no dialog, sends the amend directly at the release price', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    const dialogs = await dropAt64000();
    expect(hasType(dialogs, AmendOrderDialog)).toBe(false);
    const amends = writes.filter((w) => w.url.includes('/orders/amend'));
    expect(amends.length).toBe(1);
    expect(amends[0]?.body.orderId).toBe('o-1');
    expect(Number(amends[0]?.body.newPrice)).toBe(64000);
  });
});

describe('two direct drag-amends in a row, both rejected', () => {
  test("each line snaps back: the second amend no longer drops the first one's revert", async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    let release: () => void = () => {};
    holdAmends = new Promise((r) => {
      release = r;
    });
    const other = { ...ORDER, orderId: 'o-2', price: '66000' } as ActivityOrder;
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    let host: ReturnType<typeof useChartTrading> | undefined;
    function Harness() {
      host = useChartTrading({
        exchange: 'okx',
        simulated: true,
        base: 'BTC',
        tick: '0.1',
        openOrders: [ORDER, other],
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    const drop = (price: string, to: number) => {
      const key = host?.orderLines.find(
        (l) => l.kind === 'order' && l.price === Number(price),
      )?.key as string;
      act(() => host?.orderDrag.start?.(key));
      act(() => host?.orderDrag.end?.(key, to));
    };
    drop('65000', 64000);
    drop('66000', 67000);
    await flush();
    expect(host?.orderLines.filter((l) => l.phase === 'amending').length).toBe(
      2,
    );
    release();
    for (let i = 0; i < 5; i++) await flush();
    holdAmends = undefined;
    const lines = host?.orderLines ?? [];
    expect(lines.map((l) => [l.price, l.phase]).sort()).toEqual([
      [65000, 'idle'],
      [66000, 'idle'],
    ]);
  });
});

/**
 * Double-clicking an order's price tag (2026-10-30, desktop): the amend
 * dialog with the order as it is — the mouse route to its quantity, which a
 * drag can't reach with the "drag-amend" confirm off
 */
describe('double-click amend on an order line', () => {
  test('opens the amend dialog at the original price, sends nothing; read-only lines cannot', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const hosts: Record<string, ReturnType<typeof useChartTrading>> = {};
    function Harness({ name, readOnly }: { name: string; readOnly: boolean }) {
      hosts[name] = useChartTrading({
        exchange: 'okx',
        simulated: true,
        base: 'BTC',
        tick: '0.1',
        openOrders: [ORDER],
        readOnly,
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness name='rw' readOnly={false} />
        <Harness name='ro' readOnly />
      </QueryClientProvider>,
    );
    const keyOf = (h: ReturnType<typeof useChartTrading> | undefined) =>
      h?.orderLines.find((l) => l.kind === 'order')?.key as string;
    expect(hosts.ro?.orderDrag.amend?.can(keyOf(hosts.ro))).toBe(false);
    const key = keyOf(hosts.rw);
    expect(hosts.rw?.orderDrag.amend?.can(key)).toBe(true);
    act(() => hosts.rw?.orderDrag.amend?.open(key));
    await flush();
    const dialog = find(hosts.rw?.dialogs, AmendOrderDialog) as
      | ReactElement<{ initialPrice?: string }>
      | undefined;
    expect(dialog).toBeDefined();
    expect(Number(dialog?.props.initialPrice)).toBe(65000);
    expect(writes.filter((w) => w.url.includes('/orders/')).length).toBe(0);
  });
});

function find(node: ReactNode, type: unknown): ReactElement | undefined {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = find(n, type);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (node.type === type) return node;
  return find((node.props as { children?: ReactNode }).children, type);
}

/**
 * `TP` / `SL` on an order line drag out (2026-10-30): the preview judged
 * against the limit price, a valid release opens PerpOrderTpslDialog with
 * the trigger prefilled, a wrong side toasts and opens nothing, a click
 * opens it empty as before. No request either way — the dialog submits
 */
describe('dragging TP / SL out of an order line', () => {
  // The dialog path: #1039's drag-tpsl on (the default; pinned since other
  // suites here turn switches off)
  beforeEach(() => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', true));
  });
  function mount(orders: ActivityOrder[] = [ORDER]) {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const ref: { host?: ReturnType<typeof useChartTrading> } = {};
    function Harness() {
      ref.host = useChartTrading({
        exchange: 'okx',
        simulated: true,
        base: 'BTC',
        tick: '0.1',
        openOrders: orders,
        alwaysButtons: true,
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    const host = () => ref.host as ReturnType<typeof useChartTrading>;
    const key = host().orderLines.find((l) => l.kind === 'order')
      ?.key as string;
    return { host, key };
  }
  const tpslDialog = (h: ReturnType<typeof useChartTrading>) =>
    findEl(h.dialogs, (p) => p.focusSide !== undefined && 'order' in p);

  test('the buttons can drag (desktop) and a finger still taps them', () => {
    const { host, key } = mount();
    expect(host().orderDrag.buttonDrag?.can(key, ORDER_TP_BUTTON)).toBe(true);
    expect(host().orderDrag.buttonDrag?.can(key, 'nope')).toBe(false);
  });

  test('while held: a preview line with the zone from the limit price, buttons hidden', async () => {
    const { host, key } = mount();
    act(() => host().orderDrag.buttonDrag?.move(key, ORDER_TP_BUTTON, 66000));
    await flush();
    const preview = host().orderLines.find((l) => l.kind === 'tp');
    expect(preview?.phase).toBe('dragging');
    expect(preview?.price).toBe(66000);
    expect(preview?.zone).toEqual({
      from: 65000,
      to: Number.POSITIVE_INFINITY,
      tone: 'up',
    });
    const line = host().orderLines.find((l) => l.kind === 'order');
    expect(line?.buttons).toBeUndefined();
  });

  test('released on the right side: the dialog, focused, trigger prefilled, nothing sent', async () => {
    const { host, key } = mount();
    act(() => host().orderDrag.buttonDrag?.move(key, ORDER_TP_BUTTON, 66000));
    await flush();
    act(() => host().orderDrag.buttonDrag?.end(key, ORDER_TP_BUTTON, 66000));
    await flush();
    const dialog = tpslDialog(host());
    expect(dialog?.focusSide).toBe('tp');
    expect(dialog?.initialTrigger).toBe('66000');
    expect(host().orderLines.some((l) => l.kind === 'tp')).toBe(false);
    expect(writes.filter((w) => w.url.includes('/orders/')).length).toBe(0);
  });

  test('released on the wrong side (a buy SL above its limit price): no dialog, preview gone', async () => {
    const { host, key } = mount();
    act(() => host().orderDrag.buttonDrag?.move(key, ORDER_SL_BUTTON, 66000));
    await flush();
    act(() => host().orderDrag.buttonDrag?.end(key, ORDER_SL_BUTTON, 66000));
    await flush();
    expect(tpslDialog(host())).toBeUndefined();
    expect(host().orderLines.some((l) => l.kind === 'sl')).toBe(false);
  });

  test('not dragged (a click): the dialog, empty, as before', async () => {
    const { host, key } = mount();
    act(() =>
      host().orderDrag.buttonDrag?.end(key, ORDER_SL_BUTTON, Number.NaN),
    );
    await flush();
    const dialog = tpslDialog(host());
    expect(dialog?.focusSide).toBe('sl');
    expect(dialog?.initialTrigger).toBeUndefined();
  });

  test('hovering a button shades its zone on the order line', async () => {
    const { host, key } = mount();
    act(() => host().orderDrag.buttonHover?.(key, ORDER_SL_BUTTON));
    await flush();
    expect(host().orderLines.find((l) => l.kind === 'order')?.zone).toEqual({
      from: 0,
      to: 65000,
      tone: 'down',
    });
    act(() => host().orderDrag.buttonHover?.(undefined, undefined));
    await flush();
    expect(
      host().orderLines.find((l) => l.kind === 'order')?.zone,
    ).toBeUndefined();
  });

  test('a same-price group picks the order first, carrying the dragged trigger', async () => {
    const twin = { ...ORDER, orderId: 'o-2' } as ActivityOrder;
    const { host, key } = mount([ORDER, twin]);
    act(() => host().orderDrag.buttonDrag?.move(key, ORDER_TP_BUTTON, 66000));
    await flush();
    act(() => host().orderDrag.buttonDrag?.end(key, ORDER_TP_BUTTON, 66000));
    await flush();
    expect(tpslDialog(host())).toBeUndefined();
    const picker = findEl(host().dialogs, (p) => p.mode === 'tpsl');
    expect(picker?.side).toBe('tp');
    const onPick = picker?.onPick as ((id: string) => void) | undefined;
    expect(onPick).toBeDefined();
    act(() => onPick?.('o-2'));
    await flush();
    const dialog = tpslDialog(host());
    expect((dialog?.order as ActivityOrder | undefined)?.orderId).toBe('o-2');
    expect(dialog?.initialTrigger).toBe('66000');
  });
});

/**
 * Lines of the TP/SL attached to a resting order (2026-11-13): drawn before
 * it fills; dragging one, its × and tapping its label only ever open the
 * order TP/SL dialog — nothing is sent from the chart.
 */
describe('TP/SL lines attached to a resting order', () => {
  // The dialog path: the switches for these on (see the direct-submit suite)
  beforeEach(() => {
    updateConfirmPrefs((d) =>
      withConfirm(
        withConfirm(d, 'drag-amend', true),
        'cancel-take-profit',
        true,
      ),
    );
  });
  const WITH_LEGS = {
    ...ORDER,
    perpTpsl: [
      { leg: 'takeProfit', triggerPrice: '67000', source: 'mark' },
      { leg: 'stopLoss', triggerPrice: '63000', source: 'mark' },
    ],
  } as unknown as ActivityOrder;
  function mount(
    over: Partial<Parameters<typeof useChartTrading>[0]> = {},
  ): () => ReturnType<typeof useChartTrading> {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const ref: { host?: ReturnType<typeof useChartTrading> } = {};
    function Harness() {
      ref.host = useChartTrading({
        exchange: 'okx',
        simulated: true,
        base: 'BTC',
        tick: '0.1',
        openOrders: [WITH_LEGS],
        ...over,
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    return () => ref.host as ReturnType<typeof useChartTrading>;
  }
  const legLine = (h: ReturnType<typeof useChartTrading>, kind: 'tp' | 'sl') =>
    h.orderLines.find((l) => l.kind === kind);
  const dialogOf = (h: ReturnType<typeof useChartTrading>) =>
    findEl(h.dialogs, (p) => 'removeSide' in p && 'order' in p);

  test('drawn at the trigger prices; the TP/SL toggle hides them', () => {
    const host = mount();
    expect(legLine(host(), 'tp')?.price).toBe(67000);
    expect(legLine(host(), 'sl')?.price).toBe(63000);
    const hidden = mount({ showTpsl: false });
    expect(legLine(hidden(), 'tp')).toBeUndefined();
  });

  test('dragged and released: waits at the new price in the dialog (trigger prefilled), nothing sent; closing puts it back', async () => {
    const host = mount();
    const key = legLine(host(), 'tp')?.key as string;
    expect(host().orderDrag.canGrab(key)).toBe(true);
    act(() => host().orderDrag.start(key));
    act(() => host().orderDrag.move(key, 68000.04));
    await flush();
    expect(legLine(host(), 'tp')).toMatchObject({
      phase: 'dragging',
      price: 68000,
    });
    act(() => host().orderDrag.end(key, 68000.04));
    await flush();
    const dialog = dialogOf(host());
    expect(dialog?.focusSide).toBe('tp');
    expect(dialog?.initialTrigger).toBe('68000');
    expect(dialog?.removeSide).toBeUndefined();
    expect(legLine(host(), 'tp')).toMatchObject({
      phase: 'confirming',
      price: 68000,
    });
    expect(writes.filter((w) => w.url.includes('/orders/')).length).toBe(0);
    act(() => (dialog?.onClose as (() => void) | undefined)?.());
    await flush();
    expect(dialogOf(host())).toBeUndefined();
    expect(legLine(host(), 'tp')).toMatchObject({
      phase: 'idle',
      price: 67000,
    });
  });

  test('accepted in the dialog: 改单中 at the new price until the order reads back', async () => {
    const host = mount();
    const key = legLine(host(), 'tp')?.key as string;
    act(() => host().orderDrag.start(key));
    act(() => host().orderDrag.end(key, 68000));
    await flush();
    const dialog = dialogOf(host());
    act(() => {
      (dialog?.onApplied as (() => void) | undefined)?.();
      (dialog?.onClose as (() => void) | undefined)?.();
    });
    await flush();
    expect(legLine(host(), 'tp')).toMatchObject({
      phase: 'amending',
      price: 68000,
    });
  });

  test('released on the wrong side (a buy TP below its limit price): no dialog, back in place', async () => {
    const host = mount();
    const key = legLine(host(), 'tp')?.key as string;
    act(() => host().orderDrag.start(key));
    act(() => host().orderDrag.end(key, 64000));
    await flush();
    expect(dialogOf(host())).toBeUndefined();
    expect(legLine(host(), 'tp')).toMatchObject({
      phase: 'idle',
      price: 67000,
    });
  });

  test('×: the dialog with that leg removed (not focused), nothing sent', async () => {
    const host = mount();
    act(() => host().orderDrag.close(legLine(host(), 'sl')?.key as string));
    await flush();
    const dialog = dialogOf(host());
    expect(dialog?.removeSide).toBe('sl');
    expect(dialog?.focusSide).toBeUndefined();
    expect(writes.filter((w) => w.url.includes('/orders/')).length).toBe(0);
  });

  test('small screen: read-only, a label tap still opens the dialog on that side', async () => {
    const host = mount({ readOnly: true });
    const key = legLine(host(), 'sl')?.key as string;
    expect(host().orderDrag.canGrab(key)).toBe(false);
    act(() => host().orderDrag.tap?.(key));
    await flush();
    expect(dialogOf(host())?.focusSide).toBe('sl');
  });
});

/**
 * #1664: with #1039's switches off, attached TP/SL changes on the chart
 * submit the dialog's own request (useAmendPerpOrderTpsl) without opening
 * it: dragging out a new leg = `drag-tpsl`, dragging a leg = `drag-amend`,
 * the TP's × = `cancel-take-profit`; the SL's × always asks.
 */
describe('attached TP/SL with the confirm switches off: submitted directly', () => {
  const WITH_LEGS = {
    ...ORDER,
    perpTpsl: [
      { leg: 'takeProfit', triggerPrice: '67000', source: 'last' },
      { leg: 'stopLoss', triggerPrice: '63000', source: 'mark' },
    ],
  } as unknown as ActivityOrder;
  beforeEach(() => {
    updateConfirmPrefs((d) =>
      withConfirm(
        withConfirm(withConfirm(d, 'drag-tpsl', false), 'drag-amend', false),
        'cancel-take-profit',
        false,
      ),
    );
  });
  function mount(
    orders: ActivityOrder[],
    over: Partial<Parameters<typeof useChartTrading>[0]> = {},
  ) {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const ref: { host?: ReturnType<typeof useChartTrading> } = {};
    function Harness() {
      ref.host = useChartTrading({
        exchange: 'okx',
        simulated: true,
        base: 'BTC',
        tick: '0.1',
        openOrders: orders,
        alwaysButtons: true,
        ...over,
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    return () => ref.host as ReturnType<typeof useChartTrading>;
  }
  const sent = () => writes.filter((w) => w.url.includes('/orders/tpsl'));
  const dialogOf = (h: ReturnType<typeof useChartTrading>) =>
    findEl(h.dialogs, (p) => 'removeSide' in p && 'order' in p);
  const orderKey = (h: ReturnType<typeof useChartTrading>) =>
    h.orderLines.find((l) => l.kind === 'order')?.key as string;
  const legLine = (h: ReturnType<typeof useChartTrading>, kind: 'tp' | 'sl') =>
    h.orderLines.find((l) => l.kind === kind);
  const dragOut = async (
    host: () => ReturnType<typeof useChartTrading>,
    button: string,
    to: number,
  ) => {
    const key = orderKey(host());
    act(() => host().orderDrag.buttonDrag?.move(key, button, to));
    await flush();
    act(() => host().orderDrag.buttonDrag?.end(key, button, to));
    await flush();
  };

  test('drag-tpsl off: a TP dragged out is sent with the new-rule defaults, 挂单中 until it reads back', async () => {
    const host = mount([ORDER]);
    await dragOut(host, ORDER_TP_BUTTON, 66000);
    expect(dialogOf(host())).toBeUndefined();
    expect(sent().map((w) => w.body)).toEqual([
      {
        exchange: 'okx',
        accountId: ORDER.accountId,
        symbol: 'BTC-USDT-PERP',
        orderId: 'o-1',
        takeProfit: {
          triggerPrice: '66000',
          source: 'last',
          execution: 'limit',
          price: '66000',
        },
      },
    ]);
    expect(legLine(host(), 'tp')).toMatchObject({
      phase: 'placing',
      price: 66000,
    });
  });

  test('drag-tpsl on: the dialog as before, nothing sent', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', true));
    const host = mount([ORDER]);
    await dragOut(host, ORDER_TP_BUTTON, 66000);
    expect(dialogOf(host())?.initialTrigger).toBe('66000');
    expect(sent().length).toBe(0);
  });

  test('a stale order list: the dialog, nothing sent', async () => {
    const host = mount([ORDER], { ordersStale: true });
    await dragOut(host, ORDER_TP_BUTTON, 66000);
    expect(dialogOf(host())?.initialTrigger).toBe('66000');
    expect(sent().length).toBe(0);
  });

  test('a same-price group picks first, then sends for the picked order', async () => {
    const twin = { ...ORDER, orderId: 'o-2' } as ActivityOrder;
    const host = mount([ORDER, twin]);
    await dragOut(host, ORDER_SL_BUTTON, 64000);
    expect(sent().length).toBe(0);
    const picker = findEl(host().dialogs, (p) => p.mode === 'tpsl');
    const onPick = picker?.onPick as ((id: string) => void) | undefined;
    act(() => onPick?.('o-2'));
    await flush();
    expect(dialogOf(host())).toBeUndefined();
    expect(sent().map((w) => [w.body.orderId, w.body.stopLoss])).toEqual([
      ['o-2', { triggerPrice: '64000', source: 'mark', execution: 'market' }],
    ]);
  });

  test('drag-amend off: dragging a leg sends its new trigger alone, 改单中 at the new price', async () => {
    const host = mount([WITH_LEGS]);
    const key = legLine(host(), 'tp')?.key as string;
    act(() => host().orderDrag.start(key));
    act(() => host().orderDrag.end(key, 68000));
    await flush();
    expect(dialogOf(host())).toBeUndefined();
    expect(sent().map((w) => w.body.takeProfit)).toEqual([
      { triggerPrice: '68000', source: 'last', execution: 'market' },
    ]);
    expect(sent()[0]?.body.stopLoss).toBeUndefined();
    expect(legLine(host(), 'tp')).toMatchObject({
      phase: 'amending',
      price: 68000,
    });
  });

  test('cancel-take-profit off: the TP × sends the removal, 撤单中', async () => {
    const host = mount([WITH_LEGS]);
    act(() => host().orderDrag.close(legLine(host(), 'tp')?.key as string));
    await flush();
    expect(dialogOf(host())).toBeUndefined();
    expect(sent().map((w) => w.body.takeProfit)).toEqual([{ remove: true }]);
    expect(legLine(host(), 'tp')?.phase).toBe('canceling');
  });

  test('the SL × always asks (cancel-stop-loss is locked on)', async () => {
    const host = mount([WITH_LEGS]);
    act(() => host().orderDrag.close(legLine(host(), 'sl')?.key as string));
    await flush();
    expect(dialogOf(host())?.removeSide).toBe('sl');
    expect(sent().length).toBe(0);
  });

  test('rejected (409 amend_in_progress): the line goes back to the order', async () => {
    rejectTpsl = true;
    try {
      const host = mount([WITH_LEGS]);
      const key = legLine(host(), 'tp')?.key as string;
      act(() => host().orderDrag.start(key));
      act(() => host().orderDrag.end(key, 68000));
      for (let i = 0; i < 5; i++) await flush();
      expect(sent().length).toBe(1);
      expect(legLine(host(), 'tp')).toMatchObject({
        phase: 'idle',
        price: 67000,
      });
    } finally {
      rejectTpsl = false;
    }
  });

  test('a platform-carrier order: still the dialog (it says why)', async () => {
    const platform = {
      ...ORDER,
      perpTpsl: [
        {
          leg: 'takeProfit',
          triggerPrice: '67000',
          source: 'last',
          carrier: 'platform',
        },
      ],
    } as unknown as ActivityOrder;
    const host = mount([platform]);
    await dragOut(host, ORDER_SL_BUTTON, 64000);
    expect(dialogOf(host())?.focusSide).toBe('sl');
    expect(sent().length).toBe(0);
  });
});

/**
 * A limit stop that triggered and rests unfilled at the exchange
 * (`PerpPanelPosition.triggeredTpsl`, 2026-12-19): not a listed order, so it
 * drew nothing — the chart showed a position with no stop. It's drawn with
 * the orders now, read-only and named by its leg.
 */
describe('an exchange-placed order of a triggered stop', () => {
  function mount() {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    let host: ReturnType<typeof useChartTrading> | undefined;
    function Harness() {
      host = useChartTrading({
        exchange: 'okx',
        simulated: true,
        base: 'SOXL',
        tick: '0.01',
        openOrders: [],
        positions: [
          {
            side: 'short',
            triggeredTpsl: [
              {
                leg: 'stopLoss',
                orderId: 'ex-9',
                price: '45.12',
                quantity: '22.49',
                filledQuantity: '0',
              },
            ],
          } as never,
        ],
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    return () => host;
  }

  test('drawn as a read-only line in the stop’s colour, labelled as the triggered stop', () => {
    const host = mount();
    const line = host()?.orderLines.find((l) => l.kind === 'order');
    expect(line?.label).toBe(
      `${t('tpsl-sl-triggered')} ${t('order-buy-short')} 22.49 SOXL  45.12`,
    );
    expect(line?.labelTone).toBe('down');
    expect(line?.interactive).toBe(false);
    expect(line?.buttons).toBeUndefined();
  });

  test('tapping its tag opens nothing to act on (Hoko can’t amend or cancel it)', async () => {
    const host = mount();
    const key = host()?.orderLines.find((l) => l.kind === 'order')?.key;
    act(() => {
      host()?.orderDrag.tap?.(key as string, undefined);
    });
    await flush();
    expect(
      findEl(host()?.dialogs, (p) => typeof p.onAmend === 'function'),
    ).toBeUndefined();
    expect(host()?.orderDrag.amend?.can(key as string)).toBe(false);
  });
});
