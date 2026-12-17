import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type {
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPlanOrder,
} from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { t } from '../../i18n';
import { setupDom, typeInto } from '../../test/dom';

// The #1430 plan case submits: under AUTH_ENABLED apiFetch fetches a Privy
// token first (same as perp-chart-tpsl-cancel.test.tsx)
mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { positionCtxOf } = await import('../../lib/perp-leg-drafts');
const { planSplit } = await import('../../lib/vela/tpsl-split');
const { newRule } = await import('../../lib/position-tpsl-rules');
const { PerpProtectionSetPane } = await import('./perp-protection-set-pane');

/**
 * Component criteria for the protection set editor (#958): an already-placed
 * exchange-side SL is visible in the list; the breakeven condition states
 * its reason in place per D3; the preview labels legs to be migrated as
 * "交易所 → Hoko 监控" (Exchange → Hoko monitoring).
 *
 * Pre-seeded cache + infinite staleTime: no query actually sends a request;
 * the fetch stub is only a fallback.
 */

setupDom();

const ACC = '11111111-1111-4111-8111-111111111111';
const SYMBOL = 'BTC-USDT-PERP';

let realFetch: typeof globalThis.fetch;
beforeAll(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const position = (planQty: string) =>
  ({
    ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
    side: 'long',
    quantity: '0.01',
    entryPrice: '65000',
    markPrice: '66000',
    unrealizedPnl: '0',
    marginMode: 'cross',
    leverage: 10,
    simulated: true,
    accountId: ACC,
    tpsl: [
      {
        leg: 'stopLoss',
        orderId: 'oco-1',
        triggerPrice: '60000',
        source: 'mark',
        execution: 'market',
        quantity: '0.01',
      },
    ],
    planTpsl: [
      { leg: 'takeProfit', planOrderId: 'plan-1', triggerPrice: '70000' },
    ],
    platformTpsl: [],
    _planQty: planQty,
  }) as unknown as PerpPanelPosition;

type PanePlan = ComponentProps<typeof PerpProtectionSetPane>['plan'];

function renderPane(planQty: string, plan?: PanePlan) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(['exchange-accounts'], []);
  client.setQueryData(['perp-instrument', 'okx', SYMBOL, false], {
    tickSize: '0.1',
    lotSize: '0.001',
    minSize: '0.001',
  });
  client.setQueryData(['perp-leverage', 'okx', ACC, SYMBOL, 'cross'], {
    planReduceOnlySupported: true,
  });
  client.setQueryData(['activity', 'trigger-orders', 'perp'], {
    exchangeSide: [
      {
        planOrderId: 'plan-1',
        exchange: 'okx',
        symbol: SYMBOL,
        triggerPrice: '70000',
        triggerSource: 'last',
        quantity: planQty,
        execution: 'market',
      } as unknown as PerpPlanOrder,
    ],
    platformSide: [] as ConditionalOrderView[],
  });
  const r = render(
    <QueryClientProvider client={client}>
      <PerpProtectionSetPane
        position={position(planQty)}
        exchange='okx'
        tick='0.1'
        onClose={() => undefined}
        plan={plan}
      />
    </QueryClientProvider>,
  );
  return within(r.container as HTMLElement);
}

/**
 * A pair of TP/SL preset with the order (same orderId), with no plan-order
 * legs or platform legs
 */
function renderAttachedPair(exchange: 'bitget' | 'okx', plan?: PanePlan) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(['exchange-accounts'], []);
  client.setQueryData(['perp-instrument', exchange, SYMBOL, false], {
    tickSize: '0.1',
    lotSize: '0.001',
    minSize: '0.001',
  });
  client.setQueryData(['perp-leverage', exchange, ACC, SYMBOL, 'cross'], {
    planReduceOnlySupported: true,
  });
  client.setQueryData(['activity', 'trigger-orders', 'perp'], {
    exchangeSide: [] as PerpPlanOrder[],
    platformSide: [] as ConditionalOrderView[],
  });
  const leg = (l: 'takeProfit' | 'stopLoss', triggerPrice: string) => ({
    leg: l,
    orderId: 'att-1',
    triggerPrice,
    source: 'mark',
    execution: 'market',
    quantity: '0.01',
  });
  const p = {
    ref: { exchange, marketType: 'perp', symbol: SYMBOL },
    side: 'long',
    quantity: '0.01',
    entryPrice: '65000',
    markPrice: '66000',
    unrealizedPnl: '0',
    marginMode: 'cross',
    leverage: 10,
    simulated: true,
    accountId: ACC,
    tpsl: [leg('takeProfit', '70000'), leg('stopLoss', '60000')],
    planTpsl: [],
    platformTpsl: [],
  } as unknown as PerpPanelPosition;
  const r = render(
    <QueryClientProvider client={client}>
      <PerpProtectionSetPane
        position={p}
        exchange={exchange}
        tick='0.1'
        onClose={() => undefined}
        plan={plan}
      />
    </QueryClientProvider>,
  );
  return {
    q: within(r.container as HTMLElement),
    // The confirm box is a ModalSheet, portaled onto body
    body: within(document.body),
  };
}

const breakevenBox = (q: ReturnType<typeof within>) => {
  const label = q
    .getAllByText(t('tpsl-breakeven-after-tp'))[0]
    ?.closest('label');
  // shadcn Checkbox (#1528): a Radix button with role=checkbox, not an input
  return label?.querySelector('[role=checkbox]') as HTMLButtonElement;
};

describe('PerpProtectionSetPane', () => {
  test('an existing exchange-side SL is visible in the list, labeled with its carrier', async () => {
    const q = renderPane('0.005');
    await waitFor(() =>
      expect(q.getAllByText(t('tpsl-exchange')).length).toBeGreaterThan(0),
    );
    expect(q.getByText(/60,000/)).toBeTruthy();
  });

  test('"existing SL + one 50% TP": breakeven can be checked', async () => {
    const q = renderPane('0.005');
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    expect(breakevenBox(q).disabled).toBe(false);
  });

  /**
   * #993: fixed + trailing on the SL side is allowed (overturning #980's
   * graying out), so the preview works after adding a trailing stop
   */
  test('existing fixed SL: "+ Trailing stop" is clickable, and adding it is recorded as a change', async () => {
    const q = renderPane('0.005');
    await waitFor(() =>
      expect(
        q.getByRole('button', { name: t('tpsl-trailing-stop-loss') }),
      ).toBeTruthy(),
    );
    const trail = q.getByRole('button', {
      name: t('tpsl-trailing-stop-loss'),
    }) as HTMLButtonElement;
    expect(trail.disabled).toBe(false);
    // The new leg counts toward the change count: previously mixing was
    // blocked here as "止损暂不支持固定与移动混用" (SL doesn't yet support
    // mixing fixed and trailing) (adding a trailing leg also migrates the
    // placed legs to the platform, so the count is more than 1; only check
    // "no longer 0")
    expect(
      q.getByText(t('tpsl-confirm-changes-count', { count: 0 })),
    ).toBeTruthy();
    fireEvent.click(trail);
    await waitFor(() =>
      expect(
        q.queryByText(t('tpsl-confirm-changes-count', { count: 0 })),
      ).toBeNull(),
    );
  });

  test('"single 100% TP": breakeven cannot be checked, reason written in place', async () => {
    const q = renderPane('0.01');
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    expect(breakevenBox(q).disabled).toBe(true);
    expect(q.getByText(t('tpsl-breakeven-tp-closes-all'))).toBeTruthy();
  });

  test('preview after checking breakeven: both the exchange SL and the plan-order TP are shown as migrating "→ Hoko monitoring"', async () => {
    const q = renderPane('0.005');
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    fireEvent.click(breakevenBox(q));
    // #1595: two migrate rows, two changes — the tick is written through the
    // migrated stop, not as an item of its own
    fireEvent.click(q.getByText(t('tpsl-confirm-changes-count', { count: 2 })));
    const pv = within(document.body).getByText(t('tpsl-preview-title'))
      .parentElement as HTMLElement;
    const text = (pv.textContent ?? '') as string;
    expect(text).toContain(
      `${t('tpsl-exchange')} → ${t('perp-hoko-monitored')}`,
    );
    expect(text).toContain(
      `${t('order-trigger-order')} → ${t('perp-hoko-monitored')}`,
    );
    expect(pv.querySelectorAll('.font-mono').length).toBe(2);
    expect(text).toContain(`${t('tpsl-preview-migrated')} 2`);
    // The migrated stop is written with breakeven on: its row says so; the
    // migrated TP carries no breakeven and says nothing
    const rows = [...pv.querySelectorAll('.font-mono')].map(
      (e) => e.textContent ?? '',
    );
    const on = t('tpsl-preview-breakeven-off-to-on');
    expect(rows.filter((r) => r.includes(on))).toEqual([
      expect.stringContaining('60,000'),
    ]);
  });

  /**
   * #970: Bitget's order-preset TP/SL is two legs on one order, and canceling
   * one makes the exchange cancel the other too. Deleting one asks first:
   * confirm → both go into the cancel list; cancel → the list is unchanged.
   * OKX can cancel a single leg, so no prompt.
   */
  describe('deleting one of an order-attached preset pair of legs', () => {
    const deleteButtons = (q: ReturnType<typeof within>) =>
      q.getAllByLabelText(t('tpsl-delete')) as HTMLButtonElement[];
    const dialogOf = (body: ReturnType<typeof within>) =>
      within(
        body
          .getByText(t('tpsl-attached-pair-confirm-title'))
          .closest('div[class*="overflow-y-auto"]') as HTMLElement,
      );

    test('Bitget: asks for confirmation; after confirming both are canceled, the preview shows "Cancel 2" and notes they are the same attached order', async () => {
      const { q, body } = renderAttachedPair('bitget');
      await waitFor(() => expect(deleteButtons(q).length).toBe(2));
      fireEvent.click(deleteButtons(q)[0] as HTMLButtonElement);
      const dialog = dialogOf(body);
      expect(
        dialog.getByText(
          t('tpsl-attached-pair-confirm-body', {
            other: `${t('perp-stop-loss')} 60,000.0`,
          }),
        ),
      ).toBeTruthy();
      fireEvent.click(dialog.getByText(t('tpsl-attached-pair-remove-both')));
      expect(
        body.queryByText(t('tpsl-attached-pair-confirm-title')),
      ).toBeNull();
      expect(q.queryAllByLabelText(t('tpsl-delete')).length).toBe(0);
      fireEvent.click(
        q.getByText(t('tpsl-confirm-changes-count', { count: 2 })),
      );
      const preview = body.getByText(t('tpsl-preview-title'))
        .parentElement as HTMLElement;
      expect(
        within(preview).getByText(`${t('tpsl-preview-canceled')} 2`),
      ).toBeTruthy();
      const same = within(preview).getAllByText(
        new RegExp(t('tpsl-preview-same-attached-order')),
      );
      expect(same.length).toBe(2);
    });

    test('Bitget: cancel → list unchanged', async () => {
      const { q, body } = renderAttachedPair('bitget');
      await waitFor(() => expect(deleteButtons(q).length).toBe(2));
      fireEvent.click(deleteButtons(q)[0] as HTMLButtonElement);
      fireEvent.click(dialogOf(body).getByText(t('order-cancel')));
      expect(
        body.queryByText(t('tpsl-attached-pair-confirm-title')),
      ).toBeNull();
      expect(deleteButtons(q).length).toBe(2);
      expect(
        q.getByText(t('tpsl-confirm-changes-count', { count: 0 })),
      ).toBeTruthy();
    });

    test('OKX: can cancel one leg alone, no confirmation', async () => {
      const { q, body } = renderAttachedPair('okx');
      await waitFor(() => expect(deleteButtons(q).length).toBe(2));
      fireEvent.click(deleteButtons(q)[0] as HTMLButtonElement);
      expect(
        body.queryByText(t('tpsl-attached-pair-confirm-title')),
      ).toBeNull();
      expect(deleteButtons(q).length).toBe(1);
      expect(
        q.getByText(t('tpsl-confirm-changes-count', { count: 1 })),
      ).toBeTruthy();
    });
  });
});

/**
 * #1430: a TP split / merge computed on the chart opens the editor with the
 * plan applied to the first seeding only — drafts and the cancel list as the
 * planner made them, the preview counting them as usual; after a reseed
 * (partial failure / 409) the editor follows the current state, the plan is
 * not applied again.
 */
describe('PerpProtectionSetPane: plan (TP split / merge)', () => {
  const ctx = positionCtxOf({
    side: 'long',
    quantity: '0.01',
    entryPrice: '65000',
    leverage: 10,
  } as PerpPanelPosition);
  const grid = { qtyDp: 3, lotSize: 0.001, minSize: 0.001 };
  const splitOf =
    (
      exchange: 'okx' | 'bitget',
      leg: { carrier: 'exchange' | 'plan'; id: string },
      calls: { n: number },
    ): PanePlan =>
    (seed) => {
      calls.n += 1;
      const r = planSplit({
        level: { leg: { ...leg, side: 'tp' } },
        seed,
        price: '72000',
        ctx,
        grid,
        exchange,
        breakevenOn: false,
      });
      return r.kind === 'ok' ? r : undefined;
    };
  const previewOf = () =>
    within(
      within(document.body).getByText(t('tpsl-preview-title'))
        .parentElement as HTMLElement,
    );

  test('plan-order TP split: preview reads "amend 1 · place 1"', async () => {
    const calls = { n: 0 };
    const q = renderPane(
      '0.005',
      splitOf('okx', { carrier: 'plan', id: 'plan-1' }, calls),
    );
    await waitFor(() =>
      expect(
        q.getByText(t('tpsl-confirm-changes-count', { count: 2 })),
      ).toBeTruthy(),
    );
    expect(calls.n).toBe(1);
    fireEvent.click(q.getByText(t('tpsl-confirm-changes-count', { count: 2 })));
    const pv = previewOf();
    expect(pv.getByText(`${t('tpsl-preview-amended')} 1`)).toBeTruthy();
    expect(pv.getByText(`${t('tpsl-preview-placed')} 1`)).toBeTruthy();
    expect(pv.queryByText(new RegExp(t('tpsl-preview-canceled')))).toBeNull();
  });

  test('small-screen menu split (#1434): the new tier opens with an empty trigger and submit stays blocked until it is typed (existing completeness check)', async () => {
    const q = renderPane('0.006', (seed) => {
      const r = planSplit({
        level: { leg: { carrier: 'plan', id: 'plan-1', side: 'tp' } },
        seed,
        price: '',
        ctx,
        grid,
        exchange: 'okx',
        breakevenOn: false,
      });
      return r.kind === 'ok' ? r : undefined;
    });
    const button = await waitFor(() =>
      q.getByText(t('tpsl-confirm-changes-count', { count: 2 })),
    );
    expect((button as HTMLButtonElement).disabled).toBe(true);
    // The original tier is already reduced: 0.006 → 0.003 kept + 0.003 new
    const qtys = q
      .getAllByRole('textbox')
      .map((i) => (i as HTMLInputElement).value);
    expect(qtys.filter((v) => v === '0.003').length).toBe(2);
    // Typing the new tier's trigger is all it takes: the block was the
    // empty trigger, nothing else
    const empty = q
      .getAllByRole('textbox')
      .find(
        (i) =>
          (i as HTMLInputElement).value === '' && !i.hasAttribute('readonly'),
      ) as HTMLInputElement;
    typeInto(empty, '72000');
    await waitFor(() =>
      expect(
        (
          q.getByText(
            t('tpsl-confirm-changes-count', { count: 2 }),
          ) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
  });

  test('Bitget attached pair: both legs in the cancel list, three placed; the request carries them; a reseed no longer applies the plan', async () => {
    const bodies: unknown[] = [];
    const prev = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        if (url.includes('/trigger-orders'))
          return json({ exchangeSide: [], platformSide: [] });
        if (url.includes('/perps/positions/protection')) {
          bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
          // Partial failure → the editor reloads and reseeds
          return json({ ok: false, targetCarrier: 'plan', items: [] });
        }
        if (url.endsWith('/exchange-accounts')) return json([]);
        return json({});
      },
      { preconnect: prev.preconnect },
    ) as unknown as typeof globalThis.fetch;
    try {
      const calls = { n: 0 };
      const { q } = renderAttachedPair(
        'bitget',
        splitOf('bitget', { carrier: 'exchange', id: 'att-1' }, calls),
      );
      // cancel 2 + place 3
      const button = await waitFor(() =>
        q.getByText(t('tpsl-confirm-changes-count', { count: 5 })),
      );
      fireEvent.click(button);
      const pv = previewOf();
      expect(pv.getByText(`${t('tpsl-preview-canceled')} 2`)).toBeTruthy();
      expect(pv.getByText(`${t('tpsl-preview-placed')} 3`)).toBeTruthy();
      fireEvent.click(pv.getByText(t('tpsl-confirm-changes')));
      await waitFor(() => expect(bodies.length).toBe(1));
      const req = bodies[0] as {
        legs: {
          side: string;
          trigger: string;
          qty: string;
          origin: { type: string };
        }[];
        remove: { side: string }[];
      };
      expect(
        req.legs.map((l) => `${l.origin.type} ${l.side} ${l.trigger} ${l.qty}`),
      ).toEqual([
        'new tp 70000 0.005',
        'new tp 72000 0.005',
        'new sl 60000 0.01',
      ]);
      expect(req.remove.map((r) => r.side)).toEqual(['tp', 'sl']);
      // Reseeded from the current state: nothing pending, plan not re-run
      await waitFor(() =>
        expect(
          q.getByText(t('tpsl-confirm-changes-count', { count: 0 })),
        ).toBeTruthy(),
      );
      expect(calls.n).toBe(1);
    } finally {
      globalThis.fetch = prev;
    }
  });
});

/**
 * #1539 re-review A/B: the user's own stop filled, TP1 armed the backstop,
 * only TP2 is left. Breakeven seeds on (the backstop guards the rest); a set
 * with no stop can't carry it, so the box is masked, not cleared — adding a
 * stop brings it back, and the set stays on the platform (no native leg next
 * to the backstop).
 */
describe('PerpProtectionSetPane: breakeven while only the backstop guards the rest', () => {
  const TP2 = '00000000-0000-4000-8000-0000000000a2';
  const BK = '00000000-0000-4000-8000-0000000000b1';
  const SL = '00000000-0000-4000-8000-0000000000a3';
  const GROUP = '00000000-0000-4000-8000-0000000000d1';
  const render1539 = (
    plan?: PanePlan,
    o: {
      tpPct?: string;
      tpQty?: string;
      tpFilled?: boolean;
      /** A platform stop with breakeven on, in the backstop's group (#1595) */
      stop?: boolean;
    } = {},
  ) => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    client.setQueryData(['exchange-accounts'], []);
    client.setQueryData(['perp-instrument', 'okx', SYMBOL, false], {
      tickSize: '0.1',
      lotSize: '0.001',
      minSize: '0.001',
    });
    client.setQueryData(['perp-leverage', 'okx', ACC, SYMBOL, 'cross'], {
      planReduceOnlySupported: true,
    });
    const view = (over: Partial<ConditionalOrderView>) =>
      ({
        exchange: 'okx',
        accountId: ACC,
        simulated: true,
        symbol: SYMBOL,
        marketType: 'perp',
        status: 'active',
        execution: { type: 'market' },
        positionSide: 'long',
        createdAt: 0,
        revision: 2,
        ...over,
      }) as ConditionalOrderView;
    client.setQueryData(['activity', 'trigger-orders', 'perp'], {
      exchangeSide: [] as PerpPlanOrder[],
      platformSide: [
        view({
          id: TP2,
          kind: 'tp',
          trigger: { source: 'mark', direction: 'risesTo', price: '70000' },
          // 20% of the original 0.01: part of what's left (a TP closing all
          // of it is the breakeven blocker's own case, not this one)
          quantity: o.tpPct ?? '20',
          baseQty: '0.01',
          ...(o.tpFilled ? { breakevenTpFilled: true as const } : {}),
        }),
        ...(o.stop
          ? [
              view({
                id: SL,
                kind: 'sl',
                trigger: {
                  source: 'mark',
                  direction: 'fallsTo',
                  price: '62000',
                },
                quantity: '25',
                baseQty: '0.01',
                breakevenAfterTp: true,
                groupId: GROUP,
              }),
            ]
          : []),
        view({
          id: BK,
          kind: 'sl',
          role: 'breakevenBackstop',
          ...(o.stop ? { groupId: GROUP } : {}),
          trigger: { source: 'mark', direction: 'fallsTo', price: '65065' },
          quantity: '100',
          baseQty: '0.01',
          ...(o.tpFilled ? { breakevenTpFilled: true as const } : {}),
        }),
      ],
    });
    const p = {
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
      side: 'long',
      quantity: '0.005',
      entryPrice: '65000',
      markPrice: '66000',
      unrealizedPnl: '0',
      marginMode: 'cross',
      leverage: 10,
      simulated: true,
      accountId: ACC,
      tpsl: [],
      planTpsl: [],
      platformTpsl: [
        {
          leg: 'takeProfit',
          conditionalId: TP2,
          triggerPrice: '70000',
          quantity: o.tpQty ?? '0.002',
        },
        ...(o.stop
          ? [
              {
                leg: 'stopLoss',
                conditionalId: SL,
                triggerPrice: '62000',
                quantity: '0.0025',
              },
            ]
          : []),
      ],
      platformBackstops: [
        { conditionalId: BK, effectiveTriggerPrice: '65065' },
      ],
    } as unknown as PerpPanelPosition;
    const r = render(
      <QueryClientProvider client={client}>
        <PerpProtectionSetPane
          position={p}
          exchange='okx'
          tick='0.1'
          onClose={() => undefined}
          plan={plan}
        />
      </QueryClientProvider>,
    );
    return within(r.container as HTMLElement);
  };

  test('① / ② no stop in the set (#1645): breakeven stays ticked and clickable, opening it is no change; unticking cancels the backstop', async () => {
    const q = render1539();
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    expect(breakevenBox(q).disabled).toBe(false);
    expect(breakevenBox(q).getAttribute('aria-checked')).toBe('true');
    expect(
      q.getByText(t('tpsl-confirm-changes-count', { count: 0 })),
    ).toBeTruthy();
    fireEvent.click(breakevenBox(q));
    fireEvent.click(
      await waitFor(() =>
        q.getByText(t('tpsl-confirm-changes-count', { count: 1 })),
      ),
    );
    const pv = within(
      within(document.body).getByText(t('tpsl-preview-title'))
        .parentElement as HTMLElement,
    );
    expect(pv.getByText(t('tpsl-preview-backstop-canceled'))).toBeTruthy();
  });

  test('#1595 / #1645 deleting the only stop (breakeven on): the TP carries breakeven, the stop is the one change and the backstop stays', async () => {
    const q = render1539(undefined, { stop: true });
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    expect(breakevenBox(q).getAttribute('aria-checked')).toBe('true');
    expect(breakevenBox(q).disabled).toBe(false);
    const deletes = q.getAllByLabelText(t('tpsl-delete'));
    // Cards are sorted TP side first: the stop is the last one
    fireEvent.click(deletes[deletes.length - 1] as HTMLElement);
    // The tick stays: breakeven needs no stop of its own anymore
    expect(breakevenBox(q).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(
      await waitFor(() =>
        q.getByText(t('tpsl-confirm-changes-count', { count: 1 })),
      ),
    );
    const pv = within(
      within(document.body).getByText(t('tpsl-preview-title'))
        .parentElement as HTMLElement,
    );
    expect(pv.getByText(`${t('tpsl-preview-canceled')} 1`)).toBeTruthy();
    expect(pv.queryByText(t('tpsl-preview-backstop-canceled'))).toBeNull();
    const [head] = t('tpsl-preview-backstop-kept-v0', { v0: '@@' }).split('@@');
    expect(pv.getByText((s) => s.startsWith(head as string))).toBeTruthy();
    expect(pv.queryByText(`${t('tpsl-preview-amended')} 1`)).toBeNull();
    expect(pv.queryByText(`${t('tpsl-preview-placed')} 1`)).toBeNull();
    expect(pv.queryByText(`${t('tpsl-preview-migrated')} 1`)).toBeNull();
  });

  test('a new 30% stop: breakeven comes back ticked, the stop lands on Hoko monitoring', async () => {
    const q = render1539((seed) => ({
      drafts: [
        ...seed.drafts,
        newRule('sl', 'fixed', {
          id: 'new-sl',
          trigger: '63000',
          qty: '0.0015',
        }),
      ],
      removed: [],
    }));
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    expect(breakevenBox(q).disabled).toBe(false);
    expect(breakevenBox(q).getAttribute('aria-checked')).toBe('true');
    // The new stop (written with breakeven); the backstop is kept, so no
    // second line to count (#1595: the tick isn't an item of its own)
    fireEvent.click(q.getByText(t('tpsl-confirm-changes-count', { count: 1 })));
    const pv = within(
      within(document.body).getByText(t('tpsl-preview-title'))
        .parentElement as HTMLElement,
    );
    expect(pv.getByText(`${t('tpsl-preview-placed')} 1`)).toBeTruthy();
    expect(
      within(document.body).getByText(t('tpsl-preview-platform-note')),
    ).toBeTruthy();
    // Condition 1: the backstop's fate is in the list, with its line
    const [head] = t('tpsl-preview-backstop-kept-v0', { v0: '@@' }).split('@@');
    expect(pv.getByText((s) => s.startsWith(head as string))).toBeTruthy();
  });

  test('review geometry: one TP left covering all of it — with the server saying a TP filled, breakeven stays offered once a stop is added', async () => {
    const addStop: PanePlan = (seed) => ({
      drafts: [
        ...seed.drafts,
        newRule('sl', 'fixed', {
          id: 'new-sl',
          trigger: '63000',
          qty: '0.0015',
        }),
      ],
      removed: [],
    });
    const q = render1539(addStop, {
      tpPct: '50',
      tpQty: '0.005',
      tpFilled: true,
    });
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    expect(breakevenBox(q).disabled).toBe(false);
    expect(breakevenBox(q).getAttribute('aria-checked')).toBe('true');
  });
  test('the same without the fact: blocked as before TP1 (TP closes everything), tick kept', async () => {
    const addStop: PanePlan = (seed) => ({
      drafts: [
        ...seed.drafts,
        newRule('sl', 'fixed', {
          id: 'new-sl',
          trigger: '63000',
          qty: '0.0015',
        }),
      ],
      removed: [],
    });
    const q = render1539(addStop, { tpPct: '50', tpQty: '0.005' });
    await waitFor(() => expect(breakevenBox(q)).toBeTruthy());
    expect(breakevenBox(q).disabled).toBe(true);
    expect(
      q.getAllByText(t('tpsl-breakeven-tp-closes-all')).length,
    ).toBeGreaterThan(0);
  });
});

/**
 * #1628: a new TP defaults to last price, the SL stays on mark, and each new
 * leg's "fires once placed" check reads **its own** track. On a long whose
 * last (67,000) is above mark (66,000), a TP at 66,500 is above mark but below
 * last — judged on mark it would pass and then fire the moment it's placed.
 */
describe('PerpProtectionSetPane: direction check per trigger track (#1628)', () => {
  function renderWithLast(prefill: ReturnType<typeof newRule>) {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    client.setQueryData(['exchange-accounts'], []);
    client.setQueryData(['perp-instrument', 'okx', SYMBOL, false], {
      tickSize: '0.1',
      lotSize: '0.001',
      minSize: '0.001',
    });
    client.setQueryData(['perp-leverage', 'okx', ACC, SYMBOL, 'cross'], {
      planReduceOnlySupported: true,
    });
    client.setQueryData(['activity', 'trigger-orders', 'perp'], {
      exchangeSide: [] as PerpPlanOrder[],
      platformSide: [] as ConditionalOrderView[],
    });
    // The market snapshot the pane reads its track prices from
    client.setQueryData(['perps-market', 'okx', 'demo', SYMBOL], {
      ticker: { last: '67000', markPrice: '66000', bid: '0', ask: '0' },
    });
    const p = {
      ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
      side: 'long',
      quantity: '0.01',
      entryPrice: '65000',
      markPrice: '66000',
      unrealizedPnl: '0',
      marginMode: 'cross',
      leverage: 10,
      simulated: true,
      accountId: ACC,
      tpsl: [],
      planTpsl: [],
      platformTpsl: [],
    } as unknown as PerpPanelPosition;
    const r = render(
      <QueryClientProvider client={client}>
        <PerpProtectionSetPane
          position={p}
          exchange='okx'
          tick='0.1'
          onClose={() => undefined}
          prefill={prefill}
        />
      </QueryClientProvider>,
    );
    return within(r.container as HTMLElement);
  }
  const wrongSide = (q: ReturnType<typeof within>) =>
    q.queryAllByText(
      new RegExp(
        t('tpsl-leg-must-dir-ref-v1-would', {
          leg: t('perp-take-profit'),
          dir: t('tpsl-above'),
          ref: '.+',
          v1: '.+',
        }).replace(/[()]/g, '.'),
      ),
    );

  test('new TP (last by default) between mark and last: flagged on last', async () => {
    const tp = newRule('tp', 'fixed', { trigger: '66500', qty: '0.01' });
    expect(tp.src).toBe('last');
    const q = renderWithLast(tp);
    await waitFor(() => expect(wrongSide(q).length).toBe(1));
  });

  test('the same TP switched to mark is fine (above mark)', async () => {
    const tp = newRule('tp', 'fixed', {
      src: 'mark',
      trigger: '66500',
      qty: '0.01',
    });
    const q = renderWithLast(tp);
    await waitFor(() =>
      expect(q.getAllByText(/66,500/).length).toBeGreaterThan(0),
    );
    expect(wrongSide(q).length).toBe(0);
  });
});
