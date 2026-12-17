import type { ActivityOrder, ExchangeId } from '@hoko/schemas';
import { displaySymbol } from '@hoko/schemas';
import { useState } from 'react';
import { DisabledHint } from '@/components/hint';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { PositionTpslEditor } from '@/components/tpsl/position-tpsl-editor';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { fmtSize, parsePerpSymbol } from '@/lib/perp-format';
import {
  orderTpslCtx,
  orderTpslDirty,
  orderTpslLegsKey,
  orderTpslLiveLegs,
  orderTpslPatches,
  orderTpslPlatformCarrier,
  orderTpslProblems,
  orderTpslRequest,
  orderTpslSeedRules,
} from '@/lib/perp-order-tpsl-patch';
import { useAmendPerpOrderTpsl, usePerpPriceGrid } from '@/lib/perp-orders';
import {
  type PositionCtx,
  type PositionRuleDraft,
  triggerSideError,
} from '@/lib/position-tpsl-rules';
import { fmtPrice } from '@/lib/price-format';

/**
 * "修改止盈止损" (Modify TP/SL) for in-flight orders (4c): amends the
 * **attached protection submitted with the main order** — before the main
 * order fills it isn't a standalone order on the exchange side and can only
 * be added/amended/removed by amending the main order (OKX amend-order's
 * attachAlgoOrds, Bitget modify-order's preset fields); the server submits
 * the "complete target state".
 *
 * Differences from the position dialog, all dictated by the carrier:
 * - at most one per side, fixed rules only (attached legs have no
 *   staging/trailing);
 * - quantity locked = the whole order (attached legs cover the main order's
 *   full fill size; the exchange doesn't accept partial sizes);
 * - the anchor is the **order price**, not the mark price: legs only take
 *   effect at the moment of fill, so the trigger price's position relative
 *   to the order price is the check for "fires immediately once placed".
 *
 * Orders with platform carriers (staged/trailing strategy legs are engine
 * conditional orders) aren't amended here: those legs live in the TP/SL /
 * trailing·tracking sub-tabs of "当前委托" (Open orders), and amends go
 * through the conditional-order path.
 */
export function PerpOrderTpslDialog({
  order,
  exchange,
  tick,
  leverage,
  focusSide,
  initialTrigger,
  removeSide,
  onApplied,
  onClose,
}: {
  order: ActivityOrder;
  exchange: ExchangeId;
  tick: string | undefined;
  /**
   * The order's frozen leverage; when absent, a fallback guess from the
   * position (same source as the panel's orderLeverageBadge)
   */
  leverage?: number | undefined;
  /**
   * Entered from the `TP` / `SL` on the chart's limit order line (#1047): if
   * this side already has a leg, expand it (opening means amending);
   * otherwise add an empty new leg (quantity still locked to the whole
   * order), expanded awaiting a trigger price. Default = the order table
   * entry point, all collapsed
   */
  focusSide?: 'tp' | 'sl' | undefined;
  /**
   * The focused side's trigger price, dragged out of the order line on the
   * chart: fills the new leg (or replaces an existing one's, if the picked
   * order of a merged group already had that side). Still only a draft —
   * the dialog's own checks and submit apply as usual
   */
  initialTrigger?: string | undefined;
  /**
   * The × on an attached leg's chart line: open with that side's leg already
   * removed, so confirming submits the removal (the other side as it was)
   */
  removeSide?: 'tp' | 'sl' | undefined;
  /**
   * The amend was accepted (before onClose): the chart line shows
   * "改单中 / 撤单中" until the order's legs read back changed
   */
  onApplied?: () => void;
  onClose: () => void;
}) {
  const symbol = order.ref.symbol;
  const { base } = parsePerpSymbol(symbol);
  const { priceDp, snapPx } = usePerpPriceGrid(exchange, symbol, tick);
  const amend = useAmendPerpOrderTpsl();
  const ctx: PositionCtx = orderTpslCtx(order, leverage);
  const entry = ctx.entry;
  const platformCarrier = orderTpslPlatformCarrier(order);
  /** See orderTpslLiveLegs: `registered === false` and platform legs don't count */
  const liveLegs = orderTpslLiveLegs(order);
  /**
   * The cards' **seed snapshot** and `original()`'s comparison baseline come
   * from the same copy (4c review #14): if the order is amended elsewhere
   * while the dialog is open, `order.perpTpsl` refreshes while `rules` keeps
   * the values from opening — taking different snapshots would make the
   * dialog show "changed" and resubmit stale values. `useState`'s initial
   * value is evaluated only at mount; that's the copy frozen here.
   */
  const [seed] = useState(() => liveLegs);
  const [rules, setRules] = useState<PositionRuleDraft[]>(() =>
    orderTpslSeedRules(seed, ctx, {
      focusSide,
      trigger: initialTrigger,
      removeSide,
      // A dragged-in trigger carries its limit along, same as the chart's
      // direct submit (#2041: the limit cell left at the old price is how a
      // TP got a sell limit above its new trigger)
      shiftLimit: true,
    }),
  );
  /**
   * This order's protection was changed elsewhere after opening: refresh
   * before submitting rather than overwriting with stale values
   */
  const stale = orderTpslLegsKey(liveLegs) !== orderTpslLegsKey(seed);

  /** The leg the chart's × asked to remove (shown so the removal isn't silent) */
  const removing =
    removeSide === undefined
      ? undefined
      : seed.find(
          (l) => l.leg === (removeSide === 'tp' ? 'takeProfit' : 'stopLoss'),
        );

  const grid = { snapPx, priceDp };
  const patches = orderTpslPatches(rules, seed, grid);
  const problems = orderTpslProblems(rules, seed, ctx, grid);
  const dirty = orderTpslDirty(patches);
  const canSubmit =
    dirty && problems.length === 0 && !stale && !amend.isPending;
  /**
   * Hover hint: same truth table as the button copy, just an extra hover
   * path for non-touch entry points
   */
  const disabledReason = problems.length
    ? (problems[0] ?? t('tpsl-check-rules'))
    : stale
      ? t('tpsl-close-reopen')
      : !dirty
        ? t('perp-nothing-changed')
        : undefined;

  const submit = () => {
    if (!canSubmit) return;
    amend.mutate(orderTpslRequest(order, exchange, patches), {
      onSuccess: () => {
        onApplied?.();
        onClose();
      },
    });
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-125'
    >
      <div className={MODAL_BODY}>
        <div className='mb-1 font-bold text-base'>{t('tpsl-edit-tp-sl')}</div>
        <div className='mb-3 text-[12px] text-muted-foreground'>
          {t('tpsl-edits-protection-attached-order-takes-effect')}
        </div>
        {removing ? (
          <div className='mb-3 rounded-md border border-warning/40 px-3 py-2 text-[12px] text-warning'>
            {t(
              removeSide === 'tp'
                ? 'tpsl-order-remove-tp-v0'
                : 'tpsl-order-remove-sl-v0',
              { v0: fmtPrice(removing.triggerPrice, tick) },
            )}
          </div>
        ) : null}
        <div className='mb-4 flex flex-col gap-1.5'>
          <div className='font-semibold text-[13px]'>
            {displaySymbol(symbol)} ·{' '}
            {order.side === 'buy' ? t('order-buy') : t('order-sell')}
            {(order.leverage ?? leverage)
              ? ` · ${order.leverage ?? leverage}x`
              : ''}
          </div>
          {(
            [
              [
                t('tpsl-order-price'),
                order.price ? fmtPrice(order.price, tick) : t('order-market'),
              ],
              [t('perp-order-size-col'), `${fmtSize(order.quantity)} ${base}`],
              [
                t('perp-filled-done'),
                `${fmtSize(order.filledQuantity)} ${base}`,
              ],
            ] as const
          ).map(([k, v]) => (
            <div key={k} className='flex items-baseline justify-between gap-3'>
              <span className='text-[11.5px] text-muted-foreground'>{k}</span>
              <span className='font-mono text-[11.5px]'>{v}</span>
            </div>
          ))}
        </div>

        {order.reduceOnly ? (
          <div className='rounded-md border border-input p-3 text-[11px] text-faint leading-relaxed'>
            {t('tpsl-reduce-only-orders-cannot-carry-tp')}
          </div>
        ) : platformCarrier ? (
          <div className='rounded-md border border-input p-3 text-[11px] text-faint leading-relaxed'>
            {t('tpsl-orders-tp-sl-monitored-hoko-ladder')}
          </div>
        ) : !(entry > 0) ? (
          <div className='rounded-md border border-input p-3 text-[11px] text-faint leading-relaxed'>
            {t('tpsl-market-order-has-no-order-price')}
          </div>
        ) : (
          <PositionTpslEditor
            rules={rules}
            ctx={ctx}
            base={base}
            quote='USDT'
            priceDp={priceDp}
            refPrice={entry}
            refLabel={t('order-order-price')}
            carrierOf={() => 'exchange'}
            locksOf={() => ({ kind: true, qty: true })}
            kinds={['fixed']}
            addKinds={['fixed']}
            maxPerSide={1}
            // Quantity locked = whole order: new rules are filled to the full
            // size, so the user never faces an empty box they can't edit
            onChange={(next) =>
              setRules(
                next.map((r) => (r.qty ? r : { ...r, qty: String(ctx.qty) })),
              )
            }
            noteOf={(r) => {
              const err = triggerSideError(ctx, r, entry);
              return err ? null : (
                <div className='text-[10.5px] text-faint'>
                  {tNodes('tpsl-triggers-anchored-v0-v1-legs-only', {
                    v0: <b>{t('order-order-price')}</b>,
                    v1: fmtPrice(String(entry), tick),
                  })}
                </div>
              );
            }}
            /**
             * No footnote: attached legs rest on the exchange with the main
             * order, one per direction, covering the whole order — amending
             * changes the same order (not cancel and re-place), and on
             * failure the original protection is untouched. This note stays
             * here for reference and needn't take screen space (the same
             * information is already conveyed by the locked "平仓数量" (Close
             * quantity) + the submit button's failure reasons; see
             * canSubmit/problems).
             */
            footnote={false}
          />
        )}

        {stale ? (
          <div className='mt-2 text-[10.5px] text-warning leading-relaxed'>
            {t('tpsl-orders-protection-just-changed-elsewhere-close')}
          </div>
        ) : null}
        <div className='mt-3.5 flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={amend.isPending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-cancel')}
          </button>
          <DisabledHint
            text={amend.isPending ? undefined : disabledReason}
            className='flex-1'
          >
            <button
              type='button'
              onClick={submit}
              disabled={!canSubmit}
              className='w-full rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
            >
              {amend.isPending
                ? t('auth-submitting')
                : problems.length
                  ? (problems[0] ?? t('tpsl-check-rules'))
                  : stale
                    ? t('tpsl-close-reopen')
                    : dirty
                      ? t('tpsl-confirm')
                      : t('perp-nothing-changed')}
            </button>
          </DisabledHint>
        </div>
      </div>
    </ModalSheet>
  );
}
