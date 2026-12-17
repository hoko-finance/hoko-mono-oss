import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { setupDom } from '../test/dom';

// With AUTH_ENABLED apiFetch first gets a Privy token, and without a Privy
// bridge it waits forever (same as perp-chart-pick-order.test.tsx)
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { isDeterministicPerpReject, perpRejectText, useAmendPerpOrder } =
  await import('./perp-orders');
const { t } = await import('@/i18n');

setupDom();

const realFetch = globalThis.fetch;
beforeAll(() => {
  // What api answers once the adapter classifies Bitget 25206 as
  // PRICE_OUT_OF_RANGE (InvalidOrderError → 422)
  globalThis.fetch = Object.assign(
    async () =>
      new Response(JSON.stringify({ error: 'PRICE_OUT_OF_RANGE' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      }),
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const PRICE_BAND = t('perp-order-price-outside-exchanges-price-band');
const UNAVAILABLE = t('perp-exchange-temporarily-unavailable-v0-please-try', {
  v0: '',
});

/**
 * #1225: a Bitget price-band reject (25205 / 25206) toasted "exchange
 * temporarily unavailable, retry later" — users waited and retried a price
 * the exchange will never take. The adapter now maps it to
 * PRICE_OUT_OF_RANGE; this pins the other half: that code reads as the price
 * reason, and as a deterministic reject (a new idempotency key is safe —
 * nothing was accepted).
 */
describe('price-band reject copy (#1225)', () => {
  test('PRICE_OUT_OF_RANGE on Bitget reads as the price band, not "unavailable"', () => {
    const text = perpRejectText('PRICE_OUT_OF_RANGE', 'bitget');
    expect(text).toBe(PRICE_BAND);
    expect(text).not.toBe(UNAVAILABLE);
  });

  test('amend (the chart-drag path): 422 PRICE_OUT_OF_RANGE → price-band toast, deterministic reject', async () => {
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result, unmount } = renderHook(() => useAmendPerpOrder(), {
      wrapper,
    });
    let caught: unknown;
    await act(async () => {
      await result.current
        .mutateAsync({
          exchange: 'bitget',
          accountId: '11111111-1111-4111-8111-111111111111',
          symbol: 'BTC-USDT-PERP',
          orderId: '1',
          newPrice: '151089.3',
        })
        .catch((e: unknown) => {
          caught = e;
        });
    });
    expect((caught as Error).message).toBe(PRICE_BAND);
    expect(isDeterministicPerpReject(caught)).toBe(true);
    // onError's invalidate / toast schedule React work; let it drain while
    // the DOM is still installed (setupDom removes it in afterAll)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    unmount();
    client.clear();
  });
});
