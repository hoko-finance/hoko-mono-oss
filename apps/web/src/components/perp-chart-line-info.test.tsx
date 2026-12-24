import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type {
  ActivityOrder,
  PerpPanelPosition,
  PerpPlanOrder,
} from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { isValidElement, type ReactNode } from 'react';
import { setupDom } from '../test/dom';

// Under AUTH_ENABLED apiFetch fetches a Privy token first (same as
// perp-chart-trading.test.tsx)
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

const { t } = await import('@/i18n');
const { positionInfo, orderGroupInfo } = await import('@/lib/chart-line-info');
const { protectionLevels } = await import('@/lib/chart-overlays');
const {
  LineInfoCard,
  OrderInfoRows,
  PositionInfoRows,
  useChartPlanInfo,
  useChartPositionInfo,
} = await import('./perp-chart-line-info');
const { ChartTapMenu } = await import('./perp-chart-tap-menu');
const { useChartTrading } = await import('./perp-chart-trading');

/**
 * Entry-line / order-line info cards: shown only for the label body the
 * chart reports (labelHover), with rows that leave out what the exchange
 * didn't return; touch gets the same rows in the tap menus.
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
});

const ANCHOR = { left: 500, right: 700, top: 100, bottom: 116 };

const POS = {
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'long',
  quantity: '0.01',
  entryPrice: '80000',
  markPrice: '82000',
  marginUsed: '82',
  marginMode: 'cross',
  leverage: 10,
  liquidationPrice: '72000',
  unrealizedPnl: '20',
  realizedPnl: '-1.5',
  realizedPnlParts: { closingPnl: '0', funding: '-0.5', fee: '-1' },
  openedTs: Date.now() - 2 * 3_600_000,
  ts: Date.now(),
} as unknown as PerpPanelPosition;

const ORDER = {
  orderId: 'o-1',
  accountId: '11111111-1111-4111-8111-111111111111',
  ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
  side: 'sell',
  type: 'limit',
  price: '84000',
  quantity: '0.01',
  filledQuantity: '0',
  status: 'live',
  hasExchangeId: true,
  chasing: false,
  reduceOnly: true,
  timeInForce: 'postOnly',
  createdTs: Date.now(),
} as unknown as ActivityOrder;

function textOf(node: ReactNode): string {
  const { container, unmount } = render(node);
  const s = container.textContent ?? '';
  unmount();
  return s;
}

function findEl(
  node: ReactNode,
  pred: (props: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findEl(n, pred);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as Record<string, unknown>;
  if (pred(props)) return props;
  return findEl(props.children as ReactNode, pred);
}

describe('entry-line rows', () => {
  test('liquidation with distance and the cross note, protection, held time, realized breakdown', () => {
    const info = positionInfo(POS, [], false, Date.now());
    const s = textOf(
      <PositionInfoRows info={info} position={POS} tick='0.1' base='BTC' />,
    );
    expect(s).toContain('72,000.0');
    expect(s).toContain(t('perp-chart-info-liq-distance', { v: '12.19%' }));
    expect(s).toContain(t('perp-chart-info-liq-cross'));
    expect(s).toContain(`${t('positions-cross')} 10x`);
    expect(s).toContain(t('perp-chart-info-protection-v', { tp: 0, sl: 0 }));
    // No SL → the red warning
    expect(s).toContain(t('perp-chart-info-no-sl'));
    expect(s).toContain(t('perp-chart-info-held-hm', { h: 2, m: 0 }));
    expect(s).toContain(t('perp-funding'));
    // The exchange gave no break-even price: no row, no made-up number
    expect(s).not.toContain(t('perp-chart-info-break-even'));
  });

  test('with an SL: no warning; break-even row when the exchange gives one', () => {
    const p = {
      ...POS,
      breakEvenPrice: '80100',
      tpsl: [{ orderId: 'x', leg: 'stopLoss', triggerPrice: '78000' }],
    } as unknown as PerpPanelPosition;
    const info = positionInfo(p, protectionLevels([p]), false, Date.now());
    const s = textOf(
      <PositionInfoRows info={info} position={p} tick='0.1' base='BTC' />,
    );
    expect(s).not.toContain(t('perp-chart-info-no-sl'));
    expect(s).toContain(t('perp-chart-info-protection-v', { tp: 0, sl: 1 }));
    expect(s).toContain('80,100.0');
  });

  test('no SL but an armed breakeven backstop: says it protects the rest, not "only liquidation"; a dormant one changes nothing', () => {
    const rows = (effectiveTriggerPrice?: string) => {
      const p = {
        ...POS,
        platformBackstops: [
          {
            conditionalId: '22222222-2222-4222-8222-222222222222',
            ...(effectiveTriggerPrice ? { effectiveTriggerPrice } : {}),
          },
        ],
      } as unknown as PerpPanelPosition;
      const info = positionInfo(p, protectionLevels([p]), true, Date.now());
      return textOf(
        <PositionInfoRows info={info} position={p} tick='0.1' base='BTC' />,
      );
    };
    const armed = rows('80096');
    expect(armed).toContain(t('perp-chart-info-no-sl-backstop'));
    expect(armed).not.toContain(t('perp-chart-info-no-sl'));
    const dormant = rows();
    expect(dormant).toContain(t('perp-chart-info-no-sl'));
    expect(dormant).not.toContain(t('perp-chart-info-no-sl-backstop'));
  });

  test('ladder (#2244): the next step row says where the stop goes after the next TP', () => {
    const next = { rung: 2, tpPrice: 84000, line: 81999.8, estimate: false };
    const info = positionInfo(POS, [], true, Date.now(), { rung: 1, next });
    const s = textOf(
      <PositionInfoRows info={info} position={POS} tick='0.1' base='BTC' />,
    );
    expect(s).toContain(t('perp-chart-info-ladder-next'));
    expect(s).toContain(
      t('perp-chart-info-ladder-next-v', {
        rung: 2,
        tp: '84,000.0',
        line: '81,999.8',
      }),
    );
    // No rung left: no row
    const done = positionInfo(POS, [], true, Date.now(), { rung: 3 });
    expect(
      textOf(
        <PositionInfoRows info={done} position={POS} tick='0.1' base='BTC' />,
      ),
    ).not.toContain(t('perp-chart-info-ladder-next'));
  });

  test('the host shows a card only for entry keys, and the tap menu carries the same rows', () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let host: ReturnType<typeof useChartPositionInfo> | undefined;
    function Harness() {
      host = useChartPositionInfo({
        positions: [POS],
        protection: [],
        tick: '0.1',
        base: 'BTC',
      });
      return <>{host.card}</>;
    }
    const { baseElement } = render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    act(() => host?.labelHover('tp:x:1:long:cross', ANCHOR));
    expect(baseElement.querySelector('[role=tooltip]')).toBeNull();
    act(() => host?.labelHover('entry:80000:long:cross', ANCHOR, 82000));
    expect(baseElement.querySelector('[role=tooltip]')?.textContent).toContain(
      '72,000.0',
    );
    act(() => host?.labelHover(undefined));
    expect(baseElement.querySelector('[role=tooltip]')).toBeNull();

    const rows = host?.rowsFor('entry:80000:long:cross');
    expect(rows).toBeDefined();
    const menu = render(
      <ChartTapMenu
        title='Entry'
        items={[]}
        info={rows}
        tick='0.1'
        onPick={() => {}}
        onClose={() => {}}
      />,
    );
    expect(menu.baseElement.textContent).toContain('72,000.0');
    menu.unmount();
  });
});

describe('order-line rows', () => {
  test('reduce-only post-only sell: intent, TIF, no TP/SL, est. PnL vs entry, no margin', () => {
    const info = orderGroupInfo([ORDER], [POS], 82000, 'okx');
    expect(info).toBeDefined();
    const s = textOf(
      info ? (
        <OrderInfoRows info={info} orders={[ORDER]} tick='0.1' base='BTC' />
      ) : null,
    );
    expect(s).toContain(t('perp-chart-info-close-long'));
    expect(s).toContain(t('perp-chart-info-reduce-only'));
    expect(s).toContain(t('perp-post-only'));
    expect(s).toContain(t('perp-chart-info-tpsl-none'));
    expect(s).toContain('+$40.00');
    expect(s).not.toContain(t('perp-chart-info-frozen'));
  });

  test('the trading host: card on label-body hover for idle groups only; tap dialog gets the rows', () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    let host: ReturnType<typeof useChartTrading> | undefined;
    function Harness() {
      host = useChartTrading({
        exchange: 'okx',
        simulated: true,
        base: 'BTC',
        tick: '0.1',
        openOrders: [ORDER],
        positions: [POS],
      });
      return <>{host.dialogs}</>;
    }
    const { baseElement } = render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    const key = host?.orderLines.find((l) => l.kind === 'order')?.key as string;
    act(() => host?.orderDrag.labelHover?.(key, ANCHOR, 82000));
    const card = baseElement.querySelector('[role=tooltip]');
    expect(card?.textContent).toContain(t('perp-chart-info-close-long'));
    // 84000 vs 82000
    expect(card?.textContent).toContain('+2.43%');
    act(() => host?.orderDrag.labelHover?.(undefined));
    expect(baseElement.querySelector('[role=tooltip]')).toBeNull();

    // A key that isn't an idle group (a dragging / amending group's key
    // ends in its phase): no card
    act(() =>
      host?.orderDrag.labelHover?.('sell:84000.0:dragging', ANCHOR, 82000),
    );
    expect(baseElement.querySelector('[role=tooltip]')).toBeNull();

    const idleKey = key;
    act(() => host?.orderDrag.tap?.(idleKey, 82000));
    const dialog = findEl(host?.dialogs, (p) => 'onAmend' in p);
    expect(dialog?.info).toBeDefined();
    // Post-only isn't amendable from the chart: an info-only dialog (it used
    // to be just a "read-only" toast, so touch never saw these rows)
    expect(dialog?.count).toBe(0);
    expect(textOf(dialog?.info as ReactNode)).toContain(
      t('perp-chart-info-tpsl-none'),
    );
  });
});

test('LineInfoCard sits below the label in the top half, above it in the bottom half', () => {
  const top = render(<LineInfoCard anchor={ANCHOR}>x</LineInfoCard>);
  const el = top.baseElement.querySelector('[role=tooltip]') as HTMLElement;
  expect(el.style.top).toBe('122px');
  top.unmount();
  const low = window.innerHeight - 50;
  const bottom = render(
    <LineInfoCard anchor={{ ...ANCHOR, top: low, bottom: low + 16 }}>
      x
    </LineInfoCard>,
  );
  const el2 = bottom.baseElement.querySelector('[role=tooltip]') as HTMLElement;
  expect(el2.style.bottom).toBe('56px');
  bottom.unmount();
});

describe('plan-line rows (2026-11-13)', () => {
  const PLAN = {
    planOrderId: 'p-1',
    exchange: 'okx',
    symbol: 'BTC-USDT-PERP',
    side: 'sell',
    quantity: '0.01',
    triggerPrice: '78000',
    triggerSource: 'mark',
    execution: 'limit',
    price: '77900',
    reduceOnly: true,
    marginMode: 'cross',
    tpTriggerPrice: '76000',
    tpslMissing: ['stopLoss'],
  } as unknown as PerpPlanOrder;

  test('the host: card only for plan keys; rows say intent, trigger + source, limit, TP/SL with the missing leg, est. PnL', () => {
    let host: ReturnType<typeof useChartPlanInfo> | undefined;
    function Harness() {
      host = useChartPlanInfo({
        plans: [PLAN],
        positions: [POS],
        exchange: 'okx',
        tick: '0.1',
        base: 'BTC',
      });
      return <>{host.card}</>;
    }
    const { baseElement } = render(<Harness />);
    act(() => host?.labelHover('plan-tpsl:tp:p-1', ANCHOR, 82000));
    expect(baseElement.querySelector('[role=tooltip]')).toBeNull();
    act(() => host?.labelHover('plan:p-1', ANCHOR, 82000));
    const s = baseElement.querySelector('[role=tooltip]')?.textContent ?? '';
    expect(s).toContain(t('perp-chart-info-plan-close-long'));
    expect(s).toContain(`78,000.0 · ${t('order-mark-price')}`);
    expect(s).toContain(`${t('order-limit')} 77,900.0`);
    expect(s).toContain(`${t('perp-chart-tp')} 76,000.0`);
    expect(s).toContain(
      t('perp-chart-info-tpsl-missing', { v: t('perp-chart-sl') }),
    );
    // Close of 0.01 long @ 80,000 at 77,900
    expect(s).toContain('-$21.00');
    // Reduce-only: nothing to hold, and no leverage was declared anyway
    expect(s).not.toContain(t('perp-chart-info-margin-once-filled'));
    act(() => host?.labelHover(undefined));
    expect(baseElement.querySelector('[role=tooltip]')).toBeNull();
    // Touch: the same rows, without the distance (no chart price on a tap)
    const rows = textOf(host?.rowsFor('plan:p-1'));
    expect(rows).toContain(t('perp-chart-info-plan-close-long'));
    expect(rows).not.toContain(t('perp-chart-info-distance'));
  });

  test('Bitget with nothing read: "can\'t read", not "none"', () => {
    let host: ReturnType<typeof useChartPlanInfo> | undefined;
    const bg = {
      ...PLAN,
      exchange: 'bitget',
      tpTriggerPrice: undefined,
      tpslMissing: undefined,
    } as unknown as PerpPlanOrder;
    function Harness() {
      host = useChartPlanInfo({
        plans: [bg],
        positions: [],
        exchange: 'bitget',
        tick: '0.1',
        base: 'BTC',
      });
      return null;
    }
    render(<Harness />);
    const s = textOf(host?.rowsFor('plan:p-1'));
    expect(s).toContain(t('perp-chart-info-tpsl-unreadable'));
    expect(s).not.toContain(t('perp-chart-info-tpsl-none'));
  });
});
