import {
  type ActivityOrder,
  type ExchangeId,
  type PerpPanelPosition,
  type PerpPlanOrder,
  planTpslUnreadable,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import {
  firstToExpire,
  fmtHeld,
  type LadderInfo,
  type OrderEffect,
  type OrderGroupInfo,
  orderIntent,
  type PlanOrderInfo,
  type PositionInfo,
  planOrderInfo,
  positionInfo,
} from '@/lib/chart-line-info';
import {
  fmtRatioPct,
  type PriceLevel,
  positionIdentity,
} from '@/lib/chart-overlays';
import { ladderPreviewText } from '@/lib/ladder-preview';
import {
  fmtCcyAmount,
  fmtPct,
  fmtSignedUsd,
  fmtSize,
  fmtUsd,
  parsePerpSymbol,
  perpTifBadge,
} from '@/lib/perp-format';
import { breakevenOnOf, ladderOnOf } from '@/lib/perp-protection-set';
import { fmtPrice } from '@/lib/price-format';
import { truncFixed } from '@/lib/truncate';
import type { LabelAnchor } from '@/lib/vela/chart-trading';
import { planOfLineKey } from '@/lib/vela/plan-lines';
import { positionOfEntryKey } from '@/lib/vela/position-lines';
import { RealizedPnlHintBody, realizedPnlBreakdown } from './realized-pnl';
import { planTtl, TtlRemaining } from './ttl-remaining';

/**
 * Info cards on the basic chart's entry line and resting-order lines: the
 * mouse over a line's **price label body** (not ×, not ⇅ / TP / SL — the
 * card would cover the button the pointer is heading for) shows one,
 * anchored on the label like the TP/SL estimated-PnL popover
 * (perp-chart-tpsl-pnl). Touch has no hover: the rows go into the tap menus
 * instead (ChartTapMenu for the entry line, OrderActionDialog for orders),
 * the same components.
 *
 * Numbers come from lib/chart-line-info; a row whose data the exchange didn't
 * return is left out, never filled with a guess.
 */

/** The floating card: fixed on body, out of the chart's pointer path */
export function LineInfoCard({
  anchor,
  children,
}: {
  anchor: LabelAnchor;
  children: ReactNode;
}) {
  // Right edges aligned with the label (drawn on the chart's right side).
  // The card is a dozen rows tall: below the label in the top half of the
  // viewport, above it in the bottom half
  const below = anchor.top < window.innerHeight / 2;
  return createPortal(
    <div
      role='tooltip'
      className='pointer-events-none fixed z-50 w-80 rounded-md border border-border bg-popover p-2.5 text-[11px] text-popover-foreground shadow-lg'
      style={{
        right: Math.max(8, window.innerWidth - anchor.right),
        ...(below
          ? { top: anchor.bottom + 6 }
          : { bottom: window.innerHeight - anchor.top + 6 }),
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

function Row({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className='flex items-baseline justify-between gap-4'>
      <span className='shrink-0 text-muted-foreground'>{label}</span>
      <span className={cn('text-right font-mono', className)}>{children}</span>
    </div>
  );
}

const tone = (v: number) => (v > 0 ? 'text-up' : v < 0 ? 'text-down' : '');
/** Fraction → `+5.00%` */
const pct = (f: number) => fmtPct(f * 100);

/** Entry-line card / tap-menu rows */
export function PositionInfoRows({
  info,
  position,
  tick,
  base,
}: {
  info: PositionInfo;
  position: PerpPanelPosition;
  tick: string | undefined;
  base: string;
}) {
  const { quote } = parsePerpSymbol(position.ref.symbol);
  const realized = realizedPnlBreakdown({
    total: position.realizedPnlUsd ?? position.realizedPnl,
    parts: position.realizedPnlParts,
    epsilon: 0.00005,
  });
  const mode =
    info.marginMode === undefined
      ? undefined
      : t(
          info.marginMode === 'cross'
            ? 'positions-cross'
            : 'positions-isolated',
        );
  const p = info.protection;
  return (
    <div className='flex flex-col gap-1'>
      {info.liq ? (
        <Row label={t('perp-chart-est-liq')} className='text-down'>
          {fmtPrice(info.liq.price, tick)}
          {info.liq.distance !== undefined ? (
            <span className='ml-1.5 text-muted-foreground'>
              {t('perp-chart-info-liq-distance', {
                v: `${truncFixed(info.liq.distance * 100, 2)}%`,
              })}
            </span>
          ) : null}
        </Row>
      ) : null}
      {info.liq?.cross ? (
        <div className='text-right text-[10px] text-faint'>
          {t('perp-chart-info-liq-cross')}
        </div>
      ) : null}
      {mode !== undefined || info.leverage !== undefined ? (
        <Row label={t('perp-chart-info-mode')}>
          {[mode, info.leverage !== undefined ? `${info.leverage}x` : undefined]
            .filter(Boolean)
            .join(' ')}
        </Row>
      ) : null}
      {info.marginUsed !== undefined ? (
        <Row label={t('perp-chart-info-margin')}>
          {fmtCcyAmount(info.marginUsed, quote, { min: 2, max: 4 })}
        </Row>
      ) : null}
      <Row label={t('perp-chart-info-size')}>
        {fmtSize(info.quantity)} {base}
        {info.contracts !== undefined ? (
          <span className='ml-1.5 text-muted-foreground'>
            {t('perp-chart-info-contracts', { v: fmtSize(info.contracts) })}
          </span>
        ) : null}
      </Row>
      {info.notional !== undefined ? (
        <Row label={t('perp-chart-info-notional')}>{fmtUsd(info.notional)}</Row>
      ) : null}
      <Row label={t('perp-chart-info-entry-mark')}>
        {fmtPrice(info.entry, tick)}
        {info.mark !== undefined ? (
          <>
            {' / '}
            {fmtPrice(info.mark, tick)}
            {info.markVsEntry !== undefined ? (
              <span
                className={cn(
                  'ml-1.5',
                  tone(info.markVsEntry * (position.side === 'long' ? 1 : -1)),
                )}
              >
                {pct(info.markVsEntry)}
              </span>
            ) : null}
          </>
        ) : null}
      </Row>
      {info.breakEven !== undefined ? (
        <Row label={t('perp-chart-info-break-even')}>
          {fmtPrice(info.breakEven, tick)}
        </Row>
      ) : null}
      <Row label={t('perp-chart-info-protection')}>
        {t('perp-chart-info-protection-v', { tp: p.tp, sl: p.sl })}
        {p.breakevenOn
          ? ` · ${
              p.ladder?.rung
                ? t('perp-chart-info-breakeven-ladder-rung', {
                    rung: p.ladder.rung,
                  })
                : p.ladder
                  ? t('perp-chart-info-breakeven-ladder')
                  : t('perp-chart-info-breakeven-on')
            }`
          : ''}
      </Row>
      {p.ladder?.next ? (
        <Row label={t('perp-chart-info-ladder-next')}>
          <span className='text-warning'>
            {ladderPreviewText(p.ladder.next, tick)}
          </span>
        </Row>
      ) : null}
      {p.sl === 0 && p.backstop ? (
        <div className='text-muted-foreground'>
          {t('perp-chart-info-no-sl-backstop')}
        </div>
      ) : p.sl === 0 ? (
        <div
          role='alert'
          className='rounded-sm bg-destructive/10 px-1.5 py-1 font-medium text-destructive'
        >
          {t('perp-chart-info-no-sl')}
        </div>
      ) : null}
      {info.heldMs !== undefined ? (
        <Row label={t('perp-chart-info-held')}>{fmtHeld(info.heldMs)}</Row>
      ) : null}
      {realized ? (
        <div className='mt-1 border-border border-t pt-1.5'>
          <RealizedPnlHintBody
            breakdown={realized}
            format={(v) => fmtCcyAmount(v, quote, { min: 4, max: 8 })}
          />
        </div>
      ) : null}
    </div>
  );
}

function intentText(o: Pick<ActivityOrder, 'side' | 'reduceOnly'>): string {
  const { open, posSide } = orderIntent(o);
  const long = posSide === 'long';
  return t(
    open
      ? long
        ? 'perp-chart-info-open-long'
        : 'perp-chart-info-open-short'
      : long
        ? 'perp-chart-info-close-long'
        : 'perp-chart-info-close-short',
  );
}

function tifText(tif: ActivityOrder['timeInForce']): string | undefined {
  if (tif === 'gtc') return t('perp-chart-info-gtc');
  if (tif === 'postOnly') return t('perp-post-only');
  return perpTifBadge(tif);
}

/** One order's short description: intent · reduce-only · TIF */
function orderKindText(o: ActivityOrder): string {
  return [
    intentText(o),
    ...(o.reduceOnly ? [t('perp-chart-info-reduce-only')] : []),
    ...(tifText(o.timeInForce) ? [tifText(o.timeInForce)] : []),
  ].join(' · ');
}

function tpslText(o: ActivityOrder, tick: string | undefined): string {
  const legs = (o.perpTpsl ?? []).filter((l) => l.registered !== false);
  if (legs.length === 0) return t('perp-chart-info-tpsl-none');
  return legs
    .map(
      (l) =>
        `${t(l.leg === 'takeProfit' ? 'perp-chart-tp' : 'perp-chart-sl')} ${fmtPrice(l.triggerPrice, tick)}`,
    )
    .join(' · ');
}

/** Resting-order card / tap-dialog rows (a same-price group adds up) */
export function OrderInfoRows({
  info,
  orders,
  tick,
  base,
}: {
  info: OrderGroupInfo;
  orders: readonly ActivityOrder[];
  tick: string | undefined;
  base: string;
}) {
  const kinds = [...new Set(orders.map(orderKindText))];
  const tpsl = [...new Set(orders.map((o) => tpslText(o, tick)))];
  const ttl = firstToExpire(orders);
  const quote = orders[0] ? parsePerpSymbol(orders[0].ref.symbol).quote : '';
  const e = info.effect;
  return (
    <div className='flex flex-col gap-1'>
      <div className='font-medium'>
        {kinds.length === 1 ? kinds[0] : kinds.join(' / ')}
      </div>
      {info.count > 1 ? (
        <div className='text-[10px] text-faint'>
          {t('perp-chart-info-orders-n', { n: info.count })}
        </div>
      ) : null}
      {ttl ? (
        <Row label={t('perp-chart-info-auto-cancel')}>
          <TtlRemaining createdTs={ttl.createdTs} ttlMinutes={ttl.ttlMinutes} />
        </Row>
      ) : null}
      <Row label={t('perp-chart-info-size')}>
        {fmtSize(String(info.quantity))} {base}
      </Row>
      {info.filled > 0 ? (
        <Row label={t('perp-chart-info-filled')}>
          {fmtSize(String(info.filled))} {base}
        </Row>
      ) : null}
      <Row label={t('perp-chart-info-notional')}>{fmtUsd(info.notional)}</Row>
      {info.distance !== undefined ? (
        <Row label={t('perp-chart-info-distance')}>{pct(info.distance)}</Row>
      ) : null}
      {info.margin !== undefined ? (
        <Row label={t('perp-chart-info-frozen')}>
          {t('perp-chart-info-approx', {
            v: fmtCcyAmount(info.margin, quote, { min: 2, max: 4 }),
          })}
        </Row>
      ) : null}
      {info.leverages.length ? (
        <Row label={t('perp-chart-info-leverage')}>
          {info.leverages.map((l) => `${l}x`).join(' / ')}
        </Row>
      ) : null}
      <Row label={t('perp-chart-info-tpsl')}>{tpsl.join(' / ')}</Row>
      {e ? <AfterFillRow effect={e} tick={tick} base={base} /> : null}
    </div>
  );
}

/** "成交后" (After fill): est. PnL of a close, or the position an open makes */
function AfterFillRow({
  effect: e,
  tick,
  base,
}: {
  effect: OrderEffect;
  tick: string | undefined;
  base: string;
}) {
  return (
    <Row
      label={t('perp-chart-info-after-fill')}
      className={e.kind === 'close' ? tone(e.est.gross) : undefined}
    >
      {e.kind === 'close'
        ? t('perp-chart-info-close-est', {
            v: `${fmtSignedUsd(e.est.gross)}${
              e.est.ratio === undefined ? '' : ` (${pct(e.est.ratio)})`
            }`,
          })
        : t('perp-chart-info-open-after', {
            avg: fmtPrice(e.avg, tick),
            qty: `${fmtSize(String(e.quantity))} ${base}`,
          })}
    </Row>
  );
}

function planIntentText(intent: PlanOrderInfo['intent']): string {
  if (!intent) return t('perp-chart-info-plan');
  const long = intent.posSide === 'long';
  return t(
    intent.open
      ? long
        ? 'perp-chart-info-plan-open-long'
        : 'perp-chart-info-plan-open-short'
      : long
        ? 'perp-chart-info-plan-close-long'
        : 'perp-chart-info-plan-close-short',
  );
}

function sourceText(source: PlanOrderInfo['source']): string {
  return t(
    source === 'mark'
      ? 'order-mark-price'
      : source === 'index'
        ? 'perp-index-price'
        : 'perp-last-price',
  );
}

/**
 * The attached-TP/SL value: each drawn leg (staged ones with their share),
 * "· 平台" when Hoko carries them, the missing ones flagged; with nothing
 * drawn, Bitget's "can't read" is not "none" (planTpslUnreadable: can't
 * read ≠ doesn't exist)
 */
function planTpslText(
  info: PlanOrderInfo,
  exchange: string,
  tick: string | undefined,
): { text: string; danger: boolean } {
  const legs = info.legs.map(
    (l) =>
      `${t(l.side === 'tp' ? 'perp-chart-tp' : 'perp-chart-sl')} ${fmtPrice(l.price, tick)}${
        l.ratioPct ? ` (${fmtRatioPct(l.ratioPct)}%)` : ''
      }`,
  );
  const missing = info.missing.length
    ? t('perp-chart-info-tpsl-missing', {
        v: info.missing
          .map((m) => t(m === 'takeProfit' ? 'perp-chart-tp' : 'perp-chart-sl'))
          .join(' / '),
      })
    : undefined;
  if (legs.length === 0 && !missing) {
    return {
      text: planTpslUnreadable(exchange)
        ? t('perp-chart-info-tpsl-unreadable')
        : t('perp-chart-info-tpsl-none'),
      danger: false,
    };
  }
  return {
    text: [
      ...legs,
      ...(legs.length && info.carrier === 'platform' ? [t('perp-hoko')] : []),
      ...(missing ? [missing] : []),
    ].join(' · '),
    danger: missing !== undefined,
  };
}

/**
 * Plan-order card / tap-menu rows (2026-11-13): the resting-order card's
 * reading with the trigger in place of the limit price — what fires it, what
 * it becomes, how far the price is, and what follows the fill
 */
export function PlanInfoRows({
  info,
  exchange,
  quote,
  tick,
  base,
  ttl,
}: {
  info: PlanOrderInfo;
  exchange: string;
  quote: string;
  tick: string | undefined;
  base: string;
  ttl?: ReturnType<typeof planTtl>;
}) {
  const mode =
    info.marginMode === undefined
      ? undefined
      : t(
          info.marginMode === 'cross'
            ? 'positions-cross'
            : 'positions-isolated',
        );
  const tpsl = planTpslText(info, exchange, tick);
  return (
    <div className='flex flex-col gap-1'>
      <div className='font-medium'>
        {planIntentText(info.intent)}
        {info.paused ? (
          <span className='ml-1.5 text-warning'>· {t('misc-paused')}</span>
        ) : null}
      </div>
      {ttl ? (
        <Row label={t('perp-chart-info-auto-cancel')}>
          <TtlRemaining {...ttl} />
        </Row>
      ) : null}
      <Row label={t('perp-chart-info-trigger')}>
        {fmtPrice(info.trigger, tick)} · {sourceText(info.source)}
      </Row>
      <Row label={t('perp-chart-info-on-trigger')}>
        {info.limit !== undefined
          ? `${t('order-limit')} ${fmtPrice(info.limit, tick)}`
          : t('order-market')}
      </Row>
      {info.distance !== undefined ? (
        <Row label={t('perp-chart-info-distance')}>{pct(info.distance)}</Row>
      ) : null}
      <Row label={t('perp-chart-info-size')}>
        {fmtSize(String(info.quantity))} {base}
      </Row>
      <Row label={t('perp-chart-info-notional')}>
        {info.execution === 'market'
          ? t('perp-chart-info-approx', { v: fmtUsd(info.notional) })
          : fmtUsd(info.notional)}
      </Row>
      {mode !== undefined || info.leverage !== undefined ? (
        <Row label={t('perp-chart-info-mode')}>
          {[mode, info.leverage !== undefined ? `${info.leverage}x` : undefined]
            .filter(Boolean)
            .join(' · ')}
        </Row>
      ) : null}
      {info.margin !== undefined ? (
        <Row label={t('perp-chart-info-margin-once-filled')}>
          {t('perp-chart-info-approx', {
            v: fmtCcyAmount(info.margin, quote, { min: 2, max: 4 }),
          })}
        </Row>
      ) : null}
      <Row
        label={t('perp-chart-info-tpsl')}
        className={tpsl.danger ? 'text-destructive' : undefined}
      >
        {tpsl.text}
      </Row>
      {info.effect ? (
        <AfterFillRow effect={info.effect} tick={tick} base={base} />
      ) : null}
    </div>
  );
}

/**
 * Hover state for one kind of line: which key, where its label is, the
 * chart's current price at that moment. `show` is handed the key and says
 * whether a card exists for it (so a key without data closes the card)
 */
export function useLabelHoverCard(has: (key: string) => boolean): {
  shown: { key: string; anchor: LabelAnchor; ref?: number } | null;
  labelHover: (
    key: string | undefined,
    anchor?: LabelAnchor,
    ref?: number,
  ) => void;
} {
  const [shown, setShown] = useState<{
    key: string;
    anchor: LabelAnchor;
    ref?: number;
  } | null>(null);
  const labelHover = (
    key: string | undefined,
    anchor?: LabelAnchor,
    ref?: number,
  ) =>
    setShown((s) => {
      if (!key || !anchor || !has(key)) return s === null ? s : null;
      return s?.key === key
        ? s
        : { key, anchor, ...(ref !== undefined ? { ref } : {}) };
    });
  return { shown, labelHover };
}

/**
 * Host of the entry-line card (desktop hover) and its rows in the touch tap
 * menu. Breakeven on/off reads the conditional-order query the chart already
 * holds (same key, same cache; `breakevenOnOf` matches by conditional id, so
 * no account filter is needed)
 */
export function useChartPositionInfo({
  positions,
  protection,
  tick,
  base,
}: {
  positions: readonly PerpPanelPosition[];
  protection: readonly PriceLevel[];
  tick: string | undefined;
  base: string;
}): {
  labelHover: (
    key: string | undefined,
    anchor?: LabelAnchor,
    ref?: number,
  ) => void;
  card: ReactNode;
  /** The rows for an entry line's key (tap menu); undefined for other keys */
  rowsFor: (key: string) => ReactNode | undefined;
} {
  const triggers = useActivityTriggerOrders('perp').data;
  const positionOf = (key: string) => {
    const who = positionOfEntryKey(key);
    return who === undefined
      ? undefined
      : positions.find((p) => positionIdentity(p) === who);
  };
  const { shown, labelHover } = useLabelHoverCard(
    (key) => positionOf(key) !== undefined,
  );
  const rowsFor = (key: string) => {
    const p = positionOf(key);
    if (!p) return undefined;
    const info = positionInfo(
      p,
      protection,
      breakevenOnOf(p, triggers),
      Date.now(),
      ladderInfoOf(p, triggers, protection),
    );
    return (
      <PositionInfoRows info={info} position={p} tick={tick} base={base} />
    );
  };
  const rows = shown ? rowsFor(shown.key) : undefined;
  const card =
    shown && rows ? (
      <LineInfoCard anchor={shown.anchor}>{rows}</LineInfoCard>
    ) : null;
  return { labelHover, card, rowsFor };
}

/**
 * The ladder (#2232) of a position for its card: on, and the highest rung its
 * stops were moved for (`ladderRungApplied` on the views)
 */
function ladderInfoOf(
  p: Parameters<typeof ladderOnOf>[0] & PerpPanelPosition,
  triggers: Parameters<typeof ladderOnOf>[1],
  protection: readonly PriceLevel[],
): LadderInfo | undefined {
  if (!ladderOnOf(p, triggers)) return undefined;
  // The preview line protectionLevels drew for this position (#2244): one
  // computation for the line, its hover and this row
  const who = positionIdentity(p);
  const next = protection.find(
    (l) => l.kind === 'ladderNext' && l.who === who,
  )?.ladderNext;
  const ids = new Set([
    ...(p.platformTpsl ?? []).map((l) => l.conditionalId),
    ...(p.platformBackstops ?? []).map((b) => b.conditionalId),
  ]);
  const rung = Math.max(
    0,
    ...(triggers?.platformSide ?? [])
      .filter((v) => ids.has(v.id))
      .map((v) => v.ladderRungApplied ?? 0),
  );
  return { ...(rung > 0 ? { rung } : {}), ...(next ? { next } : {}) };
}

/**
 * Host of the plan-order line card (desktop hover over the label body) and
 * its rows in the touch tap menu (2026-11-13). Keys `plan:…`; the attached
 * TP/SL lines (`plan-tpsl:…`) get no card. `ref` (the chart's current price)
 * only comes with a hover, so the tap rows leave out the distance
 */
export function useChartPlanInfo({
  plans,
  positions,
  exchange,
  feeRate,
  tick,
  base,
}: {
  plans: readonly PerpPlanOrder[];
  positions: readonly PerpPanelPosition[];
  exchange: ExchangeId | undefined;
  /** The account's real taker rate (#2225); undefined = default tier */
  feeRate?: number | undefined;

  tick: string | undefined;
  base: string;
}): {
  labelHover: (
    key: string | undefined,
    anchor?: LabelAnchor,
    ref?: number,
  ) => void;
  card: ReactNode;
  rowsFor: (key: string, ref?: number) => ReactNode | undefined;
} {
  const planOf = (key: string) => {
    const id = planOfLineKey(key);
    return id === undefined
      ? undefined
      : plans.find((p) => p.planOrderId === id);
  };
  const { shown, labelHover } = useLabelHoverCard(
    (key) => exchange !== undefined && planOf(key) !== undefined,
  );
  const rowsFor = (key: string, ref?: number) => {
    const p = planOf(key);
    if (!p || !exchange) return undefined;
    const info = planOrderInfo(p, positions, ref, exchange, feeRate);
    if (!info) return undefined;
    return (
      <PlanInfoRows
        info={info}
        exchange={exchange}
        quote={parsePerpSymbol(p.symbol).quote}
        tick={tick}
        base={base}
        ttl={planTtl(p)}
      />
    );
  };
  const rows = shown ? rowsFor(shown.key, shown.ref) : undefined;
  const card =
    shown && rows ? (
      <LineInfoCard anchor={shown.anchor}>{rows}</LineInfoCard>
    ) : null;
  return { labelHover, card, rowsFor };
}
