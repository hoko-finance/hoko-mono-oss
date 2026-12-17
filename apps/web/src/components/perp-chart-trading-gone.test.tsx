import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { ActivityOrder } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { isValidElement, type ReactNode } from 'react';
import { setupDom } from '../test/dom';

// Same as perp-chart-trading.test.tsx: under AUTH_ENABLED, apiFetch fetches
// a Privy token first
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

// The modules under test pull in lib/telemetry, which reads constants
// injected by Vite define at module evaluation; under bun we provide them.
// Run alone this file threw `__POSTHOG_TOKEN__ is not defined` and only
// passed in the full run, where another file had set them first. Same values
// as perp-account-mode-gate.test.tsx / tests/web-exception-scrub.test.ts (one
// shared module registry: whoever evaluates first pins them), reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { EMPTY_CONFIRM_PREFS, updateConfirmPrefs, withConfirm } = await import(
  '@/lib/confirm-prefs'
);
const { useChartTrading } = await import('./perp-chart-trading');
const { AmendOrderDialog } = await import('./perp-positions-panel');

/**
 * Order-line host edge cases (2026-10-21 review): the touch "修改 / 撤单"
 * (Amend / Cancel) menu closes when its order goes, and lines stay read-only
 * until the contract's tick is known (a drag would send the raw pointer
 * price, off the grid).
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

const ORDER = {
  orderId: 'o-1',
  accountId: '11111111-1111-4111-8111-111111111111',
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'buy',
  type: 'limit',
  price: '65000',
  quantity: '0.01',
  filledQuantity: '0',
  status: 'live',
  hasExchangeId: true,
  chasing: false,
  reduceOnly: false,
  createdAt: '2026-10-17T00:00:00.000Z',
} as unknown as ActivityOrder;

/** Names of the components in the element tree (without rendering them) */
function names(node: ReactNode, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const n of node) names(n, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const type = node.type as { name?: string } | string;
  if (typeof type !== 'string' && type.name) out.push(type.name);
  names((node.props as { children?: ReactNode }).children, out);
  return out;
}

function mount(tick: string | undefined) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const ref: { host?: ReturnType<typeof useChartTrading> } = {};
  function Harness({ orders }: { orders: ActivityOrder[] }) {
    ref.host = useChartTrading({
      exchange: 'okx',
      simulated: true,
      base: 'BTC',
      tick,
      openOrders: orders,
    });
    return null;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Harness orders={[ORDER]} />
    </QueryClientProvider>,
  );
  const setOrders = (orders: ActivityOrder[]) =>
    view.rerender(
      <QueryClientProvider client={client}>
        <Harness orders={orders} />
      </QueryClientProvider>,
    );
  return { ref, setOrders };
}

describe('order-line host', () => {
  test('the tag-tap menu closes when its order is gone (Amend used to do nothing)', () => {
    const { ref, setOrders } = mount('0.1');
    const key = ref.host?.orderLines[0]?.key as string;
    act(() => ref.host?.orderDrag.tap?.(key));
    expect(names(ref.host?.dialogs)).toContain('OrderActionDialog');
    act(() => setOrders([]));
    expect(names(ref.host?.dialogs)).not.toContain('OrderActionDialog');
  });

  test('tick unknown: lines are drawn read-only, at the exact price', () => {
    const { ref } = mount(undefined);
    const line = ref.host?.orderLines[0];
    expect(line?.price).toBe(65000);
    expect(line?.interactive).toBe(false);
  });
});

function findType(node: ReactNode, type: unknown): ReactNode {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findType(n, type);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (node.type === type) return node;
  return findType((node.props as { children?: ReactNode }).children, type);
}

describe('amend dialog against the live order', () => {
  test('the order amended elsewhere while the dialog is open: the dialog gets the new price, and "Amending" waits for the list to move off it', () => {
    updateConfirmPrefs((d) => withConfirm(d, 'drag-amend', true));
    const { ref, setOrders } = mount('0.1');
    const key = ref.host?.orderLines[0]?.key as string;
    act(() => ref.host?.orderDrag.start?.(key));
    act(() => ref.host?.orderDrag.end?.(key, 64000));
    act(() => setOrders([{ ...ORDER, price: '65500' } as ActivityOrder]));
    const dialog = findType(ref.host?.dialogs, AmendOrderDialog) as {
      props: {
        order: ActivityOrder;
        onSubmitted: (sent: { newPrice?: string }) => void;
      };
    };
    expect(dialog.props.order.price).toBe('65500');
    act(() => dialog.props.onSubmitted({ newPrice: '64000' }));
    // Used to drop at once: fromPrice was the stale 65000, the list said 65500
    act(() => setOrders([{ ...ORDER, price: '65500' } as ActivityOrder]));
    const line = ref.host?.orderLines.find((l) => l.kind === 'order');
    expect(line?.phase).toBe('amending');
    expect(line?.price).toBe(64000);
  });
});
