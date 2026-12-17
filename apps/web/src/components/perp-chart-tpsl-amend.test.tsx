import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { PerpPanelPosition } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import type { ReactElement } from 'react';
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
const { useChartTpslAmend } = await import('./perp-chart-tpsl-amend');
const { PerpPositionTpslDialog } = await import(
  './tpsl/perp-position-tpsl-dialog'
);
type PriceLevel = import('@/lib/chart-overlays').PriceLevel;

/**
 * Dragging an existing TP/SL line to reprice (#1049) is governed by trade
 * settings › confirmations "拖线改单（委托 / 止盈止损）" (Drag to amend
 * (orders / TP/SL)) (`drag-amend`): on = releasing opens the protection-set
 * editor; off = the same request is submitted directly (`ChartTpslAmend`).
 * Only checks which component the host returns after release, without
 * rendering it (the direct-submit branch would actually read the protection
 * set and send requests).
 */

/**
 * Real fetch saved before setupDom (see perp-chart-position-actions.test.tsx
 * for why)
 */
const realFetch = globalThis.fetch;

setupDom();

beforeAll(() => {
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
  updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS);
});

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
  tpsl: [],
  planTpsl: [],
  platformTpsl: [],
} as unknown as PerpPanelPosition;

const TP_KEY = 'tp:70000:long:cross';
const TP_LEVEL: PriceLevel = {
  key: TP_KEY,
  kind: 'tp',
  price: 70000,
  tone: 'up',
  label: '',
  who: 'long:cross',
  leg: { carrier: 'exchange', id: 'o-1', side: 'tp' },
};

/**
 * Dialog element the host returns after release (TP dragged to 71000, still
 * above the mark price)
 */
function dialogAfterDrop(): ReactElement | null {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let host: ReturnType<typeof useChartTpslAmend> | undefined;
  function Harness() {
    host = useChartTpslAmend({
      exchange: 'okx',
      symbol: 'BTC-USDT-PERP',
      tick: '0.1',
      positions: [POSITION],
      protection: [TP_LEVEL],
      stale: false,
      readOnly: false,
    });
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  act(() => {
    host?.drag.start(TP_KEY);
  });
  act(() => {
    host?.drag.end(TP_KEY, 71000);
  });
  return (host?.dialogs ?? null) as ReactElement | null;
}

describe('dragging a TP/SL line to reprice is governed by the drag-amend switch', () => {
  test('on: releasing opens the protection-set editor', () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', true));
    const el = dialogAfterDrop();
    expect(el?.type).toBe(PerpPositionTpslDialog);
  });

  test('off: releasing submits directly (no editor)', () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', false));
    const el = dialogAfterDrop();
    expect(el).not.toBeNull();
    expect(el?.type).not.toBe(PerpPositionTpslDialog);
    expect((el?.type as { name?: string } | undefined)?.name).toBe(
      'ChartTpslAmend',
    );
  });
});

/**
 * Double-clicking a TP/SL price tag opens the editor (2026-10-17): the same
 * PerpPositionTpslDialog, without amend (just opening)
 */
describe('double-clicking the price label opens the editor', () => {
  function host(readOnly = false) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let h: ReturnType<typeof useChartTpslAmend> | undefined;
    function Harness() {
      h = useChartTpslAmend({
        exchange: 'okx',
        symbol: 'BTC-USDT-PERP',
        tick: '0.1',
        positions: [POSITION],
        protection: [TP_LEVEL],
        stale: false,
        readOnly,
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    return () => h;
  }

  test('can open: opens the editor for the position the leg belongs to, without repricing', () => {
    const get = host();
    expect(get()?.openEditor.can(TP_KEY)).toBe(true);
    act(() => {
      get()?.openEditor.open(TP_KEY);
    });
    const el = get()?.dialogs as ReactElement<{
      position: PerpPanelPosition;
      amend?: unknown;
    }>;
    expect(el?.type).toBe(PerpPositionTpslDialog);
    expect(el.props.position).toBe(POSITION);
    expect(el.props.amend).toBeUndefined();
  });

  test('read-only / unrecognized lines: does not open', () => {
    expect(host(true)()?.openEditor.can(TP_KEY)).toBe(false);
    expect(host()()?.openEditor.can('tp:nope')).toBe(false);
  });
});
