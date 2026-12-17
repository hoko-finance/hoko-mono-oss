import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { setupDom } from '../test/dom';

/**
 * Paper analysis tab (#1902): renders the server's numbers (it computes
 * none), asks for a round by number, and is absent from the live host's
 * assets page.
 */

mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const {
  PaperAnalyticsTab,
  curveDomain,
  curvePoints,
  curveTicks,
  fmtCostEffect,
  MIN_HALF_SPAN_FRAC,
} = await import('./paper-analytics');
const { usePaperAnalytics, usePaperResetBoundaries } = await import(
  '../lib/paper-api'
);
const { LoadErrorProvider } = await import('../lib/load-errors');
const { AssetsPage } = await import('../pages/assets');
const { t } = await import('../i18n');
const { updateDisplayTimeZone } = await import('../stores/display-prefs');
const { resolveTimeZone } = await import('../lib/display-time');
const { TooltipProvider } = await import('@hoko/ui');

setupDom();

const T0 = Date.UTC(2026, 10, 1);
const H = 3_600_000;

const EPOCHS = [
  {
    epoch: 1,
    startedAt: T0,
    endedAt: T0 + 5 * H,
    startEquity: 10_000,
    endEquity: 10_009.59,
    current: false,
  },
  {
    epoch: 2,
    startedAt: T0 + 5 * H,
    endedAt: null,
    startEquity: 10_000,
    endEquity: 9_950,
    current: true,
  },
];

function analytics(epoch: number) {
  return {
    epoch,
    initialBalance: 10_000,
    startTs: T0,
    endEquity: 9_950,
    curve: [
      { ts: T0, equity: 10_000, kind: 'start' },
      { ts: T0 + H, equity: 10_020, kind: 'fill' },
      { ts: T0 + 2 * H, equity: 9_950, kind: 'current' },
    ],
    returnPct: -0.5,
    maxDrawdown: { pct: 0.6986, usd: 70, peakTs: T0 + H, troughTs: T0 + 2 * H },
    maxDailyDrawdown: { pct: 0.5, usd: 50, day: T0 },
    trades: {
      count: 4,
      wins: 3,
      losses: 1,
      winRatePct: 75,
      profitFactor: 1.5,
      expectancy: epoch === 1 ? 2.45 : -12.5,
      avgHoldingMs: 90 * 60_000,
      grossProfit: 75,
      grossLoss: 50,
    },
    costs: { fees: 3.2, funding: -0.4, slippage: 1.1, slippageFills: 8 },
    risk: {
      stopLossSharePct: 50,
      withStopLoss: 2,
      avgRiskPct: 1.25,
      maxRiskPct: 2,
    },
    openPositions: 1,
    tradeList: [],
    resetClosed: [],
  };
}

const calls: string[] = [];
/** path + query of the analytics calls ('' = no epoch, the default round) */
const analyticsCalls = () =>
  calls
    .filter((c) => c.includes('/paper/analytics'))
    .map((c) => new URL(c, 'http://x').searchParams.get('epoch') ?? '');
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(url);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.includes('/paper/analytics')) {
        const e = new URL(url, 'http://x').searchParams.get('epoch');
        return json({
          epochs: EPOCHS,
          analytics: analytics(e === null ? 2 : Number(e)),
        });
      }
      if (url.includes('/portfolio')) return json({ accounts: [] });
      return json([]);
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function wrap(client: QueryClient, node: ReactNode) {
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter>
          <LoadErrorProvider>{node}</LoadErrorProvider>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

function metric(container: HTMLElement, label: string): string | undefined {
  const card = container.querySelector(`[data-metric="${label}"]`);
  return card?.querySelector('.font-mono')?.textContent ?? undefined;
}

describe('PaperAnalyticsTab', () => {
  test('renders the current round’s numbers as sent', async () => {
    calls.length = 0;
    const { container } = render(wrap(newClient(), <PaperAnalyticsTab />));
    await waitFor(() =>
      expect(container.querySelector('[data-metric]')).toBeTruthy(),
    );
    expect(metric(container, t('paper-analytics-return'))).toBe('-0.50%');
    expect(metric(container, t('paper-analytics-max-dd'))).toBe('-0.69%');
    expect(metric(container, t('paper-analytics-win-rate'))).toBe('75.00%');
    expect(metric(container, t('paper-analytics-profit-factor'))).toBe('1.50');
    expect(metric(container, t('paper-analytics-expectancy'))).toBe('-$12.50');
    expect(metric(container, t('paper-analytics-sl-share'))).toBe('50.00%');
    const box = within(container);
    // Costs shown as what they did to the balance
    expect(box.getByText('-$3.20')).toBeTruthy();
    expect(box.getByText('-$0.40')).toBeTruthy();
    expect(box.getByText('-$1.10')).toBeTruthy();
    expect(
      box.getByText(t('paper-analytics-open-note', { n: 1 })),
    ).toBeTruthy();
    expect(container.querySelector('svg polyline')).toBeTruthy();
    // No epoch parameter: the server's default (current) round
    expect(analyticsCalls()).toEqual(['']);
  });

  test('switching round asks for that round', async () => {
    calls.length = 0;
    const client = newClient();
    function Harness({ epoch }: { epoch: number | undefined }) {
      const q = usePaperAnalytics(epoch);
      return <p>{q.data ? String(q.data.analytics.trades.expectancy) : '…'}</p>;
    }
    const { container, rerender } = render(
      wrap(client, <Harness epoch={undefined} />),
    );
    await waitFor(() => expect(container.textContent).toBe('-12.5'));
    rerender(wrap(client, <Harness epoch={1} />));
    await waitFor(() => expect(container.textContent).toBe('2.45'));
    expect(analyticsCalls()).toEqual(['', '1']);
  });

  test('the display zone goes along and is part of the key', async () => {
    calls.length = 0;
    const client = newClient();
    function Harness() {
      const q = usePaperAnalytics(undefined);
      return <p>{q.data ? 'ok' : '…'}</p>;
    }
    const { container } = render(wrap(client, <Harness />));
    await waitFor(() => expect(container.textContent).toBe('ok'));
    const tzOf = () =>
      calls
        .filter((c) => c.includes('/paper/analytics'))
        .map((c) => new URL(c, 'http://x').searchParams.get('tz'));
    expect(tzOf()).toEqual([resolveTimeZone('browser')]);
    // Switching the display zone in settings refetches with the new zone
    // (one that differs from this machine's, whatever that is)
    const other = resolveTimeZone('browser') === 'UTC' ? 'exchange' : 'UTC';
    act(() => updateDisplayTimeZone(other));
    await waitFor(() =>
      expect(tzOf()).toEqual([
        resolveTimeZone('browser'),
        resolveTimeZone(other),
      ]),
    );
    act(() => updateDisplayTimeZone('browser'));
  });

  test('reset boundaries are the past rounds’ ends', async () => {
    let seen: readonly number[] = [];
    function Harness() {
      seen = usePaperResetBoundaries();
      return null;
    }
    render(wrap(newClient(), <Harness />));
    await waitFor(() => expect(seen).toEqual([T0 + 5 * H]));
  });

  test('curve points scale into the box; a flat curve sits mid-height', () => {
    // A move far beyond the minimum span fills the box
    expect(
      curvePoints(
        [
          { ts: 0, equity: 100 },
          { ts: 10, equity: 200 },
        ],
        108,
        108,
      ),
    ).toBe('4.0,103.5 104.0,4.0');
    expect(curvePoints([{ ts: 0, equity: 5 }], 100, 50)).toBe('50.0,25.0');
    expect(
      curvePoints(
        [
          { ts: 0, equity: 0 },
          { ts: 10, equity: 0 },
        ],
        100,
        50,
      ),
    ).toBe('4.0,25.0 96.0,25.0');
  });

  test('the y axis spans at least ±0.5% of the starting equity (#1930)', () => {
    expect(MIN_HALF_SPAN_FRAC).toBe(0.005);
    // A $1.25 loss on $10,000 stays near the baseline, not floor to ceiling
    const small = [
      { ts: 0, equity: 10_000 },
      { ts: 10, equity: 9_998.75 },
    ];
    expect(curveDomain(small)).toEqual({ lo: 9_950, hi: 10_050 });
    const [, end] = curvePoints(small, 100, 108)
      .split(' ')
      .map((p) => Number(p.split(',')[1]));
    // Baseline at 54 (mid-height); the end only ~1.3px below it
    expect(end).toBeGreaterThan(54);
    expect(end).toBeLessThan(56);
    // Beyond the minimum, the curve's own range wins
    expect(
      curveDomain([
        { ts: 0, equity: 10_000 },
        { ts: 1, equity: 10_300 },
        { ts: 2, equity: 9_800 },
      ]),
    ).toEqual({ lo: 9_800, hi: 10_300 });
  });

  test('y labels: start, high, low; equal or overlapping ones dropped', () => {
    const ticks = curveTicks([
      { ts: 0, equity: 10_000 },
      { ts: 1, equity: 10_300 },
      { ts: 2, equity: 9_800 },
    ]);
    expect(ticks.map((k) => [k.kind, k.value])).toEqual([
      ['high', 10_300],
      ['start', 10_000],
      ['low', 9_800],
    ]);
    // Never above the start: no high label; a $1.25 dip sits on top of the
    // start label and gives way to it
    expect(
      curveTicks([
        { ts: 0, equity: 10_000 },
        { ts: 1, equity: 9_998.75 },
      ]).map((k) => k.kind),
    ).toEqual(['start']);
  });

  test('cost lines: negative = cost, zero carries no sign (#1930)', () => {
    expect(fmtCostEffect(-3.2)).toBe('-$3.20');
    expect(fmtCostEffect(0.4)).toBe('+$0.40');
    expect(fmtCostEffect(0)).toBe('$0.00');
    expect(fmtCostEffect(-0)).toBe('$0.00');
    expect(fmtCostEffect(-0.004)).toBe('$0.00');
    expect(t('paper-analytics-slippage-note', { n: 1 })).toContain(
      'negative = cost',
    );
  });

  test('round lines may wrap; the list stays inside the viewport', async () => {
    const { container } = render(wrap(newClient(), <PaperAnalyticsTab />));
    await waitFor(() =>
      expect(container.querySelector('[data-metric]')).toBeTruthy(),
    );
    const trigger = container.querySelector(
      '[data-slot="select-trigger"]',
    ) as HTMLElement;
    expect(trigger.className).toContain('max-w-full');
    expect(container.querySelectorAll('[data-curve-tick]').length).toBe(3);
  });
});

describe('live host assets page', () => {
  test.skipIf(PAPER_ONLY_BUILD)(
    'three tabs, no analysis tab and no paper request',
    async () => {
      calls.length = 0;
      const { container } = render(wrap(newClient(), <AssetsPage />));
      const labels = within(container)
        .getAllByRole('button')
        .map((b) => b.textContent);
      expect(labels).toContain(t('positions-review'));
      expect(labels).not.toContain(t('paper-analytics-tab'));
      await new Promise((r) => setTimeout(r, 20));
      expect(calls.some((c) => c.includes('/paper/'))).toBe(false);
    },
  );
});
