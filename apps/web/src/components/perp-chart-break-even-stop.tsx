import { displaySymbol } from '@hoko/schemas';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { toast } from 'react-toastify';
import type { MessageKey } from '@/i18n';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import { type PriceLevel, positionIdentity } from '@/lib/chart-overlays';
import { fmtSize, parsePerpSymbol } from '@/lib/perp-format';
import { positionCtxOf } from '@/lib/perp-leg-drafts';
import { seedProtection } from '@/lib/perp-protection-set';
import { limitOrderPrice } from '@/lib/position-tpsl-rules';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import { labelOf } from '@/lib/trigger-source-labels';
import {
  type BreakEvenStopBlock,
  type BreakEvenStopPlan,
  planBreakEvenStop,
} from '@/lib/vela/break-even-stop';
import { planLegAmend } from '@/lib/vela/tpsl-amend';
import {
  type ChartPosition,
  dragOutDraft,
  newLegSource,
  refPriceOf,
} from '@/lib/vela/tpsl-drag';
import { breakEvenClosePrice } from './close-perp-position-dialog';
import { ConfirmDetail } from './confirm-detail';
import { ModalSheet } from './modal-sheet';

const BLOCK_TEXT = {
  'not-past': 'perp-chart-break-even-stop-not-past',
  'no-price': 'perp-chart-break-even-stop-no-price',
  unread: 'perp-chart-break-even-stop-unread',
  already: 'perp-chart-break-even-stop-already',
  staged: 'perp-chart-break-even-stop-staged',
  trailing: 'perp-chart-break-even-stop-trailing',
  paused: 'perp-chart-break-even-stop-paused',
  backstop: 'perp-chart-break-even-stop-backstop',
  liquidation: 'perp-chart-break-even-stop-liquidation',
  busy: 'perp-chart-break-even-stop-busy',
} satisfies Record<BreakEvenStopBlock, MessageKey>;

/**
 * "保本止损" (Break-even stop, #2527) in the touch position menu and on the
 * desktop entry line (#2541): whether it's offered, and its confirm dialog. Criteria in lib/vela/break-even-stop.ts.
 * Submits nothing itself: `place` / `move` are the chart's drag-out and amend
 * hosts, which own the request, the in-flight lines and the failures.
 */
export function useChartBreakEvenStop({
  tick,
  positions,
  protection,
  stale,
  busy,
  place,
  move,
}: {
  tick: string | undefined;
  positions: readonly ChartPosition[];
  /** Every protection line, whether or not the TP/SL layer is drawn */
  protection: readonly PriceLevel[];
  stale: boolean;
  /** A protection change of this position is pending / in flight */
  busy: (who: string) => boolean;
  /** Both return false when the host didn't take it (busy elsewhere) */
  place: (who: string, price: number) => boolean;
  move: (key: string, price: number, how: 'direct' | 'editor') => boolean;
}): {
  /** `blocked` = listed but greyed, with the reason; `price` = where to */
  itemOf: (who: string) => {
    listed: boolean;
    blocked?: string;
    price?: number;
  };
  open: (who: string) => void;
  dialogs: ReactNode;
} {
  const [asking, setAsking] = useState<string | null>(null);
  const find = (who: string) =>
    positions.find((p) => positionIdentity(p) === who);
  const planOf = (who: string): BreakEvenStopPlan => {
    const position = find(who);
    // Tick not loaded yet: no grid to put the price on (submit prints it
    // with the tick's decimals), so nothing to offer
    if (!position || !(Number(tick) > 0)) return { kind: 'none' };
    return planBreakEvenStop({
      position,
      who,
      price: breakEvenClosePrice(position, Number(tick), decimalsOf(tick)),
      levels: protection,
      busy: busy(who),
    });
  };
  const blockedText = (plan: BreakEvenStopPlan) =>
    plan.kind === 'blocked'
      ? t(BLOCK_TEXT[plan.reason])
      : stale
        ? t('perp-chart-break-even-stop-no-price')
        : undefined;

  /**
   * Handed to the host? `busy` is per position, but a host takes one change
   * at a time across positions, so it can still refuse (PR #2530 review):
   * said here, and the dialog stays open to try again
   */
  const submit = (who: string, plan: BreakEvenStopPlan): boolean => {
    if (plan.kind === 'none' || plan.kind === 'blocked') return false;
    const taken =
      plan.kind === 'place'
        ? place(who, plan.price)
        : move(
            plan.level.key,
            plan.price,
            plan.kind === 'move' ? 'direct' : 'editor',
          );
    if (!taken) toast.info(t('perp-chart-break-even-stop-not-taken'));
    else if (plan.kind === 'editor')
      toast.info(t('perp-chart-break-even-stop-partial'));
    return taken;
  };

  const position = asking === null ? undefined : find(asking);
  const gone = asking !== null && position === undefined;
  useEffect(() => {
    if (!gone) return;
    setAsking(null);
    toast.info(t('perp-chart-position-gone'));
  }, [gone]);

  let dialogs: ReactNode = null;
  if (asking !== null && position) {
    // Re-planned on every render: price may fall back past break-even, or
    // the stop change elsewhere, while the dialog is open
    const plan = planOf(asking);
    dialogs = (
      <BreakEvenStopConfirm
        position={position}
        tick={tick}
        plan={plan}
        // `none` with the dialog open = the exchange stopped giving a
        // break-even price (or the tick went): there's no price to set
        blocked={
          plan.kind === 'none'
            ? t('perp-chart-break-even-stop-no-price')
            : blockedText(plan)
        }
        onConfirm={() => {
          if (submit(asking, plan)) setAsking(null);
        }}
        onClose={() => setAsking(null)}
      />
    );
  }

  return {
    itemOf: (who) => {
      const plan = planOf(who);
      const blocked = blockedText(plan);
      return {
        listed: plan.kind !== 'none',
        ...(blocked === undefined ? {} : { blocked }),
        ...('price' in plan ? { price: plan.price } : {}),
      };
    },
    open: (who) => {
      const plan = planOf(who);
      const blocked = blockedText(plan);
      if (blocked !== undefined) toast.info(blocked);
      // The editor is its own confirmation
      else if (plan.kind === 'editor') submit(who, plan);
      else if (plan.kind !== 'none') setAsking(who);
    },
    dialogs,
  };
}

function BreakEvenStopConfirm({
  position: p,
  tick,
  plan,
  blocked,
  onConfirm,
  onClose,
}: {
  position: ChartPosition;
  tick: string | undefined;
  plan: BreakEvenStopPlan;
  /** Can't be done any more (price moved back…): why; confirm disabled */
  blocked: string | undefined;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const triggers = useActivityTriggerOrders('perp');
  const { base } = parsePerpSymbol(p.ref.symbol);
  const level =
    plan.kind === 'move' || plan.kind === 'editor' ? plan.level : undefined;
  const price =
    plan.kind === 'none' || plan.kind === 'blocked' ? undefined : plan.price;
  const src = level ? (level.source ?? 'mark') : newLegSource('sl');
  const ref = refPriceOf(p, src);
  /**
   * How the stop will fill, read off the draft the host will submit. A new
   * stop's is the new-rule default (`dragOutDraft`). A moved stop keeps its
   * own execution (a limit moves along with the trigger), which only the
   * protection set knows; until that is read there's nothing true to say, so
   * confirm waits
   */
  const leg = level?.leg;
  const fill = useMemo(():
    | { exec: 'market' }
    | { exec: 'limit'; limit: string }
    | undefined => {
    if (price === undefined) return undefined;
    const ctx = positionCtxOf(p);
    const trigger = price.toFixed(decimalsOf(tick));
    const draft = () => {
      if (!leg) return dragOutDraft('sl', trigger, ctx);
      if (!triggers.data) return undefined;
      const seed = seedProtection(p, triggers.data, ctx);
      const amended = planLegAmend({ seed, leg, trigger, ctx });
      return amended.kind === 'ok'
        ? amended.drafts.find((x) => x.id === amended.id)
        : undefined;
    };
    const d = draft();
    if (!d) return undefined;
    return d.exec === 'limit'
      ? { exec: 'limit', limit: limitOrderPrice(d) }
      : { exec: 'market' };
  }, [leg, triggers.data, price, p, tick]);

  const srcName = labelOf({ source: src });
  const rows: [string, string][] = [
    [
      displaySymbol(p.ref.symbol),
      p.side === 'long' ? t('positions-long') : t('positions-short'),
    ],
    [t('perp-position-size'), `${fmtSize(p.quantity)} ${base}`],
  ];
  if (price !== undefined) {
    rows.push([
      t('perp-stop-loss'),
      level
        ? `${fmtPrice(level.price, tick)} → ${fmtPrice(price, tick)}`
        : t('perp-chart-break-even-stop-new', { v0: fmtPrice(price, tick) }),
    ]);
    if (ref !== undefined) {
      rows.push([
        srcName,
        t('perp-chart-break-even-stop-distance', {
          v0: fmtPrice(ref, tick),
          // Truncated, not rounded: never shown farther than it is
          v1: (
            Math.floor((Math.abs(ref - price) / ref) * 10_000) / 100
          ).toFixed(2),
        }),
      ]);
    }
    if (fill) {
      rows.push([
        t('perp-chart-break-even-stop-fill'),
        fill.exec === 'limit'
          ? t('perp-chart-break-even-stop-fill-limit', {
              v0: fmtPrice(fill.limit, tick),
            })
          : t('perp-chart-break-even-stop-fill-market'),
      ]);
    }
  }
  return (
    <ModalSheet onClose={onClose} className='md:w-100'>
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='pr-8 font-semibold text-sm'>
          {t('perp-chart-break-even-stop-title')}
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {t('perp-chart-break-even-stop-intro')}
        </div>
        <ConfirmDetail rows={rows} />
        <div className='flex flex-col gap-1 text-[11px] text-muted-foreground leading-snug'>
          {blocked !== undefined ? (
            <div className='text-warning'>{blocked}</div>
          ) : price !== undefined && fill ? (
            <>
              <div>
                {fill.exec === 'limit'
                  ? t('perp-chart-break-even-stop-hint-limit', {
                      v0: srcName,
                      v1: fmtPrice(price, tick),
                      v2: fmtPrice(fill.limit, tick),
                    })
                  : t('perp-chart-break-even-stop-hint-market', {
                      v0: srcName,
                      v1: fmtPrice(price, tick),
                    })}
              </div>
              <div>{t('perp-chart-break-even-stop-once')}</div>
            </>
          ) : (
            <div>{t('perp-chart-tpsl-loading')}</div>
          )}
        </div>
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
          >
            {t('perp-not-now')}
          </button>
          <button
            type='button'
            disabled={blocked !== undefined || fill === undefined}
            onClick={onConfirm}
            className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-110 disabled:opacity-60'
          >
            {t('perp-chart-break-even-stop-confirm')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
