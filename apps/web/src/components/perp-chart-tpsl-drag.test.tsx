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
const { useChartTpslDrag } = await import('./perp-chart-tpsl-drag');
const { PerpPositionTpslDialog } = await import(
  './tpsl/perp-position-tpsl-dialog'
);
const { DRAG_SL_BUTTON, DRAG_TP_BUTTON } = await import('@/lib/vela/tpsl-drag');

/**
 * Dragging TP/SL out of the entry line (#1046) is governed by trade
 * settings › confirmations "拖出止盈止损" (Drag out TP/SL) (`drag-tpsl`):
 * on = releasing opens the protection-set editor (new leg prefilled); off =
 * the same request is submitted directly (`ChartTpslPlace`). Only checks
 * which component the host returns after release, without rendering it
 * (the direct-submit branch would actually read the protection set and send
 * requests).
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

/**
 * Entry line key: `entry:<price>:<side>:<margin mode>` (positionOfEntryKey
 * takes from the third segment on)
 */
const ENTRY_KEY = 'entry:65000:long:cross';

/**
 * Dialog element the host returns after dragging a TP out of the entry line
 * and releasing at 70000 (above the mark price)
 */
function dialogAfterDrop(): ReactElement | null {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let host: ReturnType<typeof useChartTpslDrag> | undefined;
  function Harness() {
    host = useChartTpslDrag({
      exchange: 'okx',
      tick: '0.1',
      positions: [POSITION],
      protection: [],
      stale: false,
      readOnly: false,
      always: true,
    });
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  act(() => {
    host?.lineActions.buttonDrag?.end(ENTRY_KEY, DRAG_TP_BUTTON, 70000);
  });
  return (host?.dialogs ?? null) as ReactElement | null;
}

describe('dragging out a TP/SL is governed by the drag-tpsl switch', () => {
  test('on: releasing opens the protection-set editor', () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', true));
    const el = dialogAfterDrop();
    expect(el?.type).toBe(PerpPositionTpslDialog);
  });

  test('off: releasing submits directly (no editor)', () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', false));
    const el = dialogAfterDrop();
    expect(el).not.toBeNull();
    expect(el?.type).not.toBe(PerpPositionTpslDialog);
    expect((el?.type as { name?: string } | undefined)?.name).toBe(
      'ChartTpslPlace',
    );
  });
});

/**
 * A side that already has a leg offers no `TP` / `SL` (2026-10-21 review):
 * neither a leg on the list nor one just submitted and not listed yet — a
 * second drag would seed a state without it and place another full-size one
 */
describe('no second drag-out on a side that has a leg', () => {
  const WHO = 'long:cross';
  function mount(protection: unknown[]) {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const ref: { host?: ReturnType<typeof useChartTpslDrag> } = {};
    function Harness() {
      ref.host = useChartTpslDrag({
        exchange: 'okx',
        tick: '0.1',
        positions: [POSITION],
        protection: protection as never,
        stale: false,
        readOnly: false,
        always: true,
      });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    return ref;
  }
  const can = (
    h: ReturnType<typeof useChartTpslDrag> | undefined,
    id: string,
  ) => h?.lineActions.buttonDrag?.can(ENTRY_KEY, id);

  test('a TP already on the list: TP can no longer be dragged out, SL still can', () => {
    const ref = mount([
      { key: `tp:70000:${WHO}`, kind: 'tp', who: WHO, price: 70000 },
    ]);
    expect(can(ref.host, DRAG_TP_BUTTON)).toBe(false);
    expect(can(ref.host, DRAG_SL_BUTTON)).toBe(true);
  });

  test('a TP just submitted (placing, not listed yet): the button stays gone until it lands', () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', false));
    const ref = mount([]);
    expect(can(ref.host, DRAG_TP_BUTTON)).toBe(true);
    act(() => {
      ref.host?.lineActions.buttonDrag?.end(ENTRY_KEY, DRAG_TP_BUTTON, 70000);
    });
    const el = ref.host?.dialogs as ReactElement<{
      onSubmitted: () => void;
      onClose: () => void;
    }>;
    act(() => {
      el.props.onSubmitted();
      el.props.onClose();
    });
    expect(can(ref.host, DRAG_TP_BUTTON)).toBe(false);
    expect(can(ref.host, DRAG_SL_BUTTON)).toBe(true);
  });
});

/**
 * Editor path (drag-tpsl on): the "Placing…" baseline is this side's lines
 * when the leg was dropped, not when the editor answered — a push listing the
 * new leg first used to make it "already there", and the placing line stayed
 * 20s next to it (2026-10-21 review)
 */
describe('editor path: the new leg listed before the editor answers', () => {
  test('no "Placing…" line is left behind', () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-tpsl', true));
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const ref: { host?: ReturnType<typeof useChartTpslDrag> } = {};
    function Harness({ protection }: { protection: unknown[] }) {
      ref.host = useChartTpslDrag({
        exchange: 'okx',
        tick: '0.1',
        positions: [POSITION],
        protection: protection as never,
        stale: false,
        readOnly: false,
        always: true,
      });
      return null;
    }
    const view = render(
      <QueryClientProvider client={client}>
        <Harness protection={[]} />
      </QueryClientProvider>,
    );
    act(() => {
      ref.host?.lineActions.buttonDrag?.end(ENTRY_KEY, DRAG_TP_BUTTON, 70000);
    });
    const editor = ref.host?.dialogs as ReactElement<{
      onApplied: (req: { legs: unknown[] }) => void;
    }>;
    expect(editor.type).toBe(PerpPositionTpslDialog);
    const landed = [
      {
        key: 'tp:70000:long:cross',
        kind: 'tp',
        who: 'long:cross',
        price: 70000,
      },
    ];
    // The private push lists the new TP before the HTTP answer
    act(() =>
      view.rerender(
        <QueryClientProvider client={client}>
          <Harness protection={landed} />
        </QueryClientProvider>,
      ),
    );
    act(() => editor.props.onApplied({ legs: [] }));
    const lines = ref.host?.decorate([]) ?? [];
    expect(lines.filter((l) => l.phase === 'placing')).toEqual([]);
  });
});
