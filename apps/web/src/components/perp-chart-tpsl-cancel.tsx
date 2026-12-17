import type { ExchangeId, PerpPanelPosition } from '@hoko/schemas';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import { type PriceLevel, positionIdentity } from '@/lib/chart-overlays';
import { needsConfirmNow } from '@/lib/confirm-prefs';
import { positionCtxOf } from '@/lib/perp-leg-drafts';
import {
  PerpRequestError,
  usePerpPriceGrid,
  useSetPerpProtection,
} from '@/lib/perp-orders';
import {
  breakevenOnOf,
  ladderOnOf,
  protectionRequest,
  seedProtection,
  tpFilledOf,
} from '@/lib/perp-protection-set';
import { fmtPrice } from '@/lib/price-format';
import {
  cancelCoverageNotes,
  cancelToastText,
  legCancellable,
  planLegCancel,
} from '@/lib/protection-cancel';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import { IN_FLIGHT_TIMEOUT_MS } from '@/lib/vela/order-lines';
import { ModalSheet } from './modal-sheet';

/**
 * Host side of the perp chart TP/SL line × (#1045, epic #1041).
 *
 * Cancel reuses the same request as "delete this leg and submit" in the
 * protection-set editor (#954) (lib/protection-cancel.ts builds the parts,
 * `protectionRequest` + `useSetPerpProtection` submit); the server dispatches
 * by carrier — no new path.
 *
 * Confirmation (#1039): canceling a **stop-loss** always confirms
 * (`cancel-stop-loss` can't be turned off); canceling a take-profit is
 * governed by the "撤止盈" (Cancel TP) toggle (`cancel-take-profit`) — but
 * the dialog still shows when the other leg is canceled along with it
 * (Bitget attached) or breakeven would be turned off, since the user can't
 * see either when tapping ×. Accepted ≠ effective: after submit the line
 * reads "撤单中…" (Canceling…) until it disappears from the protection list
 * or 20s times out. Desktop only: small screens are read-only.
 */
export function useChartTpslCancel({
  exchange,
  tick,
  positions,
  protection,
  stale,
  readOnly,
}: {
  exchange: ExchangeId | undefined;
  tick: string | undefined;
  positions: readonly PerpPanelPosition[];
  /**
   * TP/SL lines drawn on the chart (output of protectionLevels, with leg /
   * who)
   */
  protection: readonly PriceLevel[];
  stale: boolean;
  readOnly: boolean;
}): {
  decorate: (lines: readonly OrderLineDraw[]) => OrderLineDraw[];
  /**
   * × tapped on a TP/SL line (key is the line's key); returns false if it
   * isn't one
   */
  close: (key: string) => boolean;
  dialogs: ReactNode;
} {
  /** Line key → submit time */
  const [inFlight, setInFlight] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [confirming, setConfirming] = useState<{
    key: string;
    direct: boolean;
  } | null>(null);
  const protectionRef = useRef(protection);
  protectionRef.current = protection;
  const levelOf = (key: string) =>
    protectionRef.current.find((l) => l.key === key);

  // Wrap-up: the line is gone (canceled / repriced elsewhere — fixed legs'
  // keys include the price, trailing legs' don't, #1085) or timed out; the
  // list is the source of truth
  useEffect(() => {
    setInFlight((prev) => settleCancels(prev, protection, Date.now()));
  }, [protection]);
  const busy = inFlight.size > 0;
  useSettleWhileBusy(busy, () =>
    setInFlight((prev) =>
      settleCancels(prev, protectionRef.current, Date.now()),
    ),
  );

  const canAct = !readOnly && !stale && exchange !== undefined;
  const decorate = useMemo(
    () => (lines: readonly OrderLineDraw[]) =>
      lines.map((l) => {
        if (l.kind !== 'tp' && l.kind !== 'sl') return l;
        if (inFlight.has(l.key)) {
          return {
            ...l,
            phase: 'canceling' as const,
            interactive: false,
            label: `${t('perp-chart-canceling')} ${fmtPrice(l.price, tick)}`,
          };
        }
        const leg = protection.find((p) => p.key === l.key)?.leg;
        if (!canAct || !exchange || !leg || !legCancellable(leg, exchange)) {
          return l;
        }
        return { ...l, interactive: true };
      }),
    [inFlight, protection, canAct, exchange, tick],
  );

  const close = (key: string) => {
    const lv = levelOf(key);
    if (!lv?.leg) return false;
    if (inFlight.has(key)) return true;
    // Read in the callback (not during render); SL cancel always confirms
    const direct =
      lv.leg.side === 'tp' && !needsConfirmNow('cancel-take-profit');
    setConfirming({ key, direct });
    return true;
  };

  /**
   * In-flight lines: this one, plus, for Bitget attached orders, the other
   * leg of the same order (both are canceled together, both should read
   * "撤单中" (Canceling)). The other leg = same position, same attached order
   * (exchange carrier, same order id), opposite side
   */
  const keysOf = (key: string, pair: boolean): string[] => {
    const lv = levelOf(key);
    if (!pair || lv?.leg?.carrier !== 'exchange') return [key];
    const other = protectionRef.current.find(
      (o) =>
        o.who === lv.who &&
        o.leg?.carrier === 'exchange' &&
        o.leg.id === lv.leg?.id &&
        o.leg.side !== lv.leg?.side,
    );
    return other ? [key, other.key] : [key];
  };

  const level = confirming ? levelOf(confirming.key) : undefined;
  const position = level
    ? positions.find((p) => positionIdentity(p) === level.who)
    : undefined;
  // The leg / position vanished while the confirm is open: close it
  useEffect(() => {
    if (confirming && (!level || !position)) setConfirming(null);
  }, [confirming, level, position]);

  const dialogs =
    confirming && level && position && exchange ? (
      <ChartTpslCancel
        key={confirming.key}
        level={level}
        position={position}
        exchange={exchange}
        tick={tick}
        direct={confirming.direct}
        onSubmitted={(pair) =>
          setInFlight((prev) => {
            const next = new Map(prev);
            for (const k of keysOf(confirming.key, pair))
              next.set(k, Date.now());
            return next;
          })
        }
        onFailed={(pair) =>
          setInFlight((prev) => {
            const next = new Map(prev);
            for (const k of keysOf(confirming.key, pair)) next.delete(k);
            return next;
          })
        }
        // Only this one: a request answering after another × opened its
        // own confirm must not close that one
        onClose={() =>
          setConfirming((c) => (c?.key === confirming.key ? null : c))
        }
      />
    ) : null;

  return { decorate, close, dialogs };
}

/**
 * Wrap-up of in-flight cancels: drop when the line is gone or timed out;
 * returning the original object = no change
 */
function settleCancels(
  prev: ReadonlyMap<string, number>,
  protection: readonly PriceLevel[],
  now: number,
): ReadonlyMap<string, number> {
  let next: Map<string, number> | undefined;
  for (const [key, since] of prev) {
    const there = protection.some((l) => l.key === key);
    if (!there || now - since > IN_FLIGHT_TIMEOUT_MS) {
      next ??= new Map(prev);
      next.delete(key);
    }
  }
  return next ?? prev;
}

/**
 * Cancel of one leg: read current protection set, build the request,
 * confirm dialog (or submit directly when confirm-free)
 */
function ChartTpslCancel({
  level,
  position,
  exchange,
  tick,
  direct,
  onSubmitted,
  onFailed,
  onClose,
}: {
  level: PriceLevel;
  position: PerpPanelPosition;
  exchange: ExchangeId;
  tick: string | undefined;
  direct: boolean;
  /**
   * `pair`: also cancel the other leg of the same attached order (Bitget)
   */
  onSubmitted: (pair: boolean) => void;
  onFailed: (pair: boolean) => void;
  onClose: () => void;
}) {
  const triggers = useActivityTriggerOrders('perp');
  const { priceDp, qtyDp, lotSize } = usePerpPriceGrid(
    exchange,
    position.ref.symbol,
    tick,
  );
  // Success toast text, fixed at submit time from the plan that was sent
  // (#1429): the protection set refreshes right after, and recomputing then
  // would describe the state after, not what this cancel left
  const toastText = useRef<string | undefined>(undefined);
  const submit = useSetPerpProtection({ successText: () => toastText.current });
  const ctx = useMemo(() => positionCtxOf(position), [position]);
  const seed = useMemo(
    () =>
      triggers.data ? seedProtection(position, triggers.data, ctx) : undefined,
    [triggers.data, position, ctx],
  );
  // Incomplete read (plan-order / platform-leg details live in the
  // conditional-order query): ask once more rather than submit a partial
  // current state (same as the editor)
  const missing = seed !== undefined && seed.missing.length > 0;
  const refetched = useRef(false);
  useEffect(() => {
    if (!missing || refetched.current) return;
    refetched.current = true;
    void triggers.refetch();
  }, [missing, triggers]);

  // Seed "保本" (Breakeven) from the platform stop-loss in place (same as
  // the editor): leaving it out would turn off active breakeven on submit
  const breakevenOn = breakevenOnOf(position, triggers.data);
  const tpFilled = tpFilledOf(position, triggers.data);
  const plan =
    seed && !missing && level.leg
      ? planLegCancel({
          seed,
          leg: level.leg,
          exchange,
          breakevenOn,
          tpFilled,
          ctx,
          grid: { qtyDp, lotSize },
        })
      : undefined;
  const notFound = plan !== undefined && plan.kind !== 'ok';
  useEffect(() => {
    if (!notFound) return;
    toast.info(t('perp-chart-tpsl-gone'));
    onClose();
  }, [notFound, onClose]);

  const doSubmit = () => {
    if (!seed || plan?.kind !== 'ok' || submit.isPending) return;
    const req = protectionRequest({
      p: position,
      drafts: plan.drafts,
      existing: seed.existing,
      removed: plan.removed,
      breakeven: plan.breakeven,
      ladder: ladderOnOf(position, triggers.data),
      tpFilled,
      // A new key each time: same as the editor, retries rely on the
      // server's CAS against current state, not on key convergence
      idempotencyKey: `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      ctx,
      grid: { qtyDp, lotSize, priceDp },
    });
    const pair = plan.pair;
    toastText.current = cancelToastText(
      cancelCoverageNotes({ before: seed.drafts, plan, ctx }),
    );
    onSubmitted(pair);
    // A promise, not mutate's callbacks: this submits on mount in the
    // confirm-free path, and dev StrictMode's remount drops mutate-level
    // callbacks (#1049) — the line then stayed "撤单中" (Canceling) and its ×
    // went dead; a second × elsewhere would drop them too (shared mutation)
    submit.mutateAsync(req).then(
      (r) => {
        // Partial failure: the mutation already notified; the line reverts,
        // the list is the source of truth
        if (!r.ok) onFailed(pair);
        onClose();
      },
      (e: unknown) => {
        onFailed(pair);
        // Current state was changed elsewhere: the mutation doesn't notify
        // this case (the editor says it in its dialog), so add a line here
        if (e instanceof PerpRequestError && e.code === 'protection_stale') {
          toast.warning(t('perp-chart-tpsl-stale'));
          void triggers.refetch();
          onClose();
        } else if (direct) {
          onClose();
        }
      },
    );
  };

  // Confirm-free only holds without "invisible side effects": canceling the
  // other leg along with it, or breakeven being turned off, still shows the
  // dialog
  const silent =
    direct && plan?.kind === 'ok' && !plan.pair && !plan.breakevenDropped;
  const fired = useRef(false);
  useEffect(() => {
    if (!silent || fired.current) return;
    fired.current = true;
    doSubmit();
  });
  if (silent) return null;

  const sl = level.leg?.side === 'sl';
  const ready = plan?.kind === 'ok';
  const pending = submit.isPending;
  return (
    <ModalSheet
      onClose={() => {
        if (!pending) onClose();
      }}
      closable={!pending}
      className='md:w-100'
    >
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {sl ? t('perp-chart-tpsl-cancel-sl') : t('perp-chart-tpsl-cancel-tp')}
        </div>
        <div className='rounded-md border border-border px-3 py-2 font-mono text-xs'>
          {level.label} {fmtPrice(level.price, tick)}
        </div>
        {!ready ? (
          <div className='text-[11px] text-muted-foreground'>
            {t('perp-chart-tpsl-loading')}
          </div>
        ) : (
          <div className='flex flex-col gap-1.5 text-[11px]'>
            {plan.pair ? (
              <div className='text-muted-foreground'>
                {t('tpsl-attached-pair-goes-together')}
              </div>
            ) : null}
            {plan.breakevenDropped ? (
              <div className='text-muted-foreground'>
                {t('perp-chart-tpsl-breakeven-off')}
              </div>
            ) : null}
            {plan.leavesNoStopLoss ? (
              <div className='font-medium text-warning'>
                {t('perp-chart-tpsl-no-stop-loss')}
              </div>
            ) : null}
          </div>
        )}
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={pending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('perp-not-now')}
          </button>
          <button
            type='button'
            disabled={!ready || pending}
            onClick={doSubmit}
            className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
          >
            {pending ? t('perp-chart-canceling') : t('perp-chart-tpsl-cancel')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
