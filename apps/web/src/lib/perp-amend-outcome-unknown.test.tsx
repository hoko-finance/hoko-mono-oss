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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'react-toastify';
import { setupDom } from '../test/dom';

// With AUTH_ENABLED apiFetch first gets a Privy token, and without a Privy
// bridge it waits forever (same as perp-price-band-reject.test.tsx)
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const {
  amendGroupOutcomeLine,
  isAmendOutcomeUnknown,
  perpRejectText,
  protectionRejectText,
  useAmendPerpPlanOrder,
  useAmendPerpPlanOrderGroup,
  useAmendPerpPositionTpsl,
  useSetPerpProtection,
} = await import('./perp-orders');
const { t } = await import('@/i18n');

setupDom();

/**
 * 2026-11-13, Bitget paper trading: a plan order amend timed out at the
 * exchange (api 502), the row dialog said "1 条没改上" and the toast "请稍后
 * 重试" — while the exchange had already moved the trigger to 96000. The api
 * now marks such 502s `ackUnknown: true`; these pin the frontend half:
 * unknown is its own outcome (warning, "refreshed, check it", a list
 * refresh), never counted as "not updated".
 */

/** What api answers when the amend call itself timed out */
let reply: { status: number; body: Record<string, unknown> } = {
  status: 502,
  body: { error: 'exchange upstream error', ackUnknown: true },
};
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async () =>
      new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'content-type': 'application/json' },
      }),
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  // bun runs every file in one process: a spy left on the shared toast
  // object would swallow other files' toasts
  warn.mockRestore();
  err.mockRestore();
  ok.mockRestore();
});

const warn = spyOn(toast, 'warning');
const err = spyOn(toast, 'error');
const ok = spyOn(toast, 'success');
afterEach(() => {
  warn.mockClear();
  err.mockClear();
  ok.mockClear();
  reply = {
    status: 502,
    body: { error: 'exchange upstream error', ackUnknown: true },
  };
});

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const planReq = (planOrderId: string) => ({
  exchange: 'bitget' as const,
  accountId: ACCOUNT,
  symbol: 'BTC-USDT-PERP',
  planOrderId,
  triggerPrice: '96000',
});

function harness<T>(hook: () => T) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const refresh = spyOn(client, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const r = renderHook(hook, { wrapper });
  return {
    result: r.result,
    refresh,
    done: async () => {
      // onError / onSuccess schedule React work; drain it while the DOM is
      // still installed (setupDom removes it in afterAll)
      await act(async () => {
        await new Promise((res) => setTimeout(res, 0));
      });
      r.unmount();
      client.clear();
    },
  };
}

describe('amend outcome unknown (api 502 + ackUnknown)', () => {
  test('group amend: counted as unknown, not failed; one warning; lists refreshed', async () => {
    const h = harness(() => useAmendPerpPlanOrderGroup());
    let out: { done: number; failed: string[]; unknown: string[] } | undefined;
    await act(async () => {
      out = await h.result.current.mutateAsync([planReq('P1')]);
    });
    expect(out).toEqual({ done: 0, failed: [], unknown: ['P1'] });
    expect(err).not.toHaveBeenCalled();
    expect(ok).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(
      t('tpsl-legs-outcome-unknown-refreshed', { unknown: 1 }),
    );
    expect(h.refresh).toHaveBeenCalledWith({ queryKey: ['activity'] });
    await h.done();
  });

  test('group amend: a definite reject still counts as failed with its own toast', async () => {
    reply = { status: 422, body: { error: 'order_gone' } };
    const h = harness(() => useAmendPerpPlanOrderGroup());
    let out: { failed: string[]; unknown: string[] } | undefined;
    await act(async () => {
      out = await h.result.current.mutateAsync([planReq('P1')]);
    });
    expect(out?.failed).toEqual(['P1']);
    expect(out?.unknown).toEqual([]);
    expect(err).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    await h.done();
  });

  test('group amend: a plain 502 without the flag is still a failure', async () => {
    reply = { status: 502, body: { error: 'exchange upstream error' } };
    const h = harness(() => useAmendPerpPlanOrderGroup());
    let out: { failed: string[]; unknown: string[] } | undefined;
    await act(async () => {
      out = await h.result.current.mutateAsync([planReq('P1')]);
    });
    expect(out?.failed).toEqual(['P1']);
    expect(out?.unknown).toEqual([]);
    await h.done();
  });

  test('single plan order amend: warning with the "refreshed, check it" copy, lists refreshed', async () => {
    const h = harness(() => useAmendPerpPlanOrder());
    let caught: unknown;
    await act(async () => {
      await h.result.current.mutateAsync(planReq('P1')).catch((e: unknown) => {
        caught = e;
      });
    });
    expect(isAmendOutcomeUnknown(caught)).toBe(true);
    expect(err).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]).toBe(
      t('perp-amend-outcome-unknown-refreshed'),
    );
    expect(h.refresh).toHaveBeenCalledWith({ queryKey: ['activity'] });
    await h.done();
  });

  test('exchange TP/SL order amend: same treatment', async () => {
    const h = harness(() => useAmendPerpPositionTpsl());
    let caught: unknown;
    await act(async () => {
      await h.result.current
        .mutateAsync({
          exchange: 'okx',
          accountId: ACCOUNT,
          symbol: 'BTC-USDT-PERP',
          orderId: 'A1',
          takeProfitTriggerPrice: '75000',
        })
        .catch((e: unknown) => {
          caught = e;
        });
    });
    expect(isAmendOutcomeUnknown(caught)).toBe(true);
    expect(err).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]).toBe(
      t('perp-amend-outcome-unknown-refreshed'),
    );
    expect(h.refresh).toHaveBeenCalled();
    await h.done();
  });

  /**
   * The protection set answers 200 with per-item acks; a timed-out native
   * amend is an item with `ackUnknown` (#1489: the order tab's row amend
   * goes this way now)
   */
  const setReq = {
    exchange: 'okx' as const,
    accountId: ACCOUNT,
    symbol: 'BTC-USDT-PERP',
    legs: [],
    breakeven: false,
    idempotencyKey: 'ps-test',
  };
  const receipt = (items: Record<string, unknown>[]) => ({
    status: 200,
    body: { ok: false, targetCarrier: 'plan', items },
  });

  test('protection set: only timed-out amends missed → the "check it" warning', async () => {
    reply = receipt([
      { ref: 'a', action: 'amended', ok: false, ackUnknown: true },
    ]);
    const h = harness(() => useSetPerpProtection());
    await act(async () => {
      await h.result.current.mutateAsync(setReq);
    });
    expect(err).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(
      t('tpsl-legs-outcome-unknown-refreshed', { unknown: 1 }),
    );
    expect(h.refresh).toHaveBeenCalledWith({ queryKey: ['activity'] });
    await h.done();
  });

  test("protection set: trigger already crossed → about the user's trigger, not a template's levels", async () => {
    reply = { status: 422, body: { error: 'trigger_price_crossed' } };
    const h = harness(() => useSetPerpProtection());
    await act(async () => {
      await h.result.current.mutateAsync(setReq).catch(() => {});
    });
    expect(err.mock.calls.at(-1)?.[0]).toBe(
      t('perp-protection-trigger-crossed'),
    );
    await h.done();
    // One item of a receipt (editor / row dialog) reads the same; other
    // codes and the template path keep the generic table
    expect(protectionRejectText('trigger_price_crossed', 'okx')).toBe(
      t('perp-protection-trigger-crossed'),
    );
    expect(protectionRejectText('no_position')).toBe(
      perpRejectText('no_position'),
    );
    expect(perpRejectText('trigger_price_crossed')).toBe(
      t('perp-tp-sl-levels-derived-from-lots'),
    );
  });

  test('protection set: a rejection or an unknown placement → the generic partial line', async () => {
    for (const items of [
      [
        { ref: 'a', action: 'amended', ok: false, ackUnknown: true },
        { ref: 'b', action: 'amended', ok: false, error: 'order_gone' },
      ],
      [{ ref: 'a', action: 'placed', ok: false, ackUnknown: true }],
    ]) {
      reply = receipt(items);
      const h = harness(() => useSetPerpProtection());
      await act(async () => {
        await h.result.current.mutateAsync(setReq);
      });
      expect(warn.mock.calls.at(-1)?.[0]).toBe(
        t('perp-protection-partly-updated'),
      );
      await h.done();
    }
  });
});

describe('amendGroupOutcomeLine: the line the dialog stays open with', () => {
  test('all through → close', () => {
    expect(amendGroupOutcomeLine(0, 0)).toBeUndefined();
  });
  test('only unknown → "check it", never "not updated"', () => {
    expect(amendGroupOutcomeLine(0, 1)).toBe(
      t('tpsl-legs-outcome-unknown-refreshed', { unknown: 1 }),
    );
  });
  test('only failed → the existing line', () => {
    expect(amendGroupOutcomeLine(2, 0)).toBe(
      t('tpsl-failed-leg-not-updated-see-message', { failed: 2 }),
    );
  });
  test('both → both counts, without claiming the rest were saved', () => {
    expect(amendGroupOutcomeLine(1, 1)).toBe(
      t('tpsl-legs-not-updated-and-unknown', { failed: 1, unknown: 1 }),
    );
  });
});
