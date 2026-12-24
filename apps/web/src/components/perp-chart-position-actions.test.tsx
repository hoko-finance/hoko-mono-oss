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
import type { PerpPanelPosition } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, within } from '@testing-library/react';
import { toast } from 'react-toastify';
import { setupDom } from '../test/dom';

// Under AUTH_ENABLED (true locally when bun test reads VITE_PRIVY_APP_ID
// from the root .env), apiFetch fetches a token first (lib/privy-token);
// without a Privy bridge it waits forever and the request never goes out.
// Provide a ready token like tests/web-trace-id does: both branches then
// reach the fetch stub below, regardless of who imported auth.ts first in
// the run
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

// The position panel pulls in lib/telemetry, which reads constants injected
// by Vite define at module evaluation; under bun we provide them. Run alone
// this file used to throw `__POSTHOG_TOKEN__ is not defined` and only passed
// in the full run, where another file had set them first. Same values as
// perp-account-mode-gate.test.tsx / tests/web-exception-scrub.test.ts (one
// shared module registry: whoever evaluates first pins them), reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { useChartPositionActions } = await import(
  './perp-chart-position-actions'
);
const { t } = await import('@/i18n');

/**
 * Confirm-free close-all from the chart entry line × (#1080): when the
 * position disappears from the list before the response (private WS pushes
 * first, list refreshes first), the host must not stay stuck on that
 * position — previously `confirming` waited for the mutate-level callback
 * to clear it, the callback was lost once the component unmounted, and when
 * the next position with the same side and margin mode appeared, another
 * market close-all was sent on the spot.
 */

/**
 * The real fetch must be saved at module evaluation, **before**
 * `setupDom()` installs happy-dom. Grabbed in beforeAll, it would be
 * happy-dom's window fetch: this file's afterAll runs after setupDom's
 * teardown and would write that closed window's fetch back to the global,
 * and every later test in the process using global fetch throws "The window
 * is closed" (on CI for release PR #1078 on 2026-10-16, exchange-adapters
 * went red with 32 failures at once).
 */
const realFetch = globalThis.fetch;

setupDom();

const ACC = '11111111-1111-4111-8111-111111111111';
const SYMBOL = 'BTC-USDT-PERP';

/**
 * Each close / reverse request gets a response whose settle timing the test
 * controls
 */
let closes: {
  /** The request body as sent */
  body: unknown;
  settle: (status: number, body: unknown) => void;
}[] = [];
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (
        !url.includes('/positions/close') &&
        !url.includes('/positions/reverse')
      ) {
        return new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return await new Promise<Response>((resolve) => {
        closes.push({
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          settle: (status, body) =>
            resolve(
              new Response(JSON.stringify(body), {
                status,
                headers: { 'content-type': 'application/json' },
              }),
            ),
        });
      });
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
});
beforeEach(() => {
  closes = [];
  // Turn off the "市价全平" (Market close all) confirmation in settings
  updateConfirmPrefs((d) => withConfirm(d, 'close-all', false));
});

const position = (
  quantity: string,
  side: 'long' | 'short' = 'long',
  breakEvenPrice?: string,
) =>
  ({
    ...(breakEvenPrice ? { breakEvenPrice } : {}),
    ref: { exchange: 'okx', marketType: 'perp', symbol: SYMBOL },
    side,
    quantity,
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
  }) as unknown as PerpPanelPosition;

const ENTRY_KEY = 'entry:65000:long:cross';
const FILLED = {
  orderId: 'o-1',
  quantity: '0.01',
  filledQuantity: '0.01',
  status: 'filled',
};

function mount(initial: readonly PerpPanelPosition[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let actions: ReturnType<typeof useChartPositionActions> | undefined;
  function Harness({ positions }: { positions: readonly PerpPanelPosition[] }) {
    actions = useChartPositionActions({
      exchange: 'okx',
      simulated: true,
      tick: '0.1',
      positions,
      stale: false,
      readOnly: false,
    });
    return <>{actions.dialogs}</>;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Harness positions={initial} />
    </QueryClientProvider>,
  );
  return {
    clickClose: () => act(() => actions?.lineActions.close?.(ENTRY_KEY)),
    clickReverse: () =>
      act(() => actions?.lineActions.button?.(ENTRY_KEY, 'reverse')),
    /** The touch tap menu's "保本全平" (Close all at break-even) */
    tapBreakEven: () =>
      act(() =>
        actions?.lineActions.button?.(
          `entry:65000:${initial[0]?.side}:cross`,
          'break-even',
        ),
      ),
    /** The confirm dialog is portaled to body; null when there's none */
    confirmButton: (label: string) =>
      within(document.body).queryByRole('button', { name: label }),
    setPositions: (positions: readonly PerpPanelPosition[]) =>
      act(() =>
        view.rerender(
          <QueryClientProvider client={client}>
            <Harness positions={positions} />
          </QueryClientProvider>,
        ),
      ),
    unmount: view.unmount,
  };
}

/** Let pending fetch / promise chains run to completion */
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

describe('confirm-free close-all on the chart (#1080)', () => {
  test('position disappears before the response: a new same-side position appearing later does not trigger another close-all', async () => {
    const ui = mount([position('0.01')]);
    await ui.clickClose();
    await flush();
    expect(closes.length).toBe(1);

    // List refreshes first: the position is gone, response still in flight
    await ui.setPositions([]);
    closes[0]?.settle(200, FILLED);
    await flush();

    // User opens another cross position on the same side
    await ui.setPositions([position('0.02')]);
    await flush();
    expect(closes.length).toBe(1);
    ui.unmount();
  });

  test('after a rejection the line is not stuck at "Closing": the component has unmounted, × can still be clicked to retry', async () => {
    const ui = mount([position('0.01')]);
    await ui.clickClose();
    await flush();
    expect(closes.length).toBe(1);
    closes[0]?.settle(400, { error: 'exchange_rejected' });
    await flush();

    await ui.clickClose();
    await flush();
    expect(closes.length).toBe(2);
    ui.unmount();
  });
});

/**
 * After confirm is clicked in the dialog and the request is still in
 * flight, the private WS refreshes the list first (position gone after
 * close-all, side flipped after reverse): that is the result of the user's
 * own action and must not prompt "可能已平仓或被强平" (May have been closed
 * or liquidated) (#1084).
 */
describe('close-all / reverse after confirmation on the chart (#1084)', () => {
  // A fresh spy per test, restored even on failure: otherwise the previous
  // test's call count carries into the next
  let info: ReturnType<typeof spyOn<typeof toast, 'info'>>;
  beforeEach(() => {
    updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
    info = spyOn(toast, 'info');
  });
  afterEach(() => {
    info.mockRestore();
  });

  const confirmAndRace = async (
    mode: 'closeAll' | 'reverse',
    after: readonly PerpPanelPosition[],
  ) => {
    const label = t(
      mode === 'reverse' ? 'perp-reverse-confirm' : 'perp-close-all-market',
    );
    const ui = mount([position('0.01')]);
    await (mode === 'reverse' ? ui.clickReverse() : ui.clickClose());
    const button = ui.confirmButton(label);
    expect(button).not.toBeNull();
    await act(() => {
      if (button) fireEvent.click(button);
    });
    await flush();
    expect(closes.length).toBe(1);

    // Response still in flight, list refreshes first
    await ui.setPositions(after);
    await flush();
    expect(info).not.toHaveBeenCalled();
    expect(ui.confirmButton(label)).toBeNull();

    closes[0]?.settle(200, FILLED);
    await flush();
    // Later a position with the same identity appears: the dialog doesn't
    // pop up again
    await ui.setPositions([position('0.02')]);
    await flush();
    expect(ui.confirmButton(label)).toBeNull();
    expect(info).not.toHaveBeenCalled();
    ui.unmount();
  };

  test('close-all: position disappears before the response, just closes the dialog without a toast', () =>
    confirmAndRace('closeAll', []));

  test('reverse: side flips before the response, just closes the dialog without a toast', () =>
    confirmAndRace('reverse', [position('0.01', 'short')]));

  test('position gone before confirming: closes the dialog and shows a toast as before', async () => {
    const ui = mount([position('0.01')]);
    await ui.clickClose();
    expect(ui.confirmButton(t('perp-close-all-market'))).not.toBeNull();
    await ui.setPositions([]);
    await flush();
    expect(ui.confirmButton(t('perp-close-all-market'))).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(closes.length).toBe(0);
    ui.unmount();
  });
});

/**
 * "保本全平" (Close all at break-even) beside "市价全平" in the × confirm
 * dialog: a reduce-only limit for the whole position at the exchange's
 * break-even, snapped to tick on the no-loss side (long up)
 */
describe('break-even close-all from the chart confirm dialog', () => {
  beforeEach(() => {
    updateConfirmPrefs((d) => withConfirm(d, 'close-all', true));
  });

  test('sends a limit at the break-even rounded up, whole position', async () => {
    const ui = mount([position('0.01', 'long', '65500.43')]);
    await ui.clickClose();
    expect(ui.confirmButton(t('perp-close-all-market'))).not.toBeNull();
    const be = ui.confirmButton(t('perp-close-all-break-even'));
    expect(be).not.toBeNull();
    await act(() => {
      if (be) fireEvent.click(be);
    });
    await flush();
    expect(closes.length).toBe(1);
    const body = closes[0]?.body as Record<string, unknown>;
    expect(body.execution).toBe('limit');
    expect(body.price).toBe('65500.5');
    expect(body.positionSide).toBe('long');
    // Whole position: the server takes the size from the live position
    expect(body.quantity).toBeUndefined();
    closes[0]?.settle(200, FILLED);
    await flush();
    ui.unmount();
  });

  test('no break-even from the exchange: the button is there but disabled', async () => {
    const ui = mount([position('0.01')]);
    await ui.clickClose();
    const be = ui.confirmButton(t('perp-close-all-break-even'));
    expect((be as HTMLButtonElement | null)?.disabled).toBe(true);
    ui.unmount();
  });
});

/**
 * "保本全平" picked straight from the touch tap menu: its own confirm dialog,
 * without the market close button
 */
describe('break-even close-all from the touch tap menu', () => {
  test('confirms even with the "市价全平" confirmation off, then sends the break-even limit', async () => {
    // The top-level beforeEach turned the close-all confirmation off
    const ui = mount([position('0.01', 'short', '65500.43')]);
    await ui.tapBreakEven();
    await flush();
    expect(closes.length).toBe(0);
    expect(ui.confirmButton(t('perp-close-all-market'))).toBeNull();
    expect(
      within(document.body).queryByText(
        t('perp-close-whole-position-break-even'),
      ),
    ).not.toBeNull();
    // Short in loss (mark 66000 above break-even): it rests, and says so
    expect(
      within(document.body).queryByText(
        t('perp-close-all-break-even-rest', { v0: '65,500.4' }),
      ),
    ).not.toBeNull();

    const be = ui.confirmButton(t('perp-close-all-break-even'));
    await act(() => {
      if (be) fireEvent.click(be);
    });
    await flush();
    expect(closes.length).toBe(1);
    const body = closes[0]?.body as Record<string, unknown>;
    expect(body.execution).toBe('limit');
    // A short buys back: rounded down to the tick
    expect(body.price).toBe('65500.4');
    expect(body.positionSide).toBe('short');
    expect(body.quantity).toBeUndefined();

    closes[0]?.settle(200, FILLED);
    await flush();
    expect(ui.confirmButton(t('perp-close-all-break-even'))).toBeNull();
    ui.unmount();
  });
});
