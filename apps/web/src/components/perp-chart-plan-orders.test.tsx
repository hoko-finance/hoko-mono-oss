import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import type { PerpPlanOrder } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { setupDom } from '../test/dom';

// Same as perp-chart-trading.test.tsx: under AUTH_ENABLED, apiFetch fetches
// a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { t } = await import('@/i18n');
const { useChartPlanOrders } = await import('./perp-chart-plan-orders');
const { AmendPlanOrderDialog } = await import('./tpsl/perp-plan-amend-dialog');
const { AmendPlanTpslDialog } = await import(
  './tpsl/perp-plan-tpsl-amend-dialog'
);

/**
 * Plan-line host (2026-10-21 review): after the amend dialog the line waits
 * at the trigger that was actually sent (or not at all), and a plan that goes
 * mid-drag leaves no drag state behind.
 */

const realFetch = globalThis.fetch;
setupDom();
/** Non-GET requests sent (URL and body); saving prefs lands here too */
let writes: { url: string; body: Record<string, unknown> }[] = [];
/** Attached TP/SL amends answered 422 */
let rejectTpsl = false;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : undefined;
      const method = (req?.method ?? init?.method ?? 'GET').toUpperCase();
      const url = String(req ? req.url : input);
      if (method !== 'GET') {
        const raw = req ? await req.text() : String(init?.body ?? '{}');
        writes.push({ url, body: JSON.parse(raw) });
      }
      if (rejectTpsl && url.includes('/plan-orders/tpsl/amend')) {
        return new Response(
          '{"error":"tpsl_carrier_conflict","message":"no"}',
          { status: 422, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
  updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', true));
});
afterAll(() => {
  globalThis.fetch = realFetch;
  updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
});

const PLAN = {
  planOrderId: 'p1',
  accountId: '11111111-1111-4111-8111-111111111111',
  exchange: 'okx',
  symbol: 'BTC-USDT-PERP',
  side: 'sell',
  quantity: '0.001',
  triggerPrice: '78000',
  triggerSource: 'mark',
  execution: 'limit',
  price: '77900',
  reduceOnly: false,
} as unknown as PerpPlanOrder & { accountId: string };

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

function mount(
  first: typeof PLAN = PLAN,
  showTpsl = true,
  opts: { exchange?: 'okx' | 'bitget'; alwaysButtons?: boolean } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const ref: { host?: ReturnType<typeof useChartPlanOrders> } = {};
  function Harness({ plans }: { plans: (typeof PLAN)[] }) {
    ref.host = useChartPlanOrders({
      exchange: opts.exchange ?? 'okx',
      base: 'BTC',
      tick: '0.1',
      plans,
      readOnly: false,
      showTpsl,
      ...(opts.alwaysButtons ? { alwaysButtons: true } : {}),
    });
    return null;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Harness plans={[first]} />
    </QueryClientProvider>,
  );
  const setPlans = (plans: (typeof PLAN)[]) =>
    view.rerender(
      <QueryClientProvider client={client}>
        <Harness plans={plans} />
      </QueryClientProvider>,
    );
  return { ref, setPlans };
}

describe('plan-line host', () => {
  test('dialog sent no trigger change (only the limit / size): the line does not sit on the dragged price', () => {
    const { ref } = mount();
    const key = ref.host?.lines[0]?.key as string;
    act(() => ref.host?.drag.start(key));
    act(() => ref.host?.drag.end(key, 77000, 80000));
    const dialog = find(ref.host?.dialogs, AmendPlanOrderDialog) as
      | ReactElement<{
          onAmended: (sent: { triggerPrice?: string }) => void;
        }>
      | undefined;
    expect(dialog).toBeDefined();
    act(() => dialog?.props.onAmended({}));
    expect(ref.host?.lines[0]?.phase).toBe('idle');
    expect(ref.host?.lines[0]?.price).toBe(78000);
  });

  test('dialog sent a trigger: "Amending" at that trigger, not at the dragged one', () => {
    const { ref } = mount();
    const key = ref.host?.lines[0]?.key as string;
    act(() => ref.host?.drag.start(key));
    act(() => ref.host?.drag.end(key, 77000, 80000));
    const dialog = find(ref.host?.dialogs, AmendPlanOrderDialog) as
      | ReactElement<{
          onAmended: (sent: { triggerPrice?: string }) => void;
        }>
      | undefined;
    act(() => dialog?.props.onAmended({ triggerPrice: '76500' }));
    expect(ref.host?.lines[0]?.phase).toBe('amending');
    expect(ref.host?.lines[0]?.price).toBe(76500);
  });

  test('amend from the tag menu / a double click: the dialog opens with the order as it is, the line stays put', () => {
    const { ref } = mount();
    const key = ref.host?.lines[0]?.key as string;
    expect(ref.host?.amend.can(key)).toBe(true);
    expect(ref.host?.amend.can('plan:nope')).toBe(false);
    act(() => ref.host?.amend.open(key));
    const dialog = find(ref.host?.dialogs, AmendPlanOrderDialog) as
      | ReactElement<{ initialTrigger?: string; initialPrice?: string }>
      | undefined;
    expect(dialog).toBeDefined();
    expect(dialog?.props.initialTrigger).toBeUndefined();
    expect(dialog?.props.initialPrice).toBeUndefined();
    expect(ref.host?.lines[0]?.phase).toBe('idle');
  });

  test('platform-carried TP/SL (#1678): the line is not draggable, hovering says why, amend opens nothing; a drag already held goes back', () => {
    const platform = {
      ...PLAN,
      exchange: 'bitget',
      tpsl: {
        templateId: '00000000-0000-4000-8000-000000000000',
        templateVersion: 1,
        carrier: 'platform',
        attached: [
          {
            leg: 'stopLoss',
            triggerPrice: '80000',
            source: 'mark',
            carrier: 'platform',
          },
        ],
      },
    } as typeof PLAN;
    writes = [];
    const { ref, setPlans } = mount(PLAN, true, { exchange: 'bitget' });
    const key = ref.host?.lines[0]?.key as string;
    // Grabbed while the list didn't show the legs yet, released after
    expect(ref.host?.lines[0]?.draggable).toBe(true);
    expect(ref.host?.lineTitle(key)).toBeUndefined();
    act(() => ref.host?.drag.start(key));
    act(() => setPlans([platform]));
    act(() => ref.host?.drag.end(key, 77000, 80000));
    expect(ref.host?.lines[0]?.phase).toBe('idle');
    expect(find(ref.host?.dialogs, AmendPlanOrderDialog)).toBeUndefined();
    expect(writes).toEqual([]);
    expect(ref.host?.lines[0]?.draggable).toBe(false);
    // × (cancel) stays
    expect(ref.host?.lines[0]?.interactive).toBe(true);
    expect(ref.host?.lineTitle(key)).toBe(
      t('perp-orders-hoko-side-tp-sl-cannot'),
    );
    act(() => ref.host?.amend.open(key));
    expect(find(ref.host?.dialogs, AmendPlanOrderDialog)).toBeUndefined();
  });

  test('a plan that goes mid-drag leaves no "dragging" behind', () => {
    const { ref, setPlans } = mount();
    const key = ref.host?.lines[0]?.key as string;
    act(() => ref.host?.drag.start(key));
    act(() => setPlans([]));
    act(() => ref.host?.drag.end(key, 77000, 80000));
    // The same order shows up again (a list read in between missed it)
    act(() => setPlans([PLAN]));
    expect(ref.host?.lines[0]?.phase).toBe('idle');
  });
});

describe('plan-line host: attached TP/SL (2026-11-13)', () => {
  const WITH_LEGS = {
    ...PLAN,
    tpTriggerPrice: '74000',
    slTriggerPrice: '80000',
  } as typeof PLAN;

  test('the legs get read-only lines after the plan line; the TP/SL toggle hides them', () => {
    const { ref } = mount(WITH_LEGS);
    expect(ref.host?.lines.map((l) => [l.kind, l.price])).toEqual([
      ['plan', 78000],
      ['tp', 74000],
      ['sl', 80000],
    ]);
    const hidden = mount(WITH_LEGS, false);
    expect(hidden.ref.host?.lines.map((l) => l.kind)).toEqual(['plan']);
  });

  test('double click / tap menu on a leg opens the plan TP/SL dialog (OKX native)', () => {
    const { ref } = mount(WITH_LEGS);
    const key = ref.host?.lines[2]?.key as string;
    expect(ref.host?.amendTpsl.can(key)).toBe(true);
    act(() => ref.host?.amendTpsl.open(key));
    expect(find(ref.host?.dialogs, AmendPlanTpslDialog)).toBeDefined();
  });

  test('platform-carried legs are drawn but not edited here', () => {
    const platform = {
      ...PLAN,
      tpsl: {
        templateId: '00000000-0000-4000-8000-000000000000',
        templateVersion: 1,
        carrier: 'platform',
        attached: [
          {
            leg: 'stopLoss',
            triggerPrice: '80000',
            source: 'mark',
            carrier: 'platform',
          },
        ],
      },
    } as typeof PLAN;
    const { ref } = mount(platform);
    const key = ref.host?.lines[1]?.key as string;
    expect(ref.host?.lines[1]?.kind).toBe('sl');
    expect(ref.host?.amendTpsl.can(key)).toBe(false);
    act(() => ref.host?.amendTpsl.open(key));
    expect(find(ref.host?.dialogs, AmendPlanTpslDialog)).toBeUndefined();
  });
});

describe('plan-line host: TP / SL on the chart (#1665)', () => {
  // A sell plan (short once filled): fill anchor = max(77,900, 78,000)
  const tpsl = () =>
    writes.filter((w) => w.url.includes('/plan-orders/tpsl/amend'));
  const toggle = (action: 'drag-tpsl' | 'drag-amend', on: boolean) =>
    updateConfirmPrefs((d) => withConfirm(d, action, on));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  beforeEach(() => {
    writes = [];
    rejectTpsl = false;
  });

  test('TP / SL show on hover (or always), only for a side with no leg; Bitget never', () => {
    const { ref } = mount();
    const key = ref.host?.lines[0]?.key as string;
    expect(ref.host?.lines[0]?.buttons).toBeUndefined();
    act(() => ref.host?.hover(key));
    expect(ref.host?.lines[0]?.buttons?.map((b) => b.text)).toEqual([
      'TP',
      'SL',
    ]);
    act(() => ref.host?.hover(undefined));
    expect(ref.host?.lines[0]?.buttons).toBeUndefined();

    const always = mount({ ...PLAN, slTriggerPrice: '80000' }, true, {
      alwaysButtons: true,
    });
    expect(always.ref.host?.lines[0]?.buttons?.map((b) => b.text)).toEqual([
      'TP',
    ]);

    const bitget = mount(
      { ...PLAN, exchange: 'bitget', slTriggerPrice: '80000' } as typeof PLAN,
      true,
      { exchange: 'bitget', alwaysButtons: true },
    );
    expect(bitget.ref.host?.lines[0]?.buttons).toBeUndefined();
    expect(bitget.ref.host?.lines[1]?.draggable).toBe(false);
  });

  test('drag-tpsl off: a TP dragged out goes straight to /plan-orders/tpsl/amend, drawn "placing" until it reads back', async () => {
    toggle('drag-tpsl', false);
    const { ref, setPlans } = mount();
    const key = ref.host?.lines[0]?.key as string;
    act(() => ref.host?.buttonDrag.move(key, 'plan-tp', 76000.04));
    expect(ref.host?.lines.at(-1)?.phase).toBe('dragging');
    await act(async () => {
      ref.host?.buttonDrag.end(key, 'plan-tp', 76000.04);
      await sleep(20);
    });
    expect(tpsl().map((w) => w.body)).toEqual([
      {
        exchange: 'okx',
        accountId: PLAN.accountId,
        symbol: PLAN.symbol,
        planOrderId: 'p1',
        takeProfitTriggerPrice: '76000',
      },
    ]);
    expect(find(ref.host?.dialogs, AmendPlanTpslDialog)).toBeUndefined();
    const placing = ref.host?.lines.find((l) => l.kind === 'tp');
    expect([placing?.phase, placing?.price]).toEqual(['placing', 76000]);
    // Read back: the leg is drawn from the plan, idle and draggable
    act(() => setPlans([{ ...PLAN, tpTriggerPrice: '76000' }]));
    const landed = ref.host?.lines.find((l) => l.kind === 'tp');
    expect([landed?.phase, landed?.draggable]).toEqual(['idle', true]);
  });

  test('drag-tpsl on: the dialog opens prefilled, the line waits; closing it without submitting drops the line', () => {
    toggle('drag-tpsl', true);
    const { ref } = mount();
    const key = ref.host?.lines[0]?.key as string;
    act(() => ref.host?.buttonDrag.end(key, 'plan-sl', 79000));
    const dialog = find(ref.host?.dialogs, AmendPlanTpslDialog) as
      | ReactElement<{
          initial?: { side: string; trigger: string };
          onClose: () => void;
        }>
      | undefined;
    expect(dialog?.props.initial).toEqual({ side: 'sl', trigger: '79000' });
    expect(ref.host?.lines.find((l) => l.kind === 'sl')?.phase).toBe(
      'confirming',
    );
    expect(tpsl()).toEqual([]);
    act(() => dialog?.props.onClose());
    expect(ref.host?.lines.some((l) => l.kind === 'sl')).toBe(false);
    expect(find(ref.host?.dialogs, AmendPlanTpslDialog)).toBeUndefined();
  });

  test('wrong side of the fill anchor: refused, nothing sent, no dialog', async () => {
    toggle('drag-tpsl', false);
    const { ref } = mount();
    const key = ref.host?.lines[0]?.key as string;
    // A short's TP must be below 78,000
    await act(async () => {
      ref.host?.buttonDrag.end(key, 'plan-tp', 78500);
      await sleep(20);
    });
    expect(tpsl()).toEqual([]);
    expect(find(ref.host?.dialogs, AmendPlanTpslDialog)).toBeUndefined();
    expect(ref.host?.lines.some((l) => l.kind === 'tp')).toBe(false);
  });

  test('a click (no drag) opens the dialog as it stands; Esc mid-drag opens nothing', () => {
    const { ref } = mount();
    const key = ref.host?.lines[0]?.key as string;
    act(() => ref.host?.buttonDrag.move(key, 'plan-tp', 76000));
    act(() => ref.host?.buttonDrag.cancel(key, 'plan-tp'));
    expect(ref.host?.lines.some((l) => l.phase === 'dragging')).toBe(false);
    expect(find(ref.host?.dialogs, AmendPlanTpslDialog)).toBeUndefined();
    act(() => ref.host?.buttonDrag.end(key, 'plan-tp', Number.NaN));
    const dialog = find(ref.host?.dialogs, AmendPlanTpslDialog) as
      | ReactElement<{ initial?: unknown }>
      | undefined;
    expect(dialog).toBeDefined();
    expect(dialog?.props.initial).toBeUndefined();
  });

  test('drag-amend off: dragging a leg line sends that leg alone, "amending" at the new price; a rejection puts it back', async () => {
    toggle('drag-amend', false);
    const legs = { ...PLAN, tpTriggerPrice: '74000', slTriggerPrice: '80000' };
    const { ref } = mount(legs as typeof PLAN);
    const sl = ref.host?.lines.find((l) => l.kind === 'sl');
    expect(sl?.draggable).toBe(true);
    const key = sl?.key as string;
    act(() => ref.host?.legDrag.start(key));
    act(() => ref.host?.legDrag.move(key, 81000));
    expect(ref.host?.lines.find((l) => l.key === key)?.phase).toBe('dragging');
    await act(async () => {
      ref.host?.legDrag.end(key, 81000);
      await sleep(20);
    });
    expect(tpsl().map((w) => w.body.stopLossTriggerPrice)).toEqual(['81000']);
    expect(tpsl()[0]?.body.takeProfitTriggerPrice).toBeUndefined();
    const moved = ref.host?.lines.find((l) => l.key === key);
    expect([moved?.phase, moved?.price]).toEqual(['amending', 81000]);

    rejectTpsl = true;
    act(() => ref.host?.legDrag.start(ref.host?.lines[1]?.key as string));
    await act(async () => {
      ref.host?.legDrag.end(ref.host?.lines[1]?.key as string, 72000);
      await sleep(20);
    });
    const tp = ref.host?.lines.find((l) => l.kind === 'tp');
    expect([tp?.phase, tp?.price]).toEqual(['idle', 74000]);
  });

  test('a leg dragged across the anchor goes back with the reason; Esc (NaN) goes back silently', async () => {
    toggle('drag-amend', false);
    const legs = { ...PLAN, slTriggerPrice: '80000' };
    const { ref } = mount(legs as typeof PLAN);
    const key = ref.host?.lines.find((l) => l.kind === 'sl')?.key as string;
    act(() => ref.host?.legDrag.start(key));
    await act(async () => {
      ref.host?.legDrag.end(key, 77000);
      await sleep(20);
    });
    act(() => ref.host?.legDrag.start(key));
    act(() => ref.host?.legDrag.end(key, Number.NaN));
    expect(tpsl()).toEqual([]);
    const sl = ref.host?.lines.find((l) => l.key === key);
    expect([sl?.phase, sl?.price]).toEqual(['idle', 80000]);
  });
});
