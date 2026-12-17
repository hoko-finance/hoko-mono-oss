import type {
  AmendPerpPlanOrderTpslRequest,
  ExchangeId,
  PerpPlanOrder,
} from '@hoko/schemas';
import { displaySymbol } from '@hoko/schemas';
import { useState } from 'react';
import { ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { parsePerpSymbol } from '@/lib/perp-format';
import {
  useAmendPerpPlanOrderTpsl,
  usePerpInstrument,
} from '@/lib/perp-orders';
import { planTpslPatch } from '@/lib/perp-plan-tpsl-patch';
import { decimalsOf } from '@/lib/price-format';

/**
 * Amends the TP/SL trigger prices **attached to** an in-flight plan order.
 *
 * It and `AmendPlanOrderDialog` in this directory are two halves of the
 * same order: that one amends the order's own trigger price / post-trigger
 * order price / quantity; this one amends the two protection legs placed
 * only after it fires and fills (exchange-side, OKX `amend-algos`'s
 * `attachAlgoOrds`). Two dialogs rather than six fields piled into one
 * form: the two groups use different reference points — that one is filled
 * against the current price, this one against the post-trigger fill price.
 *
 * **Can amend and add, not delete**: both legs always show an input; the
 * one this order doesn't have yet is left empty, and filling it adds it
 * (same criterion on the server). Added legs execute at market and their
 * trigger price type follows this order; the form doesn't ask — see the
 * header comment of `amendPerpPlanOrderTpsl` on the api side. Clearing an
 * existing leg doesn't delete it (deleting a leg requires cancel and
 * re-place), so empty only means "leave this one alone".
 *
 * The submit computation is `planTpslPatch` (lib/perp-plan-tpsl-patch.ts),
 * shared with the chart's direct submit (#1665): dragging a plan order's
 * `TP` / `SL` or an attached leg line opens this dialog prefilled
 * (`initial`) when #1039's switch is on, and sends the same request itself
 * when it's off.
 */

/**
 * One numeric input row in the dialog. **Defined at module level**, for the
 * same reason as perp-plan-amend-dialog: as a local component inside the
 * component, every setState rebuilds the input, losing focus on every
 * keystroke.
 */
function NumField({
  label,
  value,
  onChange,
  tone,
  unit,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  /**
   * TP in the up color, SL in the down color: matches that column's colors
   * in the list, so the user doesn't amend the wrong leg
   */
  tone?: string;
  unit?: string;
}) {
  return (
    <label className='flex items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-xs focus-within:border-primary'>
      <span className={tone ?? 'text-muted-foreground'}>{label}</span>
      <span className='flex items-center gap-1 font-mono'>
        <input
          inputMode='decimal'
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className='w-28 bg-transparent text-right outline-none'
        />
        {unit ? <span className='text-faint'>{unit}</span> : null}
      </span>
    </label>
  );
}

export function AmendPlanTpslDialog({
  order: o,
  exchange,
  initial,
  onAmended,
  onClose,
}: {
  order: PerpPlanOrder & { accountId: string };
  exchange: ExchangeId;
  /**
   * The chart's drag (#1665): this side's input starts at the dragged price,
   * the other at the order's own value
   */
  initial?: { side: 'tp' | 'sl'; trigger: string };
  /** Accepted (before onClose): what was sent, for the chart's in-flight line */
  onAmended?: (sent: AmendPerpPlanOrderTpslRequest) => void;
  onClose: () => void;
}) {
  const { quote } = parsePerpSymbol(o.symbol);
  const amend = useAmendPerpPlanOrderTpsl();
  const instQ = usePerpInstrument(exchange, o.symbol);
  const tickSize = Number(instQ.data?.tickSize) || 0;
  const priceDp = decimalsOf(instQ.data?.tickSize);

  const [tp, setTp] = useState(
    initial?.side === 'tp' ? initial.trigger : (o.tpTriggerPrice ?? ''),
  );
  const [sl, setSl] = useState(
    initial?.side === 'sl' ? initial.trigger : (o.slTriggerPrice ?? ''),
  );
  /**
   * Trigger price source an added leg follows. The server's rule is "the
   * other leg's source → else the plan order's own source", while the
   * frontend only has the latter (panel rows don't carry leg sources) — both
   * legs sharing a source is the norm; when they differ, this sentence is
   * slightly more conservative than reality, but never names a third source
   * the user never chose.
   */
  const sourceLabel =
    o.triggerSource === 'mark'
      ? t('order-mark-price')
      : o.triggerSource === 'index'
        ? t('perp-index-price')
        : t('perp-last-price');

  /**
   * Prices land on the exchange grid (nearest step, same as
   * AmendPlanOrderDialog); `dirty` = touched but equal to the original once
   * snapped (same as AmendPlanOrderDialog's dirty)
   */
  const { invalid, dirty, req } = planTpslPatch({
    order: o,
    exchange,
    tp,
    sl,
    tickSize,
    priceDp,
  });

  const submit = () => {
    if (!req) return;
    // mutateAsync, not mutate's callbacks: StrictMode's simulated remount
    // drops mutate-level callbacks (#1049), and the chart waits on onAmended
    amend
      .mutateAsync(req)
      .then(() => {
        onAmended?.(req);
        onClose();
      })
      // Rejection reason is the mutation's toast; the dialog stays open
      .catch(() => {});
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-96'
    >
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {tNodes('perp-amend-trigger-order-tp-sl-v0', {
            v0: displaySymbol(o.symbol),
          })}
        </div>
        <div className='text-[11px] text-muted-foreground leading-relaxed'>
          {t('perp-these-two-protective-legs-only-placed')}
        </div>

        {/* Both legs always show an input: the empty one means "this order
            doesn't have it yet", and filling it adds it. Previously only
            existing legs rendered, so a user wanting to add an SL to a
            TP-only order had nowhere to type it */}
        <NumField
          label={
            o.tpTriggerPrice === undefined
              ? t('perp-take-profit-trigger-new')
              : t('tpsl-take-profit-trigger')
          }
          tone='text-up'
          value={tp}
          onChange={setTp}
          unit={quote}
        />
        <NumField
          label={
            o.slTriggerPrice === undefined
              ? t('perp-stop-loss-trigger-new')
              : t('tpsl-stop-loss-trigger')
          }
          tone='text-down'
          value={sl}
          onChange={setSl}
          unit={quote}
        />
        {/* When a leg is being added, spell out "which price source triggers
            it and how it executes after firing" — the form doesn't ask about
            these two, but the user has a right to know what they're
            placing */}
        {o.tpTriggerPrice === undefined || o.slTriggerPrice === undefined ? (
          <div className='text-[11px] text-faint leading-relaxed'>
            {t('perp-empty-field-means-order-does-not', { v0: sourceLabel })}
          </div>
        ) : null}

        {tickSize > 0 ? (
          <div className='text-[11px] text-faint'>
            {tNodes('perp-tick-size-v0-v1', {
              v0: instQ.data?.tickSize,
              v1: '',
            })}
          </div>
        ) : null}
        {invalid && dirty ? (
          <div className='text-[11px] text-warning leading-relaxed'>
            {t('perp-once-snapped-contracts-steps-everything-matches')}
          </div>
        ) : null}

        <button
          type='button'
          onClick={submit}
          disabled={invalid || amend.isPending}
          className='disabled:disabled-skin rounded-md bg-primary py-2.5 font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
        >
          {amend.isPending
            ? t('auth-submitting')
            : invalid
              ? dirty
                ? t('perp-same-current-order')
                : t('perp-nothing-changed')
              : t('tpsl-amend')}
        </button>
      </div>
    </ModalSheet>
  );
}
