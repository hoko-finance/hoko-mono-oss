import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import {
  type ConditionalOrderView,
  type OptionPanelPosition,
  optionProtectionSetRequest,
} from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { toast } from 'react-toastify';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';

// Submitting goes through apiFetch, which under AUTH_ENABLED fetches a Privy
// token first (same as perp-protection-set-pane.test.tsx)
mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { OptionProtectionSetPane } = await import(
  './option-protection-set-pane'
);

/**
 * Component criteria for the option position protection set editor (#1492
 * phase 5): what the user sees for each kind of leg, that a submit sends the
 * request the endpoint's schema accepts (whole editable set, CAS baselines,
 * removals), and that refusals are said in words — a 422 by its mapped
 * text, a 409 `protection_stale` in place with a reseed.
 *
 * The perp side of the shared core is pinned, unchanged, by
 * perp-protection-set-pane.test.tsx.
 */

setupDom();

const ACC = '00000000-0000-4000-8000-0000000000d1';
const SYMBOL = 'BTC-25SEP26-65000-C';
const ORDER_A = '00000000-0000-4000-8000-0000000000b1';
const TP_ID = '00000000-0000-4000-8000-0000000000a1';
const SL_ID = '00000000-0000-4000-8000-0000000000a2';
const TRIGGERED_ID = '00000000-0000-4000-8000-0000000000a3';
const BACKSTOP_ID = '00000000-0000-4000-8000-0000000000a4';

const position = {
  ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
  accountId: ACC,
  side: 'long',
  quantity: '2',
  entryPrice: '0.05',
  markPrice: '0.06',
  unrealizedPnl: '0.02',
  protection: 'full',
  simulated: false,
  coverage: {
    coveredBaseQty: '2',
    totalBaseQty: '2',
    orders: [
      {
        localOrderId: ORDER_A,
        filledBaseQty: '2',
        anchorPremium: '0.05',
        covered: true,
        // Bound to a reusable strategy: editing detaches it (decision a)
        tpsl: {
          templateId: '00000000-0000-4000-8000-0000000000c1',
          legs: [],
        },
      },
    ],
  },
} as unknown as OptionPanelPosition;

const view = (over: Partial<ConditionalOrderView>): ConditionalOrderView =>
  ({
    exchange: 'okx',
    accountId: ACC,
    simulated: false,
    symbol: SYMBOL,
    marketType: 'option',
    status: 'active',
    execution: { type: 'market' },
    createdAt: 0,
    ...over,
  }) as ConditionalOrderView;

const LEGS: ConditionalOrderView[] = [
  // Position-level TP on half the position
  view({
    id: TP_ID,
    kind: 'tp',
    scope: 'position',
    trigger: { source: 'premium', direction: 'risesTo', price: '0.08' },
    quantity: '50',
    baseQty: '2',
    revision: 4,
  }),
  // Legacy stop the opening order created
  view({
    id: SL_ID,
    kind: 'sl',
    scope: 'order',
    sourceOrderId: ORDER_A,
    trigger: { source: 'premium', direction: 'fallsTo', price: '0.03' },
    quantity: '100',
    sourceFilledQty: '2',
    revision: 9,
  }),
  view({
    id: TRIGGERED_ID,
    kind: 'tp',
    status: 'triggered',
    scope: 'position',
    trigger: { source: 'premium', direction: 'risesTo', price: '0.07' },
    quantity: '10',
    baseQty: '2',
    revision: 2,
  }),
  view({
    id: BACKSTOP_ID,
    kind: 'sl',
    scope: 'position',
    role: 'breakevenBackstop',
    quantity: '100',
    baseQty: '2',
    revision: 1,
  }),
];

type PutReply = { status: number; body: unknown };
let reply: PutReply = { status: 200, body: {} };
const bodies: unknown[] = [];

let realFetch: typeof globalThis.fetch;
beforeAll(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url.includes('/options/positions/protection')) {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return json(reply.status, reply.body);
      }
      if (url.includes('/trigger-orders'))
        return json(200, { exchangeSide: [], platformSide: LEGS });
      if (url.includes('/positions/orders'))
        return json(200, { orders: [], nextCursor: undefined });
      if (url.endsWith('/exchange-accounts')) return json(200, []);
      return json(200, {});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
afterEach(() => {
  bodies.length = 0;
  reply = { status: 200, body: {} };
});

function renderPane(removeLegIds?: string[]) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  client.setQueryData(['exchange-accounts'], []);
  client.setQueryData(['activity', 'trigger-orders', 'option', 'terminated'], {
    exchangeSide: [],
    platformSide: LEGS,
  });
  client.setQueryData(['activity', 'open-orders', 'option'], {
    pages: [{ orders: [], nextCursor: undefined }],
    pageParams: [undefined],
  });
  client.setQueryData(['opt-ref-prices', 'okx', 'BTC', false], {
    underlying: 90_000,
    perp: 90_010,
  });
  const onClose = mock(() => undefined);
  const r = render(
    <QueryClientProvider client={client}>
      <OptionProtectionSetPane
        position={position}
        removeLegIds={removeLegIds}
        onClose={onClose}
      />
    </QueryClientProvider>,
  );
  return { q: within(r.container as HTMLElement), onClose };
}

/** Delete the TP card and submit (through the preview layer if it opens) */
async function removeTpAndSubmit(q: ReturnType<typeof within>) {
  const deletes = await waitFor(() => {
    const d = q.getAllByLabelText(t('tpsl-delete'));
    expect(d.length).toBe(2);
    return d;
  });
  // Cards are sorted TP side first
  fireEvent.click(deletes[0] as HTMLElement);
  // The TP's cancel, and the backstop the server cancels with it (the stop
  // left carries no breakeven, #1580: listed and counted)
  const button = await waitFor(() =>
    q.getByText(t('tpsl-confirm-changes-count', { count: 2 })),
  );
  fireEvent.click(button);
  const body = within(document.body);
  if (body.queryByText(t('tpsl-preview-title'))) {
    expect(body.getByText(t('tpsl-preview-backstop-canceled'))).toBeTruthy();
  }
  const confirm = body.queryByText(t('tpsl-confirm-changes'));
  if (confirm) fireEvent.click(confirm);
  await waitFor(() => expect(bodies.length).toBe(1));
}

describe('OptionProtectionSetPane', () => {
  test('both scopes are cards; legs it cannot take and the backstop are shown read-only; the template detach is said', async () => {
    const { q } = renderPane();
    await waitFor(() =>
      expect(q.getAllByLabelText(t('tpsl-delete')).length).toBe(2),
    );
    expect(
      q.getByText(t('tpsl-option-protection-detaches-template')),
    ).toBeTruthy();
    expect(
      q.getByText(t('tpsl-option-protection-read-only-title')),
    ).toBeTruthy();
    expect(q.getByText(t('tpsl-option-protection-ro-triggered'))).toBeTruthy();
    // The legacy stop says (expanded) it becomes position-level on submit
    fireEvent.click(q.getByText(/≤ 0\.03/));
    expect(
      q.getAllByText(new RegExp(t('tpsl-option-protection-order-leg-note')))
        .length,
    ).toBeGreaterThan(0);
    // Nothing changed yet: submit is blocked
    expect(
      (
        q.getByText(
          t('tpsl-confirm-changes-count', { count: 0 }),
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  test('submit sends the whole editable set with CAS baselines, the removal, and a fresh key', async () => {
    reply = {
      status: 200,
      body: {
        ok: true,
        targetCarrier: 'platform',
        items: [
          { ref: `leg:${SL_ID}`, action: 'kept', ok: true },
          { ref: `leg:${TP_ID}`, action: 'canceled', ok: true },
        ],
      },
    };
    const { q, onClose } = renderPane();
    await removeTpAndSubmit(q);
    const req = optionProtectionSetRequest.parse(bodies[0]);
    expect(req.exchange).toBe('okx');
    expect(req.accountId).toBe(ACC);
    expect(req.symbol).toBe(SYMBOL);
    expect(req.breakeven).toBe(false);
    expect(req.idempotencyKey.startsWith('ops-')).toBe(true);
    // The legacy stop is named (adopted), the triggered leg and the backstop
    // are not
    expect(req.legs).toEqual([
      {
        ref: `leg:${SL_ID}`,
        side: 'sl',
        kind: 'fixed',
        trigger: '0.03',
        qty: '2',
        exec: { type: 'market' },
        src: 'premium',
        origin: {
          type: 'existing',
          carrier: 'platform',
          conditionalId: SL_ID,
          seen: { revision: 9 },
        },
      },
    ]);
    expect(req.remove).toEqual([
      {
        ref: `leg:${TP_ID}`,
        side: 'tp',
        origin: {
          type: 'existing',
          carrier: 'platform',
          conditionalId: TP_ID,
          seen: { revision: 4 },
        },
      },
    ]);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  test('a refusal is shown in words, not as a code', async () => {
    reply = { status: 422, body: { error: 'leg_not_adoptable' } };
    const err = spyOn(toast, 'error');
    try {
      const { q, onClose } = renderPane();
      await removeTpAndSubmit(q);
      await waitFor(() =>
        expect(err).toHaveBeenCalledWith(
          t('tpsl-option-protection-leg-not-adoptable'),
        ),
      );
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  /**
   * #1492 phase 6: a TP/SL row's "撤销" (Cancel) on a set's legs opens this
   * editor with them already deleted — the removal goes through the set
   * like any edit (the api refuses the per-leg cancel). Legs it can't take
   * (triggered) and the backstop are never named, and nothing is sent
   * before the user confirms.
   */
  test("opened by a row's cancel: the row's legs start deleted, said in words, sent as removals only on confirm", async () => {
    reply = {
      status: 200,
      body: {
        ok: true,
        targetCarrier: 'platform',
        items: [{ ref: `leg:${TP_ID}`, action: 'canceled', ok: true }],
      },
    };
    const { q, onClose } = renderPane([TP_ID, TRIGGERED_ID, BACKSTOP_ID]);
    await waitFor(() =>
      expect(
        q.getByText(t('tpsl-option-protection-removal-prefilled')),
      ).toBeTruthy(),
    );
    // Only the legacy stop is left as a card; the TP's cancel pending, and
    // the backstop that goes with it (#1580)
    expect(q.getAllByLabelText(t('tpsl-delete')).length).toBe(1);
    expect(bodies.length).toBe(0);
    fireEvent.click(q.getByText(t('tpsl-confirm-changes-count', { count: 2 })));
    const body = within(document.body);
    const confirm = body.queryByText(t('tpsl-confirm-changes'));
    if (confirm) fireEvent.click(confirm);
    await waitFor(() => expect(bodies.length).toBe(1));
    const req = optionProtectionSetRequest.parse(bodies[0]);
    expect(req.remove.map((r) => r.ref)).toEqual([`leg:${TP_ID}`]);
    expect(req.legs.map((l) => l.ref)).toEqual([`leg:${SL_ID}`]);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  test('409 protection_stale: said in place and reseeded, no toast', async () => {
    reply = {
      status: 409,
      body: { error: 'protection_stale', stale: [`leg:${SL_ID}`], gone: [] },
    };
    const err = spyOn(toast, 'error');
    try {
      const { q } = renderPane();
      await removeTpAndSubmit(q);
      await waitFor(() =>
        expect(
          q.getByText(t('tpsl-protection-changed-elsewhere-reloaded')),
        ).toBeTruthy(),
      );
      // Reseeded from the current legs: the deleted TP is back, nothing
      // pending
      await waitFor(() =>
        expect(
          q.getByText(t('tpsl-confirm-changes-count', { count: 0 })),
        ).toBeTruthy(),
      );
      expect(err).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });
});
