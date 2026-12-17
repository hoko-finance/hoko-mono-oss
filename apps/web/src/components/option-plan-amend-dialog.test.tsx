import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { ConditionalOrderView } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { t } from '../i18n';
import { setupDom, typeInto } from '../test/dom';

// Under AUTH_ENABLED, apiFetch fetches a Privy token first (same as
// perp-chart-trading.test.tsx)
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const {
  OptionPlanAmendDialog,
  entryAmendPatch,
  entryDirectionPreview,
  entryRefPrice,
  entrySeedOf,
  isAmendablePlanLeg,
} = await import('./option-plan-amend-dialog');

/**
 * #1454: the option "计划委托" (Plan orders) tab's amend. The dialog only
 * builds the patch; direction, quantity grid and time window are judged by
 * the server (tpsl-domain amend.test.ts). Here: which rows get the button,
 * and that the request carries exactly the fields the user changed.
 */
const calls: { url: string; method: string; body: unknown }[] = [];
const realFetch = globalThis.fetch;
setupDom();
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        calls.push({
          url,
          method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(JSON.stringify({ ok: true, revision: 4 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // The direction preview reads the same ref prices the server derives
      // from; account lists must be arrays (useExchangeSimulated filters them)
      const body = url.includes('/options/ref-prices')
        ? { underlying: '68900', perp: '68950' }
        : url.includes('/exchange-accounts')
          ? []
          : {};
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const ENTRY: ConditionalOrderView = {
  id: '22222222-2222-4222-8222-222222222222',
  exchange: 'okx',
  accountId: '11111111-1111-4111-8111-111111111111',
  simulated: true,
  symbol: 'BTC-USD-261225-100000-C',
  marketType: 'option',
  kind: 'entry',
  status: 'active',
  trigger: { source: 'spot', direction: 'risesTo', price: '100000' },
  quantity: '1',
  entryOrder: { priceOption: 'ask', execution: 'limit' },
  createdAt: 1,
  revision: 3,
} as ConditionalOrderView;

describe('which plan rows offer Amend', () => {
  test('active / pending entry triggers and timed closes with a revision', () => {
    expect(isAmendablePlanLeg(ENTRY)).toBe(true);
    expect(isAmendablePlanLeg({ ...ENTRY, status: 'pending' })).toBe(true);
    expect(
      isAmendablePlanLeg({
        ...ENTRY,
        kind: 'timed_close',
        trigger: undefined,
        triggerAt: 2,
      } as ConditionalOrderView),
    ).toBe(true);
  });

  test('triggered rows, rows without a revision and tp/sl legs do not', () => {
    expect(isAmendablePlanLeg({ ...ENTRY, status: 'triggered' })).toBe(false);
    const { revision: _r, ...noRev } = ENTRY;
    expect(isAmendablePlanLeg(noRev as ConditionalOrderView)).toBe(false);
    expect(isAmendablePlanLeg({ ...ENTRY, kind: 'tp' })).toBe(false);
  });
});

describe('entryAmendPatch', () => {
  const seed = entrySeedOf(ENTRY);

  test('nothing changed → no patch', () => {
    expect(entryAmendPatch(seed, seed, 3)).toBeUndefined();
    // Same number, different spelling is not a change
    expect(
      entryAmendPatch(seed, { ...seed, price: '100000.0' }, 3),
    ).toBeUndefined();
  });

  test('only the changed fields are sent', () => {
    expect(entryAmendPatch(seed, { ...seed, qty: '2.50' }, 3)).toEqual({
      expectedRevision: 3,
      order: { quantity: '2.5' },
    });
    expect(
      entryAmendPatch(seed, { ...seed, price: '98000', mode: 'mark' }, 3),
    ).toEqual({
      expectedRevision: 3,
      triggerPrice: '98000',
      order: { priceOption: 'mark' },
    });
  });

  test('custom price goes out with the custom mode, and alone when only it changed', () => {
    const custom = entrySeedOf({
      ...ENTRY,
      entryOrder: { priceOption: 'custom', customPrice: '0.05' },
    });
    expect(entryAmendPatch(custom, { ...custom, custom: '0.06' }, 3)).toEqual({
      expectedRevision: 3,
      order: { customPrice: '0.06' },
    });
    expect(entryAmendPatch(custom, { ...custom, mode: 'bid' }, 3)).toEqual({
      expectedRevision: 3,
      order: { priceOption: 'bid' },
    });
  });

  test('market-execution orders never send a price mode', () => {
    const mkt = entrySeedOf({
      ...ENTRY,
      entryOrder: { execution: 'taker_limit' },
    });
    expect(mkt.marketExec).toBe(true);
    expect(entryAmendPatch(mkt, { ...mkt, mode: 'bid', qty: '2' }, 3)).toEqual({
      expectedRevision: 3,
      order: { quantity: '2' },
    });
  });
});

describe('live direction preview (same rule as the server)', () => {
  const prices = { underlying: 68900, perp: 68950, perp_mark: 68940 };

  test('reference price follows the trigger source like fetchRefPrices', () => {
    expect(entryRefPrice({ source: 'spot' }, prices)).toBe(68900);
    expect(entryRefPrice({ source: 'underlying' }, prices)).toBe(68900);
    expect(entryRefPrice({ source: 'perp' }, prices)).toBe(68950);
    expect(entryRefPrice({ source: 'perp', basis: 'mark' }, prices)).toBe(
      68940,
    );
    // Premium sources aren't in the ref-prices endpoint: no number, no guess
    expect(entryRefPrice({ source: 'premium' }, prices)).toBeUndefined();
    expect(entryRefPrice({ source: 'spot' }, undefined)).toBeUndefined();
  });

  test('at or above the reference rises, below falls; unknowns give nothing', () => {
    expect(entryDirectionPreview('70000', 68900)).toBe('risesTo');
    expect(entryDirectionPreview('68900', 68900)).toBe('risesTo');
    expect(entryDirectionPreview('60000', 68900)).toBe('fallsTo');
    expect(entryDirectionPreview('', 68900)).toBeUndefined();
    expect(entryDirectionPreview('60000', undefined)).toBeUndefined();
  });
});

describe('entry amend dialog', () => {
  test('seeds from the row and PATCHes the changed fields with the revision it opened with', async () => {
    calls.length = 0;
    let closed = 0;
    const client = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <OptionPlanAmendDialog leg={ENTRY} onClose={() => closed++} />
      </QueryClientProvider>,
    );
    // ModalSheet portals to body
    const body = within(document.body);
    const price = body.getByLabelText(
      t('positions-trigger-price'),
    ) as HTMLInputElement;
    const qty = body.getByLabelText(
      t('option-plan-amend-quantity-contracts'),
    ) as HTMLInputElement;
    expect(price.value).toBe('100000');
    expect(qty.value).toBe('1');

    // Re-queried each time: DisabledHint wraps the button only while there
    // is a reason, so the element is replaced when the reason goes away
    const save = () =>
      body
        .getByText(t('tpsl-save-changes'))
        .closest('button') as HTMLButtonElement;
    // Nothing changed yet
    expect(save().disabled).toBe(true);

    typeInto(price, '60000');
    typeInto(qty, '3');
    // Before saving, the user already sees the level turning into a pullback
    await waitFor(() =>
      expect(
        body.getByText(
          t('option-plan-amend-fires-falling', {
            ref: '68900',
            price: '60000',
          }),
        ),
      ).toBeDefined(),
    );
    expect(save().disabled).toBe(false);
    fireEvent.click(save());

    await waitFor(() => expect(closed).toBe(1));
    // Success also kicks the activity sync (a POST); only the amend matters
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toContain(`/positions/trigger-orders/${ENTRY.id}`);
    expect(patches[0]?.body).toEqual({
      expectedRevision: 3,
      triggerPrice: '60000',
      order: { quantity: '3' },
    });
    expect(container).toBeDefined();
  });
});
