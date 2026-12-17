import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { type ReactNode, useState } from 'react';
import { PaperAnalyticsLiveCta } from '@/components/paper-live-cta';
import { InfoTip } from '@/components/stat-row';
import { t } from '@/i18n';
import { fmtDateMinute, fmtHourMinute, fmtMonthDay } from '@/lib/display-time';
import { LoadErrorLine, useReportLoadError } from '@/lib/load-errors';
import {
  type PaperAnalyticsResponse,
  usePaperAnalytics,
} from '@/lib/paper-api';
import { fmtPct, fmtSignedUsd, fmtUsd } from '@/lib/perp-format';
import { truncFixed } from '@/lib/truncate';

/**
 * Paper host, assets page: the 「模拟交易分析」 tab (#1902). One round
 * (epoch) at a time — a reset starts the account over at the initial
 * balance, and a drawdown or a win rate across rounds would mix two
 * accounts. The numbers come whole from `GET /paper/analytics`; their
 * definitions live in paper-exchange analytics.ts and are repeated in the
 * cards' ⓘ, so this file formats and never computes a metric.
 *
 * Absent stays `—`, never 0 (assets page convention): no trades means no
 * win rate, not a 0% one.
 */
export function PaperAnalyticsTab() {
  // undefined = "the current round", which follows a reset; a number pins
  // a past one (lib/paper-api.ts usePaperAnalytics)
  const [epoch, setEpoch] = useState<number | undefined>(undefined);
  const q = usePaperAnalytics(epoch);
  useReportLoadError('paper-analytics', t('paper-analytics-tab'), q);
  const data = q.data;

  return (
    <div data-paper-analytics='' className='flex flex-col gap-3.5 p-3.5'>
      {data && data.epochs.length > 0 ? (
        <div className='flex items-center justify-end'>
          <RoundSelect
            epochs={data.epochs}
            value={epoch ?? data.analytics.epoch}
            onChange={(n) => {
              const line = data.epochs.find((e) => e.epoch === n);
              setEpoch(line?.current ? undefined : n);
            }}
          />
        </div>
      ) : null}
      {q.isPending && (
        <div className='animate-pulse py-8 text-center text-[13px] text-faint'>
          {t('paper-analytics-loading')}
        </div>
      )}
      {q.isError && !data && (
        <div className='py-8 text-center'>
          <LoadErrorLine
            label={t('paper-analytics-unavailable')}
            onRetry={() => void q.refetch()}
          />
        </div>
      )}
      {data && (
        // While another round loads, the previous one stays on screen
        // (placeholder data) dimmed, so the selector doesn't vanish
        <div
          className={cn(
            'flex flex-col gap-3.5',
            q.isPlaceholderData && 'opacity-60',
          )}
        >
          {/* The current round only: a past round's record says nothing
              about where the trader is now (#1926; threshold and why in
              paper-live-cta.tsx) */}
          {epoch === undefined && (
            <PaperAnalyticsLiveCta closedTrades={data.analytics.trades.count} />
          )}
          <AnalyticsBody a={data.analytics} />
        </div>
      )}
    </div>
  );
}

type Epochs = PaperAnalyticsResponse['epochs'];
type Analytics = PaperAnalyticsResponse['analytics'];

/** `12-02 18:21`: a round often lasts hours, so the day alone repeats */
function when(ts: number): string {
  return `${fmtMonthDay(ts)} ${fmtHourMinute(ts)}`;
}

function roundLabel(e: Epochs[number]): string {
  if (e.current) return t('paper-analytics-round-current', { epoch: e.epoch });
  return `${t('paper-epoch', { epoch: e.epoch })} · ${t(
    'paper-analytics-round-span',
    {
      from: when(e.startedAt),
      to: e.endedAt === null ? '' : when(e.endedAt),
    },
  )}`;
}

function RoundSelect({
  epochs,
  value,
  onChange,
}: {
  epochs: Epochs;
  value: number;
  onChange: (epoch: number) => void;
}) {
  return (
    <Select value={String(value)} onValueChange={(v) => onChange(Number(v))}>
      <SelectTrigger
        aria-label={t('paper-wallet-round')}
        className='h-7 max-w-full gap-1 px-2.5 py-0.5 text-[12px]'
      >
        <SelectValue />
      </SelectTrigger>
      {/* A past round's line (round · from – to · balances) is ~440px wide
          and the popper sizes to content: at 375px it ran off the right
          edge and cut the closing balance (#1930). Capped to the viewport
          with a margin, kept off the edges by collisionPadding, and each
          line may wrap so the balances drop to a second line when they
          don't fit */}
      <SelectContent
        align='end'
        collisionPadding={8}
        className='max-w-[calc(100vw-16px)]'
      >
        {/* Newest first: the current round is what you come for */}
        {[...epochs].reverse().map((e) => (
          <SelectItem key={e.epoch} value={String(e.epoch)}>
            <span className='flex flex-wrap items-baseline gap-x-2'>
              <span>{roundLabel(e)}</span>
              {/* The trigger repeats the chosen line on one row: on a phone
                  a past round's label alone fills it, so the balances
                  stay in the list there */}
              <span className='whitespace-nowrap font-mono text-[11px] text-faint max-sm:in-data-[slot=select-trigger]:hidden'>
                {fmtUsd(e.startEquity)} → {fmtUsd(e.endEquity)}
              </span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function pct(v: number | null): string {
  return v === null ? '—' : `${truncFixed(v, 2)}%`;
}

function fmtHold(ms: number | null): string {
  if (ms === null) return '—';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return t('positions-min-min', { min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t('positions-hr-h', { hr });
  return t('positions-v0', { v0: Math.floor(hr / 24) });
}

function signTone(v: number | null): 'up' | 'down' | 'muted' {
  if (v === null || v === 0) return 'muted';
  return v > 0 ? 'up' : 'down';
}

function AnalyticsBody({ a }: { a: Analytics }) {
  const tr = a.trades;
  return (
    <>
      <section className='rounded-lg border border-input p-3.5'>
        <div className='flex items-baseline justify-between gap-2'>
          <h3 className='shrink-0 font-semibold text-[13px]'>
            {t('paper-analytics-equity-curve')}
          </h3>
          <span className='text-[10px] text-faint'>
            {t('paper-analytics-curve-note')}
          </span>
        </div>
        <EquityCurve points={a.curve} />
      </section>

      <div className='grid grid-cols-2 gap-3 md:grid-cols-4'>
        <Metric
          label={t('paper-analytics-return')}
          value={fmtPct(a.returnPct)}
          tone={signTone(a.returnPct)}
          note={t('paper-analytics-return-note', {
            from: fmtUsd(a.initialBalance),
            to: fmtUsd(a.endEquity),
          })}
        />
        <Metric
          label={t('paper-analytics-max-dd')}
          value={a.maxDrawdown.pct > 0 ? `-${pct(a.maxDrawdown.pct)}` : '0%'}
          tone={a.maxDrawdown.pct > 0 ? 'down' : 'muted'}
          note={a.maxDrawdown.usd > 0 ? fmtUsd(a.maxDrawdown.usd) : undefined}
          tip={t('paper-analytics-max-dd-tip')}
        />
        <Metric
          label={t('paper-analytics-max-daily-dd')}
          value={
            a.maxDailyDrawdown.pct > 0
              ? `-${pct(a.maxDailyDrawdown.pct)}`
              : '0%'
          }
          tone={a.maxDailyDrawdown.pct > 0 ? 'down' : 'muted'}
          note={
            a.maxDailyDrawdown.day !== null && a.maxDailyDrawdown.usd > 0
              ? `${fmtMonthDay(a.maxDailyDrawdown.day)} · ${fmtUsd(a.maxDailyDrawdown.usd)}`
              : undefined
          }
          tip={t('paper-analytics-max-daily-dd-tip')}
        />
        <Metric
          label={t('paper-analytics-win-rate')}
          value={pct(tr.winRatePct)}
          tip={t('paper-analytics-win-rate-tip')}
          note={
            tr.count > 0
              ? t('paper-analytics-wins-losses', {
                  wins: tr.wins,
                  losses: tr.losses,
                  count: tr.count,
                })
              : undefined
          }
        />
        <Metric
          label={t('paper-analytics-profit-factor')}
          value={
            tr.profitFactor === null ? '—' : truncFixed(tr.profitFactor, 2)
          }
          note={
            tr.count > 0
              ? `${fmtSignedUsd(tr.grossProfit)} / ${fmtSignedUsd(-tr.grossLoss)}`
              : undefined
          }
          tip={t('paper-analytics-profit-factor-tip')}
        />
        <Metric
          label={t('paper-analytics-expectancy')}
          value={tr.expectancy === null ? '—' : fmtSignedUsd(tr.expectancy)}
          tone={signTone(tr.expectancy)}
          tip={t('paper-analytics-expectancy-tip')}
        />
        <Metric
          label={t('paper-analytics-avg-hold')}
          value={fmtHold(tr.avgHoldingMs)}
        />
        <Metric
          label={t('paper-analytics-sl-share')}
          value={pct(a.risk.stopLossSharePct)}
          note={
            a.risk.avgRiskPct !== null
              ? `${t('paper-analytics-risk')} ${pct(a.risk.avgRiskPct)} · ${t(
                  'paper-analytics-risk-max',
                  { pct: pct(a.risk.maxRiskPct) },
                )}`
              : undefined
          }
          tip={
            <>
              <div>{t('paper-analytics-sl-share-tip')}</div>
              <div className='mt-1'>{t('paper-analytics-risk-tip')}</div>
            </>
          }
        />
      </div>
      {a.openPositions > 0 && (
        <div className='text-[11px] text-faint'>
          {t('paper-analytics-open-note', { n: a.openPositions })}
        </div>
      )}

      <section className='rounded-lg border border-input p-3.5'>
        <h3 className='mb-2 font-semibold text-[13px]'>
          {t('paper-analytics-costs')}
        </h3>
        <div className='grid grid-cols-1 gap-2 text-[12px] sm:grid-cols-3'>
          {/* One sign convention for all three: what it did to the
              balance, so a cost is negative (the server sends fees and
              slippage as positive costs, funding as the signed amount) */}
          <CostRow
            label={t('paper-analytics-fees')}
            value={fmtCostEffect(-a.costs.fees)}
          />
          <CostRow
            label={t('paper-analytics-funding')}
            value={fmtCostEffect(a.costs.funding)}
            note={t('paper-analytics-funding-note')}
          />
          <CostRow
            label={t('paper-analytics-slippage')}
            value={fmtCostEffect(-a.costs.slippage)}
            note={t('paper-analytics-slippage-note', {
              n: a.costs.slippageFills,
            })}
          />
        </div>
      </section>

      {a.resetClosed.length > 0 && (
        <section className='rounded-lg border border-input p-3.5'>
          <h3 className='mb-2 text-[12px] text-muted-foreground'>
            {t('paper-analytics-reset-closed', { n: a.resetClosed.length })}
          </h3>
          <ul className='divide-y divide-border text-[12px]'>
            {a.resetClosed.map((p) => (
              <li
                key={p.positionId}
                className='flex items-baseline justify-between gap-2 py-1.5'
              >
                <span>
                  <span className='font-semibold'>{p.symbol}</span>
                  <span
                    className={cn(
                      'ml-1.5 text-[10px]',
                      p.side === 'long' ? 'text-up' : 'text-down',
                    )}
                  >
                    {p.side === 'long'
                      ? t('positions-long')
                      : t('positions-short')}
                  </span>
                </span>
                <span className='font-mono text-[11px] text-faint'>
                  {fmtDateMinute(p.openedAt)} → {fmtDateMinute(p.closedAt)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function Metric({
  label,
  value,
  note,
  tip,
  tone = 'muted',
}: {
  label: string;
  value: string;
  note?: string;
  tip?: ReactNode;
  tone?: 'up' | 'down' | 'muted';
}) {
  return (
    <div
      data-metric={label}
      className='rounded-lg border border-input bg-card p-3.5'
    >
      <div className='flex items-center gap-1 text-[11px] text-faint'>
        {label}
        {tip && <InfoTip text={tip} />}
      </div>
      <div
        className={cn(
          'mt-1 font-mono font-semibold text-[17px]',
          tone === 'up' && 'text-up',
          tone === 'down' && 'text-down',
        )}
      >
        {value}
      </div>
      {note ? (
        <div className='mt-0.5 text-[10px] text-faint'>{note}</div>
      ) : null}
    </div>
  );
}

/**
 * A cost line's effect on the balance, signed (negative = cost). Zero —
 * including an amount that truncates to zero, like a −$0.004 slippage —
 * is a bare `$0.00`: `fmtSignedUsd` would print `-$0.00` / `+$0.00`, a sign
 * on nothing (#1930)
 */
export function fmtCostEffect(v: number): string {
  const s = fmtSignedUsd(v);
  return /^[-+]\$0\.00$/.test(s) ? '$0.00' : s;
}

function CostRow({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className='rounded-md bg-secondary/40 px-3 py-2'>
      <div className='flex items-baseline justify-between gap-2'>
        <span className='text-muted-foreground'>{label}</span>
        <span className='font-mono'>{value}</span>
      </div>
      {note && <div className='mt-0.5 text-[10px] text-faint'>{note}</div>}
    </div>
  );
}

// ---------- Equity curve ----------

const W = 600;
const H = 160;
const PAD = 4;

/**
 * The y axis spans at least ±0.5% of the starting equity ($50 on the
 * default $10,000). Scaled to min / max alone, a $1.25 loss filled the
 * whole box and read as a crash (#1930); half a percent is small enough
 * that an ordinary round's swings still show their shape, and large enough
 * that cents of fees stay a ripple near the baseline.
 */
export const MIN_HALF_SPAN_FRAC = 0.005;

type CurvePoint = { ts: number; equity: number };

/** The y domain: the curve's own range, widened to the minimum span */
export function curveDomain(points: readonly CurvePoint[]): {
  lo: number;
  hi: number;
} {
  const ys = points.map((p) => p.equity);
  const start = points[0]?.equity ?? 0;
  const half = Math.abs(start) * MIN_HALF_SPAN_FRAC;
  return {
    lo: Math.min(...ys, start - half),
    hi: Math.max(...ys, start + half),
  };
}

function yOf(eq: number, d: { lo: number; hi: number }, h: number): number {
  return d.hi === d.lo
    ? h / 2
    : PAD + ((d.hi - eq) / (d.hi - d.lo)) * (h - 2 * PAD);
}

/**
 * SVG polyline points for the curve, x by time and y by equity within
 * `curveDomain`. A single point sits mid-width (a zero time range would
 * otherwise divide by zero), a zero-equity flat line mid-height.
 */
export function curvePoints(
  points: readonly CurvePoint[],
  w = W,
  h = H,
): string {
  if (points.length === 0) return '';
  const xs = points.map((p) => p.ts);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const d = curveDomain(points);
  const sx = (ts: number) =>
    x1 === x0 ? w / 2 : PAD + ((ts - x0) / (x1 - x0)) * (w - 2 * PAD);
  return points
    .map((p) => `${sx(p.ts).toFixed(1)},${yOf(p.equity, d, h).toFixed(1)}`)
    .join(' ');
}

/** Labels closer than this (px) would overlap; the less important goes */
const TICK_MIN_GAP = 12;

export type CurveTick = {
  kind: 'start' | 'high' | 'low';
  value: number;
  /** px from the top of an `h`-tall box */
  y: number;
};

/**
 * The y-axis labels: the start (the dashed baseline), the highest and the
 * lowest equity of the round, each at its height. A high / low equal to the
 * start adds nothing and is left out; when two would overlap the start
 * wins, then the extreme further from it.
 */
export function curveTicks(points: readonly CurvePoint[], h = H): CurveTick[] {
  const first = points[0];
  if (!first) return [];
  const d = curveDomain(points);
  const ys = points.map((p) => p.equity);
  const max = Math.max(...ys);
  const min = Math.min(...ys);
  const extremes: CurveTick[] = [];
  if (max > first.equity)
    extremes.push({ kind: 'high', value: max, y: yOf(max, d, h) });
  if (min < first.equity)
    extremes.push({ kind: 'low', value: min, y: yOf(min, d, h) });
  extremes.sort(
    (a, b) =>
      Math.abs(b.value - first.equity) - Math.abs(a.value - first.equity),
  );
  const kept: CurveTick[] = [];
  const start: CurveTick = {
    kind: 'start',
    value: first.equity,
    y: yOf(first.equity, d, h),
  };
  for (const c of [start, ...extremes]) {
    if (kept.every((k) => Math.abs(k.y - c.y) >= TICK_MIN_GAP)) kept.push(c);
  }
  return kept.sort((a, b) => a.y - b.y);
}

/**
 * Hand-drawn SVG, not Vela: Vela is the trading chart (candles from a
 * venue's feed, its own data contract and canvas), and one equity series
 * with a baseline needs none of that — nor a second chart library, which
 * the stack table doesn't have. The line is above / below the starting
 * balance in the up / down colour of the end result, the dashed line is
 * that starting balance. The y labels are HTML over the SVG: the SVG
 * stretches (`preserveAspectRatio='none'`) and would distort text, but its
 * height is fixed at H px, so a label's y in the box is its y on screen.
 */
function EquityCurve({ points }: { points: Analytics['curve'] }) {
  if (points.length < 2) {
    return (
      <div className='py-10 text-center text-[12px] text-faint'>
        {t('paper-analytics-curve-empty')}
      </div>
    );
  }
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return null;
  const ys = points.map((p) => p.equity);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  // The baseline (starting balance) as a y in the same scale
  const base = yOf(first.equity, curveDomain(points), H);
  const up = last.equity >= first.equity;
  return (
    <figure className='mt-2'>
      <div className='relative'>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio='none'
          className='h-40 w-full'
          role='img'
          aria-label={t('paper-analytics-curve-label', {
            from: fmtUsd(first.equity),
            to: fmtUsd(last.equity),
            low: fmtUsd(lo),
            high: fmtUsd(hi),
          })}
        >
          <line
            x1={0}
            x2={W}
            y1={base}
            y2={base}
            strokeDasharray='4 4'
            strokeWidth={1}
            vectorEffect='non-scaling-stroke'
            className='stroke-current text-border'
          />
          <polyline
            points={curvePoints(points)}
            fill='none'
            strokeWidth={1.5}
            strokeLinejoin='round'
            vectorEffect='non-scaling-stroke'
            className={cn('stroke-current', up ? 'text-up' : 'text-down')}
          />
        </svg>
        <div aria-hidden className='pointer-events-none absolute inset-0'>
          {curveTicks(points).map((tk) => (
            <span
              key={tk.kind}
              data-curve-tick={tk.kind}
              style={{ top: tk.y }}
              className='absolute left-0 -translate-y-1/2 rounded-sm bg-card/80 px-1 font-mono text-[10px] text-faint'
            >
              {fmtUsd(tk.value)}
            </span>
          ))}
        </div>
      </div>
      {/* Start and end time; the equity range is on the y labels now, which
          also leaves two items that fit side by side on a phone */}
      <figcaption className='mt-1 flex flex-wrap justify-between gap-x-3 font-mono text-[10px] text-faint'>
        <span>{fmtDateMinute(first.ts)}</span>
        <span>
          {fmtDateMinute(last.ts)} · {fmtUsd(last.equity)}
        </span>
      </figcaption>
    </figure>
  );
}
