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
import type { PerpPanelPosition } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor, within } from '@testing-library/react';
import { toast } from 'react-toastify';
import { setupDom } from '../test/dom';

// Same as perp-chart-position-actions.test.tsx: under AUTH_ENABLED,
// apiFetch fetches a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { t } = await import('@/i18n');
const { useChartTpslCancel } = await import('./perp-chart-tpsl-cancel');
type PriceLevel = import('@/lib/chart-overlays').PriceLevel;

/**
 * #1429: after an accepted × cancel on a chart TP/SL line, the success toast
 * says what the touched side has left uncovered — on both paths, the
 * confirm-free direct cancel and the confirm dialog. Real host and real
 * mutation; only the network is stubbed (trigger-order details are empty:
 * the position only has exchange legs, which seed from the row itself).
 */

const realFetch = globalThis.fetch;

setupDom();

const puts: unknown[] = [];
beforeAll(() => {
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
        puts.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return json({ ok: true, targetCarrier: 'platform', items: [] });
      }
      // The submit resolves the trade account from the bound-account list
      if (url.endsWith('/exchange-accounts')) return json([]);
      return json({});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterEach(() => {
  puts.length = 0;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
});

const leg = (
  orderId: string,
  side: 'takeProfit' | 'stopLoss',
  triggerPrice: string,
  quantity?: string,
) => ({
  leg: side,
  orderId,
  triggerPrice,
  source: 'mark',
  execution: 'market',
  ...(quantity ? { quantity } : {}),
});

/** OKX long 0.01: two TP tiers of 0.005 each, one whole-position SL */
const POSITION = {
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'long',
  quantity: '0.01',
  entryPrice: '65000',
  markPrice: '66000',
  unrealizedPnl: '0',
  marginMode: 'cross',
  leverage: 10,
  simulated: true,
  accountId: '11111111-1111-4111-8111-111111111111',
  tpsl: [
    leg('o-tp1', 'takeProfit', '70000', '0.005'),
    leg('o-tp2', 'takeProfit', '72000', '0.005'),
    leg('o-sl', 'stopLoss', '60000'),
  ],
  planTpsl: [],
  platformTpsl: [],
} as unknown as PerpPanelPosition;

const level = (
  key: string,
  kind: 'tp' | 'sl',
  price: number,
  id: string,
): PriceLevel => ({
  key,
  kind,
  price,
  tone: kind === 'tp' ? 'up' : 'down',
  label: kind === 'tp' ? 'TP' : 'SL',
  who: 'long:cross',
  leg: { carrier: 'exchange', id, side: kind },
});
const TP1 = level('tp:o-tp1:70000:long:cross', 'tp', 70000, 'o-tp1');
const SL = level('sl:o-sl:60000:long:cross', 'sl', 60000, 'o-sl');

function mountHost() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, networkMode: 'always' },
      mutations: { retry: false, networkMode: 'always' },
    },
  });
  let host: ReturnType<typeof useChartTpslCancel> | undefined;
  function Harness() {
    host = useChartTpslCancel({
      exchange: 'okx',
      tick: '0.1',
      positions: [POSITION],
      protection: [
        TP1,
        level('tp:o-tp2:72000:long:cross', 'tp', 72000, 'o-tp2'),
        SL,
      ],
      stale: false,
      readOnly: false,
    });
    return <>{host.dialogs}</>;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  return { view, host: () => host };
}

describe('× cancel success toast carries the uncovered share', () => {
  test('confirm-free direct cancel of one 50% TP tier', async () => {
    updateConfirmPrefs((d) => withConfirm(d, 'cancel-take-profit', false));
    const success = spyOn(toast, 'success');
    try {
      const { host } = mountHost();
      act(() => {
        host()?.close(TP1.key);
      });
      await waitFor(() => expect(success).toHaveBeenCalled());
      // Let the host close the cancel (onClose after the request answers)
      // before teardown, or React's scheduled work outlives the DOM
      await waitFor(() => expect(host()?.dialogs).toBeNull());
      expect(puts).toHaveLength(1);
      expect(success.mock.calls[0]?.[0]).toBe(
        `${t('perp-protection-updated')}${t('perp-chart-tpsl-note-sep')}${t(
          'perp-chart-tpsl-left-unprotected-tp',
          { pct: '50%' },
        )}`,
      );
    } finally {
      success.mockRestore();
    }
  });

  test('confirm dialog: canceling the only SL says the position has none left', async () => {
    const success = spyOn(toast, 'success');
    try {
      const { view, host } = mountHost();
      act(() => {
        host()?.close(SL.key);
      });
      const button = await waitFor(() => {
        const b = within(view.container.ownerDocument.body).getByRole(
          'button',
          { name: t('perp-chart-tpsl-cancel') },
        ) as HTMLButtonElement;
        expect(b.disabled).toBe(false);
        return b;
      });
      act(() => {
        button.click();
      });
      await waitFor(() => expect(success).toHaveBeenCalled());
      // Let the host close the cancel (onClose after the request answers)
      // before teardown, or React's scheduled work outlives the DOM
      await waitFor(() => expect(host()?.dialogs).toBeNull());
      expect(success.mock.calls[0]?.[0]).toBe(
        `${t('perp-protection-updated')}${t('perp-chart-tpsl-note-sep')}${t(
          'perp-chart-tpsl-left-no-sl',
        )}`,
      );
    } finally {
      success.mockRestore();
    }
  });
});
