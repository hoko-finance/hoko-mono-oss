import type { ExchangeId, PerpPlanOrder } from '@hoko/schemas';
import { displaySymbol } from '@hoko/schemas';
import { useState } from 'react';
import { ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { snapToStep } from '@/lib/grid';
import {
  decStr,
  parsePerpSymbol,
  planTriggerPriceStr,
} from '@/lib/perp-format';
import { useAmendPerpPlanOrder, usePerpInstrument } from '@/lib/perp-orders';
import { decimalsOf } from '@/lib/price-format';

/**
 * Amend dialog for plan orders.
 *
 * **Moved out of perp-positions-panel** because it now has two call sites:
 * rows in the panel's "条件单" (Conditional orders) tab, and plan-order legs
 * in the position's protection-leg list (that screen must allow in-place
 * edits rather than sending the user off to another tab — they came in from
 * this position and want to return here to see the result). Left in the
 * panel file, importing it from the list would create a circular dependency
 * (panel → list dialog → panel).
 */

/**
 * One numeric input row in the dialog. **Defined at module level**: as a
 * local component inside the dialog, every setState yields a new component
 * type, so React unmounts and rebuilds that input — the symptom is losing
 * focus on every keystroke, one digit at a time.
 */
function NumField({
  label,
  value,
  onChange,
  unit,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  unit?: string;
}) {
  return (
    <label className='flex items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-xs focus-within:border-primary'>
      <span className='text-muted-foreground'>{label}</span>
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

/**
 * Amends an in-flight plan order's trigger price / post-trigger order price
 * / quantity.
 *
 * **Not a reskin of "cancel and re-place"**, and the UI mustn't say so
 * either: this order may well be the position's stop-loss (protection legs
 * placed by the attach path are all reduce-only plan orders), and the
 * position is naked between canceling and re-placing; this uses native
 * amend, so on failure the original order stays resting untouched.
 *
 * Separate from main-order amend (AmendOrderDialog) rather than a parameter:
 * the fields differ (trigger price here, order price there), and so do the
 * amendable conditions (a market-execution plan order has no order price to
 * amend); merged, it would become a form full of branches.
 */
export function AmendPlanOrderDialog({
  order: o,
  exchange,
  initialTrigger,
  initialPrice,
  onAmended,
  onClose,
}: {
  order: PerpPlanOrder & { accountId: string };
  exchange: ExchangeId;
  /**
   * Prefilled new trigger price: the chart's plan line was dragged there and
   * released (the dialog then only needs a confirm). Absent = the order's
   * own
   */
  initialTrigger?: string;
  /**
   * Prefilled post-trigger order price (limit orders): moved by the chart
   * drag along with the trigger, so the order keeps its distance. Absent =
   * the order's own
   */
  initialPrice?: string;
  /**
   * Accepted (called before onClose): the chart line holds the new price as
   * "改单中" (Amending) until the list shows it
   */
  onAmended?: (sent: { triggerPrice?: string }) => void;
  onClose: () => void;
}) {
  const { base } = parsePerpSymbol(o.symbol);
  const amend = useAmendPerpPlanOrder();
  const instQ = usePerpInstrument(exchange, o.symbol);
  const tickSize = Number(instQ.data?.tickSize) || 0;
  const lotSize = Number(instQ.data?.lotSize) || 0;
  const priceDp = decimalsOf(instQ.data?.tickSize);
  const qtyDp = decimalsOf(instQ.data?.lotSize);
  const isLimit = o.execution === 'limit';

  const [trigger, setTrigger] = useState(initialTrigger ?? o.triggerPrice);
  const [price, setPrice] = useState(initialPrice ?? o.price ?? '');
  const [qty, setQty] = useState(o.quantity);

  /**
   * Order price and size must both land on the exchange grid; same basis as
   * AmendOrderDialog (snap to nearest).
   *
   * **Trigger price is the exception, not snapped in the frontend** (#404):
   * the exchange re-infers rise-above/fall-below from "new trigger price vs.
   * the price at that time", and nearest-snapping can push a trigger price
   * hugging the current price to the other side — with an intended direction
   * in the ledger that yields a baffling trigger_price_crossed; without one
   * (old orders) the direction silently flips. Directional snapping can only
   * be done server-side where the current price is available (perp-plan.ts
   * amendPerpPlanOrder); here it's sent as is (basis in
   * planTriggerPriceStr); if it equals the original after snapping, the
   * server returns no_changes.
   */
  const snapPx = (v: string) => {
    const n = Number(v);
    return n > 0 && tickSize > 0 ? snapToStep(n, tickSize, priceDp) : n;
  };
  const triggerNum = Number(trigger);
  const snappedPrice = snapPx(price);
  const qtyNum = Number(qty);
  const snappedQty =
    qtyNum > 0 && lotSize > 0 ? snapToStep(qtyNum, lotSize, qtyDp) : qtyNum;

  const changedTrigger =
    triggerNum > 0 && triggerNum !== Number(o.triggerPrice);
  const changedPrice =
    isLimit && snappedPrice > 0 && snappedPrice !== Number(o.price ?? 0);
  const changedQty = snappedQty > 0 && snappedQty !== Number(o.quantity);
  const invalid = !changedTrigger && !changedPrice && !changedQty;
  /**
   * Input was touched but equals the original after grid snapping (changing
   * 79858.1 to 79858.15 with tick=0.1). This case must be stated locally:
   * sent out, the exchange replies "与原委托相同" (Same as the original
   * order), and the user can't tell their change was eaten by the tick.
   */
  const dirty =
    trigger !== o.triggerPrice ||
    price !== (o.price ?? '') ||
    qty !== o.quantity;

  const submit = () => {
    if (invalid) return;
    amend.mutate(
      {
        exchange,
        accountId: o.accountId,
        symbol: o.symbol,
        planOrderId: o.planOrderId,
        ...(changedTrigger
          ? { triggerPrice: planTriggerPriceStr(trigger, priceDp) }
          : {}),
        ...(changedPrice ? { price: decStr(snappedPrice, priceDp || 8) } : {}),
        ...(changedQty ? { quantity: decStr(snappedQty, qtyDp || 8) } : {}),
      },
      {
        onSuccess: () => {
          // What actually went out: the user may have put the trigger back
          // and changed only the limit price or the size
          onAmended?.(
            changedTrigger
              ? { triggerPrice: planTriggerPriceStr(trigger, priceDp) }
              : {},
          );
          onClose();
        },
      },
    );
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-96'
    >
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {tNodes('perp-amend-trigger-order-v0', {
            v0: displaySymbol(o.symbol),
          })}
        </div>
        <div className='text-[11px] text-muted-foreground leading-relaxed'>
          {tNodes('perp-amends-same-order-id-does-not', {
            v0: <b>{t('perp-new-trigger-price-relative-current-price')}</b>,
            v1: o.reduceOnly
              ? t('perp-reduce-only-protective-order-keeps-resting')
              : null,
          })}
        </div>

        <NumField
          label={t('positions-trigger-price')}
          value={trigger}
          onChange={setTrigger}
        />
        {isLimit ? (
          <NumField
            label={t('perp-order-price-after-trigger')}
            value={price}
            onChange={setPrice}
          />
        ) : (
          <div className='text-[11px] text-faint'>
            {t('perp-executes-market-after-trigger-so-there')}
          </div>
        )}
        <NumField
          label={t('order-quantity')}
          value={qty}
          onChange={setQty}
          unit={base}
        />

        {tickSize > 0 || lotSize > 0 ? (
          <div className='text-[11px] text-faint'>
            {tNodes('perp-tick-size-v0-v1', {
              v0: instQ.data?.tickSize,
              v1:
                lotSize > 0
                  ? t('perp-size-step-lotsize-base', {
                      lotSize: instQ.data?.lotSize,
                      base,
                    })
                  : '',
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
