import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { PerpMaxOpenInfo, PerpMaxOpenRequest } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { setupDom } from '../test/dom';
import { maxOpenAtPrice, planMaxOpen } from './perp-max-open';

/**
 * While editing the limit price, the max openable size must not reuse the
 * old price's answer as is (#466).
 *
 * Old price 60,000 → new price 90,000: until the new answer arrives the panel
 * only has the size for 60,000; clicking 100% with it as is gives 1.5x too
 * much, and #460's "保证金不足" (insufficient margin) comes right back. Buy
 * and sell follow **the same rule** (raising shrinks, lowering keeps); the
 * sell side is not "raising reuses as is" as the Issue wrote — a limit sell
 * above market likewise has size ∝ 1/price.
 */

/**
 * `api.ts`'s fetch wrapper fetches the Privy token (lib/privy-token) when
 * `AUTH_ENABLED` is true, and there's no Privy bridge here, so fetching the
 * token would wait forever. Same shape as activity-sync.test.ts /
 * tests/web-trace-id.test.ts (a module can have only one mock, and the whole
 * bun test run shares one module registry); don't change it to another shape.
 */
mock.module('./privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
// The mock must be evaluated before perp-orders (→ api → auth), hence the
// dynamic import
const { usePerpMaxOpen } = await import('./perp-orders');

setupDom();

describe('maxOpenAtPrice', () => {
  const INFO: PerpMaxOpenInfo = { buy: '3', sell: '6' };

  test('price raised: both sides scale by old price/new price', () => {
    const r = maxOpenAtPrice(INFO, '60000', '90000');
    expect(Number(r.buy)).toBeCloseTo(2, 12);
    expect(Number(r.sell)).toBeCloseTo(4, 12);
  });

  test('price lowered or unchanged: reused as is (the conservative side)', () => {
    expect(maxOpenAtPrice(INFO, '90000', '60000')).toEqual(INFO);
    expect(maxOpenAtPrice(INFO, '60000', '60000')).toEqual(INFO);
  });

  test('only one side given: the missing side stays missing, nothing made up', () => {
    expect(maxOpenAtPrice({ sell: '6' }, '60000', '90000')).toEqual({
      sell: '4',
    });
  });

  test('answer asked at market (from absent): returned as is, behavior unchanged', () => {
    expect(maxOpenAtPrice(INFO, undefined, '90000')).toBe(INFO);
    expect(maxOpenAtPrice(INFO, undefined, undefined)).toBe(INFO);
  });

  test('a limit answer paired with market / an empty price field: both sides cleared, the panel falls back to the local estimate', () => {
    expect(maxOpenAtPrice(INFO, '60000', undefined)).toEqual({});
    expect(maxOpenAtPrice(INFO, '60000', '')).toEqual({});
    expect(maxOpenAtPrice(INFO, '60000', '0')).toEqual({});
  });
});

/**
 * Plan orders (#483): the answer is asked at the market price, but 100% ties
 * up margin at the trigger price. With market 60,000 and a buy trigger at
 * 72,000, reusing it as is gives 1.2x too much and the child order is
 * rejected the moment it triggers.
 */
describe('planMaxOpen', () => {
  const INFO: PerpMaxOpenInfo = { buy: '3', sell: '6' };

  test('anchor above market: both sides scale by market/anchor', () => {
    const r = planMaxOpen(INFO, 60000, 72000);
    expect(Number(r.buy)).toBeCloseTo(2.5, 12);
    expect(Number(r.sell)).toBeCloseTo(5, 12);
  });

  test('anchor at or below market: reused as is (the market answer is the smaller side)', () => {
    expect(planMaxOpen(INFO, 60000, 50000)).toBe(INFO);
    expect(planMaxOpen(INFO, 60000, 60000)).toBe(INFO);
  });

  test('market price not yet read: returned as is, never divides by 0', () => {
    expect(planMaxOpen(INFO, 0, 72000)).toBe(INFO);
    expect(planMaxOpen(INFO, Number.NaN, 72000)).toBe(INFO);
  });

  test('anchor absent (plan order trigger price not entered yet): both sides cleared, the panel falls back to the local estimate', () => {
    expect(planMaxOpen(INFO, 60000, 0)).toEqual({});
  });
});

/**
 * The hook layer: the conversion is really wired into placeholderData (the
 * request round-trip window) and select (the debounce window). Testing only
 * the pure function can't catch "which number the hook feeds it" — before the
 * change the hook returned the old price's size as is, and this group goes
 * red.
 */
describe('usePerpMaxOpen while the limit price is being changed', () => {
  const realFetch = globalThis.fetch;
  /**
   * Answers by the px in the request; the 90000 shot never answers, simulating
   * the round-trip window
   */
  const answers: Record<string, PerpMaxOpenInfo> = {
    '60000': { buy: '3', sell: '6' },
  };

  beforeEach(() => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const answer = answers[url.searchParams.get('price') ?? ''];
      if (answer === undefined) return new Promise<Response>(() => {});
      return new Response(JSON.stringify(answer), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const req = (price: string): PerpMaxOpenRequest => ({
    exchange: 'okx',
    symbol: 'BTC-USDT',
    marginMode: 'cross',
    orderType: 'limit',
    price,
    longLeverage: 10,
    shortLeverage: 10,
  });

  function setup(initial: { req: PerpMaxOpenRequest; live?: string }) {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return renderHook(
      (p: { req: PerpMaxOpenRequest; live?: string }) =>
        usePerpMaxOpen(p.req, p.live),
      { wrapper, initialProps: initial },
    );
  }

  test('until the answer for the new price arrives (placeholder), the qty for the old price is scaled by price', async () => {
    const h = setup({ req: req('60000') });
    await waitFor(() => expect(h.result.current.data?.buy).toBe('3'));
    h.rerender({ req: req('90000') });
    expect(h.result.current.isPlaceholderData).toBe(true);
    expect(Number(h.result.current.data?.buy)).toBeCloseTo(2, 12);
    expect(Number(h.result.current.data?.sell)).toBeCloseTo(4, 12);
  });

  test('debounce window (queryKey still on the old price, price field already new) scales by price too', async () => {
    const h = setup({ req: req('60000'), live: '60000' });
    await waitFor(() => expect(h.result.current.data?.buy).toBe('3'));
    h.rerender({ req: req('60000'), live: '90000' });
    expect(Number(h.result.current.data?.buy)).toBeCloseTo(2, 12);
    expect(Number(h.result.current.data?.sell)).toBeCloseTo(4, 12);
    // Lowering is the conservative direction; reuse as is
    h.rerender({ req: req('60000'), live: '50000' });
    expect(h.result.current.data).toEqual({ buy: '3', sell: '6' });
  });
});
