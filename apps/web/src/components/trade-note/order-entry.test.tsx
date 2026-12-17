import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import type { TradeNoteDoc } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from '@testing-library/react';
import { toast } from 'react-toastify';
import { setupDom } from '../../test/dom';

// Build-time defines lib/telemetry.ts reads at evaluation (the dialog's
// error boundary imports it); same as trade-note-dialog.test.tsx, reporting
// off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

// With AUTH_ENABLED apiFetch first gets a Privy token (same as
// perp-chart-pick-order.test.tsx)
mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { orderNoteConfirmRow, TradeNoteOrderEntry, useOrderNoteDraft } =
  await import('./order-entry');
const { usePlacePerpOrder, usePlacePerpPlanOrder } = await import(
  '@/lib/perp-orders'
);
const { tradeNoteDraftKey, useTradeNoteDrafts } = await import(
  '@/stores/trade-note-drafts'
);
const { t } = await import('@/i18n');

/**
 * #1983: the order forms' trade note. The panels (perp-order-panel,
 * options novice / pro) all wire it the same way — `take()` at submit, spread
 * `fields` into the request, `accepted(ack)` in the mutation's onSuccess
 * only — so this drives that wiring through the real placement hooks and a
 * stubbed network, the way the panels call them.
 */
const realFetch = globalThis.fetch;
setupDom();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

let bodies: Record<string, unknown>[] = [];
/** Next response: accepted (with this noteSaved), a 422 reject or a 502 */
let next: { noteSaved?: boolean } | 'reject' | 'unknown' = {};
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : undefined;
      const url = String(req ? req.url : input);
      const method = (req?.method ?? init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.includes('/perps/')) {
        const b = JSON.parse(req ? await req.text() : String(init?.body ?? ''));
        bodies.push(b);
        if (next === 'reject')
          return json({ error: 'insufficient_balance' }, 422);
        if (next === 'unknown')
          return json({ error: 'order_ack_pending' }, 502);
        return json({
          orderId: 'o-1',
          planOrderId: 'p-1',
          triggerPrice: '100',
          quantity: '0.01',
          filledQuantity: '0',
          status: 'live',
          ...next,
        });
      }
      return json({});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const warn = spyOn(toast, 'warning');
beforeEach(() => {
  bodies = [];
  next = {};
  warn.mockClear();
  useTradeNoteDrafts.setState({ drafts: {} });
});
afterEach(() => {
  useTradeNoteDrafts.setState({ drafts: {} });
});
afterAll(() => warn.mockRestore());

const KEY = tradeNoteDraftKey('perp', 'acc-1', 'BTC-USDT-PERP');
const doc = (text: string): TradeNoteDoc => ({
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      ...(text ? { content: [{ type: 'text', text }] } : {}),
    },
  ],
});
const draft = () => useTradeNoteDrafts.getState().drafts[KEY];

/** The panel's submit wiring, both perp endpoints */
function Harness({ plan = false }: { plan?: boolean }) {
  const note = useOrderNoteDraft(KEY);
  const place = usePlacePerpOrder();
  const placePlan = usePlacePerpPlanOrder();
  const submit = () => {
    const n = note.take();
    const base = {
      idempotencyKey: 'k',
      accountId: undefined,
      exchange: 'okx' as const,
      symbol: 'BTC-USDT-PERP',
      side: 'buy' as const,
      quantity: '0.01',
      marginMode: 'isolated' as const,
      leverage: 10,
    };
    if (plan)
      placePlan.mutate(
        {
          ...base,
          triggerPrice: '100',
          triggerSource: 'mark',
          execution: 'market',
          ...n.fields,
        },
        { onSuccess: n.accepted },
      );
    else
      place.mutate(
        { ...base, type: 'market', ...n.fields },
        { onSuccess: n.accepted },
      );
  };
  return (
    <div>
      <TradeNoteOrderEntry doc={note.doc} onChange={note.set} />
      <button type='button' onClick={submit}>
        submit
      </button>
      <output>
        {place.status}/{placePlan.status}
      </output>
    </div>
  );
}

function mount(plan = false) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: 0 } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <Harness plan={plan} />
    </QueryClientProvider>,
  );
  const ui = within(r.container);
  const settled = () =>
    waitFor(() =>
      expect(ui.getByRole('status').textContent).toMatch(/success|error/),
    );
  return { ui, submit: () => fireEvent.click(ui.getByText('submit')), settled };
}

describe('request body', () => {
  test('a written note travels as `note`', async () => {
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('breakout')));
    const { submit, settled } = mount();
    submit();
    await settled();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.note).toEqual(doc('breakout'));
  });

  test('no draft → no `note` key at all', async () => {
    const { submit, settled } = mount();
    submit();
    await settled();
    expect('note' in (bodies[0] ?? {})).toBe(false);
  });

  test('an empty (whitespace-only) draft is never sent', async () => {
    // The server 400s the whole order for an invalid note; empty must be
    // an absent field
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('   ')));
    const { ui, submit, settled } = mount();
    // …and reads as "nothing written" in the row too
    expect(ui.getByText(t('trade-note-order-add'))).toBeTruthy();
    submit();
    await settled();
    expect('note' in (bodies[0] ?? {})).toBe(false);
  });

  test('plan orders carry it too', async () => {
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('retest')));
    const { submit, settled } = mount(true);
    submit();
    await settled();
    expect(bodies[0]?.note).toEqual(doc('retest'));
    expect(draft()).toBeUndefined();
  });
});

describe('draft lifecycle', () => {
  test('accepted → draft cleared, no warning when saved', async () => {
    next = { noteSaved: true };
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('breakout')));
    const { submit, settled } = mount();
    submit();
    await settled();
    expect(draft()).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  test('rejected → draft kept', async () => {
    next = 'reject';
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('breakout')));
    const { submit, settled } = mount();
    submit();
    await settled();
    expect(draft()).toEqual(doc('breakout'));
  });

  test('unknown outcome (502 ack pending) → draft kept for the retry', async () => {
    next = 'unknown';
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('breakout')));
    const { submit, settled } = mount();
    submit();
    await settled();
    expect(draft()).toEqual(doc('breakout'));
  });

  test('noteSaved: false → extra warning toast, draft still cleared', async () => {
    next = { noteSaved: false };
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('breakout')));
    const { submit, settled } = mount();
    submit();
    await settled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(t('trade-note-order-not-saved'));
    expect(draft()).toBeUndefined();
  });

  test('a draft edited while the order was in flight survives the ack', async () => {
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('first')));
    const { submit, settled } = mount();
    submit();
    act(() => useTradeNoteDrafts.getState().set(KEY, doc('second')));
    await settled();
    expect(bodies[0]?.note).toEqual(doc('first'));
    expect(draft()).toEqual(doc('second'));
  });
});

describe('entry row', () => {
  test('empty: the add link; written: one-line preview + edit', () => {
    const { ui } = mount();
    expect(ui.getByText(t('trade-note-order-add'))).toBeTruthy();
    act(() =>
      useTradeNoteDrafts.getState().set(KEY, {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'why' }] },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'level' }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(ui.queryByText(t('trade-note-order-add'))).toBeNull();
    expect(ui.getByText('why · level')).toBeTruthy();
    expect(ui.getByText(t('trade-note-order-edit'))).toBeTruthy();
  });

  test('unavailable: states why instead of offering the editor', () => {
    const r = render(
      <TradeNoteOrderEntry
        doc={doc('x')}
        onChange={() => {}}
        unavailable={t('trade-note-order-plan-later')}
      />,
    );
    const ui = within(r.container);
    expect(ui.getByText(t('trade-note-order-plan-later'))).toBeTruthy();
    expect(ui.queryByRole('button')).toBeNull();
  });

  test('confirm recap row only when there is a note', () => {
    expect(orderNoteConfirmRow(undefined)).toEqual([]);
    expect(orderNoteConfirmRow(doc('a'))).toEqual([
      [t('trade-note-title'), 'a'],
    ]);
  });
});
