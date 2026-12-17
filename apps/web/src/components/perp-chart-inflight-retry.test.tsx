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
import { act, render, within } from '@testing-library/react';
import { toast } from 'react-toastify';
import { setupDom } from '../test/dom';

// Same as perp-chart-tpsl-cancel.test.tsx: under AUTH_ENABLED, apiFetch
// fetches a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { t } = await import('@/i18n');
const { newInflightIdempotencyKey, useSetPerpInflightProtection } =
  await import('@/lib/perp-orders');
const { InflightUnknownToast } = await import('./perp-chart-inflight-tpsl');
type Submit = import('@/lib/perp-orders').InflightProtectionSubmit;

/**
 * #1674: an in-flight protection submission whose answer is lost is **not**
 * re-sent by itself (trading mutations never are). The hook hands the request
 * — key included — to `onOutcomeUnknown`; only the user's "retry" sends it
 * again, the same body with the same key, and the server's stored receipt
 * ends it as the success it was. Real mutation; only the network is stubbed.
 */

const realFetch = globalThis.fetch;
setupDom();

const puts: { idempotencyKey: string }[] = [];
let answers: (() => Response)[] = [];
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const receipt = { ok: true, targetCarrier: 'platform', items: [] };

beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/perps/orders/protection')) {
        puts.push(JSON.parse(String(init?.body)));
        const next = answers.shift();
        if (!next) throw new Error('unexpected request');
        return next();
      }
      if (url.endsWith('/exchange-accounts')) return json(200, []);
      return json(200, {});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterEach(() => {
  puts.length = 0;
  answers = [];
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function mount() {
  const unknown: Submit[] = [];
  let mutation: ReturnType<typeof useSetPerpInflightProtection> | undefined;
  function Harness() {
    mutation = useSetPerpInflightProtection({
      onOutcomeUnknown: (req) => unknown.push(req),
    });
    return null;
  }
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  return {
    unknown,
    send: (req: Submit) =>
      (mutation as NonNullable<typeof mutation>).mutateAsync(req),
  };
}

const request = (): Submit => ({
  exchange: 'okx',
  accountId: '00000000-0000-4000-8000-000000001674',
  symbol: 'ETH-USDT-PERP',
  source: { type: 'order', orderId: '1674' },
  legs: [],
  breakeven: false,
  idempotencyKey: newInflightIdempotencyKey(),
});

const settle = (ms: number) =>
  act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe('in-flight protection set: lost answer → user retry with the same key', () => {
  test('nothing is re-sent by itself; the retry button sends the same body and key, the receipt is a success', async () => {
    const success = spyOn(toast, 'success');
    const warning = spyOn(toast, 'warning');
    try {
      const h = mount();
      const req = request();
      answers = [
        () => {
          throw new TypeError('Failed to fetch');
        },
        () => json(200, receipt),
      ];
      await act(async () => {
        await h.send(req).catch(() => {});
      });
      // Longer than the 1s the removed auto re-send waited first
      await settle(1300);
      expect(puts).toHaveLength(1);
      expect(h.unknown).toHaveLength(1);
      expect(h.unknown[0]).toEqual(req);
      expect(success).not.toHaveBeenCalled();
      // The hook leaves the outcome-unknown toast to the handler
      expect(warning).not.toHaveBeenCalled();

      // The host's toast: only the press sends it again
      let resent: Promise<unknown> | undefined;
      const toastView = render(
        <InflightUnknownToast
          onRetry={() => {
            resent = h.send(h.unknown[0] as Submit);
          }}
        />,
      );
      await act(async () => {
        within(toastView.container)
          .getByRole('button', { name: t('perp-inflight-retry') })
          .click();
        await resent;
      });
      expect(puts).toHaveLength(2);
      expect(puts[1]).toEqual(puts[0] as { idempotencyKey: string });
      expect(puts[1]?.idempotencyKey).toBe(req.idempotencyKey);
      expect(success).toHaveBeenCalledWith(t('perp-inflight-updated'));
    } finally {
      success.mockRestore();
      warning.mockRestore();
    }
  });

  test('a retry that meets our own first run still holding the lock is still "unknown", not an error', async () => {
    const error = spyOn(toast, 'error');
    try {
      const h = mount();
      const req = request();
      answers = [
        () => json(504, {}),
        () => json(409, { error: 'amend_in_progress' }),
        () => json(200, receipt),
      ];
      await act(async () => {
        await h.send(req).catch(() => {});
      });
      await act(async () => {
        await h.send(req).catch(() => {});
      });
      expect(h.unknown.map((r) => r.idempotencyKey)).toEqual([
        req.idempotencyKey,
        req.idempotencyKey,
      ]);
      expect(error).not.toHaveBeenCalled();
      await act(async () => {
        await h.send(req);
      });
      expect(puts).toHaveLength(3);
      expect(new Set(puts.map((p) => p.idempotencyKey)).size).toBe(1);
    } finally {
      error.mockRestore();
    }
  });

  test('settled answers do not offer a retry: stale, a first-hand amend_in_progress', async () => {
    const warning = spyOn(toast, 'warning');
    const error = spyOn(toast, 'error');
    try {
      const h = mount();
      answers = [
        () => json(409, { error: 'protection_stale', stale: [], gone: [] }),
        () => json(409, { error: 'amend_in_progress' }),
      ];
      await act(async () => {
        await h.send(request()).catch(() => {});
      });
      await act(async () => {
        await h.send(request()).catch(() => {});
      });
      expect(h.unknown).toHaveLength(0);
      expect(puts).toHaveLength(2);
      expect(warning).toHaveBeenCalledWith(t('perp-inflight-stale'));
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
      error.mockRestore();
    }
  });
});
