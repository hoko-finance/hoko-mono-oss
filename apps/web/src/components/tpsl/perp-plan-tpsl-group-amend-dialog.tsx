import type { ExchangeId, PerpPlanOrder } from '@hoko/schemas';
import { displaySymbol } from '@hoko/schemas';
import { useState } from 'react';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { planLegOf } from '@/lib/order-subtabs';
import {
  decStr,
  parsePerpSymbol,
  planTriggerPriceStr,
} from '@/lib/perp-format';
import {
  amendGroupOutcomeLine,
  useAmendPerpPlanOrderGroup,
  usePerpPriceGrid,
} from '@/lib/perp-orders';

const NUM_RE = /^\d*(\.\d{0,12})?$/;

/**
 * Per-order draft: trigger price / post-trigger order price (limit
 * execution only) / quantity
 */
interface LegDraft {
  trigger: string;
  price: string;
  qty: string;
}

function draftOf(o: PerpPlanOrder): LegDraft {
  return { trigger: o.triggerPrice, price: o.price ?? '', qty: o.quantity };
}

/**
 * Amends **a group** of reduce-only plan orders (one row in the "止盈止损"
 * (TP/SL) tab = the TP + SL placed by one position attach).
 *
 * The split with `AmendPlanOrderDialog` (amends one plan order) follows row
 * granularity: a row in that tab is two independent exchange-side orders
 * with a single pencil, so opening it should show and amend both —
 * otherwise the user must click twice and send two requests to amend one
 * pair of protections placed by a single attach. Fields match the
 * single-order dialog (trigger price / post-trigger order price /
 * quantity); each order gets its own native amend, sent only for the ones
 * that changed (see useAmendPerpPlanOrderGroup).
 *
 * **Not a reskin of "cancel and re-place"**: these two are most likely the
 * position's TP/SL, and the position is naked between canceling and
 * re-placing; when a native amend fails, the original order stays resting
 * untouched.
 */
export function AmendPlanTpslGroupDialog({
  legs,
  exchange,
  tick,
  onClose,
}: {
  /**
   * All orders of the same OCO group (TP first, SL after, at least one)
   */
  legs: (PerpPlanOrder & { accountId: string })[];
  exchange: ExchangeId;
  tick: string | undefined;
  onClose: () => void;
}) {
  const head = legs[0] as PerpPlanOrder;
  const { base, quote } = parsePerpSymbol(head.symbol);
  const amend = useAmendPerpPlanOrderGroup();
  const { tickSize, priceDp, qtyDp, tickText, snapPx, snapQty } =
    usePerpPriceGrid(exchange, head.symbol, tick);
  /**
   * The seed snapshot is frozen at mount (`useState`'s initial value is
   * evaluated once): the panel keeps polling while the dialog is open, and
   * comparing against refreshed values as the "original" would treat changes
   * made elsewhere as untouched by the user.
   */
  const [seed] = useState(() => legs);
  const [draft, setDraft] = useState<Record<string, LegDraft>>(() =>
    Object.fromEntries(seed.map((l) => [l.planOrderId, draftOf(l)])),
  );
  const [failed, setFailed] = useState<string | undefined>();

  /**
   * Counts as a change only if it differs from the original after grid
   * snapping (a half-tick change snaps back to the original; same basis as
   * the single-order dialog). Trigger price is the exception: sent as is,
   * not snapped to the nearest tick in the frontend; see the single-order
   * dialog for why (#404).
   */
  const changesOf = (o: PerpPlanOrder) => {
    const d = draft[o.planOrderId] ?? draftOf(o);
    const trig = Number(d.trigger);
    const px = snapPx(d.price);
    const qty = snapQty(d.qty);
    const isLimit = o.execution === 'limit';
    return {
      trigger: trig > 0 && trig !== Number(o.triggerPrice) ? trig : undefined,
      price: isLimit && px > 0 && px !== Number(o.price ?? 0) ? px : undefined,
      qty: qty > 0 && qty !== Number(o.quantity) ? qty : undefined,
    };
  };
  const changed = seed.filter((o) => {
    const c = changesOf(o);
    return (
      c.trigger !== undefined || c.price !== undefined || c.qty !== undefined
    );
  });
  /**
   * Input was touched but equals the original after snapping: must be stated
   * locally, rather than letting the exchange reply "与原委托相同" (Same as
   * the original order)
   */
  const dirty = seed.some((o) => {
    const d = draft[o.planOrderId];
    const s = draftOf(o);
    return (
      d && (d.trigger !== s.trigger || d.price !== s.price || d.qty !== s.qty)
    );
  });

  const submit = () => {
    if (changed.length === 0 || amend.isPending) return;
    setFailed(undefined);
    amend.mutate(
      changed.map((o) => {
        const c = changesOf(o);
        return {
          exchange,
          accountId: o.accountId,
          symbol: o.symbol,
          planOrderId: o.planOrderId,
          ...(c.trigger !== undefined
            ? { triggerPrice: planTriggerPriceStr(c.trigger, priceDp) }
            : {}),
          ...(c.price !== undefined
            ? { price: decStr(c.price, priceDp || 8) }
            : {}),
          ...(c.qty !== undefined
            ? { quantity: decStr(c.qty, qtyDp || 8) }
            : {}),
        };
      }),
      {
        onSuccess: ({ failed: stuck, unknown }) => {
          // Reasons were already toasted one by one (most likely the trigger
          // price moved to the other side of the current price); here we only
          // state the facts: how many failed, how many are unknown (timed
          // out — may already be amended, never counted as failed)
          const line = amendGroupOutcomeLine(stuck.length, unknown.length);
          if (line === undefined) onClose();
          else setFailed(line);
        },
      },
    );
  };

  const legLabel = (o: PerpPlanOrder, i: number) => {
    const leg = planLegOf(o);
    return leg === 'takeProfit'
      ? t('perp-take-profit')
      : leg === 'stopLoss'
        ? t('perp-stop-loss')
        : `#${i + 1}`;
  };
  const set = (id: string, patch: Partial<LegDraft>) =>
    setDraft((d) => ({
      ...d,
      [id]: { ...(d[id] ?? { trigger: '', price: '', qty: '' }), ...patch },
    }));
  const field = (
    id: string,
    key: keyof LegDraft,
    label: string,
    unit: string,
  ) => (
    <label className='flex items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-xs focus-within:border-primary'>
      <span className='text-muted-foreground'>{label}</span>
      <span className='flex items-center gap-1 font-mono'>
        <input
          inputMode='decimal'
          value={draft[id]?.[key] ?? ''}
          onChange={(e) => {
            if (NUM_RE.test(e.target.value)) set(id, { [key]: e.target.value });
          }}
          className='w-28 bg-transparent text-right outline-none'
        />
        <span className='text-faint'>{unit}</span>
      </span>
    </label>
  );

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-100'
    >
      <div className={MODAL_BODY}>
        <div className='mb-1 font-bold text-base'>{t('tpsl-edit-tp-sl')}</div>
        <div className='mb-3 text-[12px] text-muted-foreground'>
          {legs.length > 1
            ? t('tpsl-pair-reduce-only-trigger-orders-attached')
            : t('tpsl-reduce-only-trigger-order-amended-natively')}
        </div>
        <div className='mb-3 font-mono text-[11px] text-muted-foreground'>
          {displaySymbol(head.symbol)}
        </div>

        <div className='flex flex-col gap-3'>
          {seed.map((o, i) => (
            <div key={o.planOrderId} className='flex flex-col gap-1.5'>
              <div className='font-semibold text-[11px]'>
                <span
                  className={
                    planLegOf(o) === 'takeProfit'
                      ? 'text-up'
                      : planLegOf(o) === 'stopLoss'
                        ? 'text-down'
                        : ''
                  }
                >
                  {legLabel(o, i)}
                </span>
                <span className='ml-1.5 font-mono font-normal text-faint'>
                  {o.planOrderId.length > 9
                    ? `${o.planOrderId.slice(0, 3)}...${o.planOrderId.slice(-3)}`
                    : o.planOrderId}
                </span>
              </div>
              {field(
                o.planOrderId,
                'trigger',
                t('positions-trigger-price'),
                quote,
              )}
              {o.execution === 'limit'
                ? field(
                    o.planOrderId,
                    'price',
                    t('perp-order-price-after-trigger'),
                    quote,
                  )
                : null}
              {field(o.planOrderId, 'qty', t('order-quantity'), base)}
            </div>
          ))}
        </div>

        {tickSize > 0 ? (
          <div className='mt-2 text-[10.5px] text-faint'>
            {tNodes('tpsl-tick-size-v0-change-smaller-than', {
              v0: tickText,
            })}
          </div>
        ) : null}
        {legs.length > 1 ? (
          <div className='mt-1 text-[11px] text-faint leading-relaxed'>
            {t('tpsl-only-legs-edited-submitted-rest-left')}
          </div>
        ) : null}
        {failed ? (
          <div className='mt-2 text-[11px] text-warning leading-relaxed'>
            {failed}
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
          <button
            type='button'
            onClick={submit}
            disabled={amend.isPending || changed.length === 0}
            className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
          >
            {amend.isPending
              ? t('auth-submitting')
              : changed.length > 0
                ? t('tpsl-amend')
                : dirty
                  ? t('tpsl-change-under-one-tick')
                  : t('perp-nothing-changed')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
