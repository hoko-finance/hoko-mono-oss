import type {
  ConditionalAmendRequest,
  ConditionalOrderView,
  ConditionalTrigger,
  ExchangeId,
  OptionUnderlying,
} from '@hoko/schemas';
import { isPremiumAxisSource } from '@hoko/schemas';
import {
  DateTimePicker,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { useState } from 'react';
import { DisabledHint } from '@/components/hint';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import {
  normDecimal,
  PLAN_PRICE_MODES,
  PRICE_INPUT_RE,
  PRICE_MODE_LABEL,
  type PriceMode,
} from '@/components/pro-order/use-pro-order-form';
import { t } from '@/i18n';
import { triggerSourceLabel } from '@/lib/conditional-rows';
import {
  displayTzLabel,
  fmtInputValue,
  parseInputValue,
} from '@/lib/display-time';
import { fmtPx } from '@/lib/option-format';
import { useOptionRefPrices } from '@/lib/option-ref-prices';
import { useAmendConditional } from '@/lib/tpsl-orders';

/**
 * Amend dialogs for the option "计划委托" (Plan orders) tab (#1454): entry
 * triggers and timed closes. Both are platform conditional orders the engine
 * acts on later, so amending one only rewrites a stored snapshot (revision
 * CAS on `PATCH /positions/trigger-orders/{conditionalOrderId}`); nothing on the exchange
 * moves.
 *
 * Kept apart from `AmendConditionalDialog` (tp/sl legs): that one edits
 * protection on a live position (trigger price / pullback / execution
 * offset); these edit an order that hasn't happened yet — trigger level,
 * how it's priced when it fires, how many contracts. Folding them together
 * would put a quantity field next to protection legs and a "slip" field next
 * to entries, both meaningless there.
 */
export function OptionPlanAmendDialog({
  leg,
  onClose,
}: {
  leg: ConditionalOrderView;
  onClose: () => void;
}) {
  if (leg.kind === 'timed_close') {
    return <TimedCloseAmendDialog leg={leg} onClose={onClose} />;
  }
  return <EntryAmendDialog leg={leg} onClose={onClose} />;
}

/**
 * Which plan rows offer "修改" (Amend): entry triggers and timed closes that
 * the engine hasn't acted on yet. The server accepts pending / active; a
 * triggered one already has its order in flight.
 */
export function isAmendablePlanLeg(l: ConditionalOrderView): boolean {
  return (
    (l.kind === 'entry' || l.kind === 'timed_close') &&
    (l.status === 'pending' || l.status === 'active') &&
    // No revision = can't CAS; better no button than one that always fails
    l.revision !== undefined
  );
}

const QTY_RE = PRICE_INPUT_RE;

/**
 * The reference price an entry's direction is derived from, by trigger
 * source — the same keys the server's `fetchRefPrices` reads on amend
 * (`spot` / `underlying` → index, `perp` → perp last). Premium sources (the
 * option's own mark / last) aren't in that endpoint: `undefined`, and the
 * dialog falls back to the generic note rather than guess.
 */
export function entryRefPrice(
  trigger: Pick<ConditionalTrigger, 'source' | 'basis'> | undefined,
  prices:
    | { underlying?: number; perp?: number; perp_mark?: number }
    | undefined,
): number | undefined {
  if (!trigger || !prices) return undefined;
  switch (trigger.source) {
    case 'spot':
    case 'underlying':
      return prices.underlying;
    case 'perp':
      return trigger.basis === 'mark' ? prices.perp_mark : prices.perp;
    default:
      return undefined;
  }
}

/**
 * The direction the server will derive on submit (`price >= ref ? risesTo :
 * fallsTo`, see tpsl-domain `planEntryAmend`), shown live so the user sees a
 * breakout turning into a pullback *before* saving, not in the row after.
 */
export function entryDirectionPreview(
  price: string,
  ref: number | undefined,
): 'risesTo' | 'fallsTo' | undefined {
  const p = Number(price);
  if (!(p > 0) || ref === undefined || !(ref > 0)) return undefined;
  return p >= ref ? 'risesTo' : 'fallsTo';
}

/**
 * The patch an entry amend sends: only fields that actually changed (an
 * echoed value would be a no-op at best, and `no_changes` at worst). Pure,
 * exported for the dialog's test.
 */
export function entryAmendPatch(
  seed: EntrySeed,
  draft: EntrySeed,
  revision: number,
): ConditionalAmendRequest | undefined {
  const order: NonNullable<ConditionalAmendRequest['order']> = {};
  const priceChanged =
    draft.price !== '' && Number(draft.price) !== Number(seed.price);
  if (!seed.marketExec) {
    if (draft.mode !== seed.mode) order.priceOption = draft.mode;
    if (
      draft.mode === 'custom' &&
      draft.custom !== '' &&
      (draft.mode !== seed.mode || Number(draft.custom) !== Number(seed.custom))
    ) {
      order.customPrice = normDecimal(draft.custom);
    }
  }
  if (draft.qty !== '' && Number(draft.qty) !== Number(seed.qty)) {
    order.quantity = normDecimal(draft.qty);
  }
  const hasOrder = Object.keys(order).length > 0;
  if (!priceChanged && !hasOrder) return undefined;
  return {
    expectedRevision: revision,
    ...(priceChanged ? { triggerPrice: normDecimal(draft.price) } : {}),
    ...(hasOrder ? { order } : {}),
  };
}

export interface EntrySeed {
  price: string;
  mode: PriceMode;
  custom: string;
  qty: string;
  /** Market execution (`taker_limit`): there's no price mode to change */
  marketExec: boolean;
}

export function entrySeedOf(leg: ConditionalOrderView): EntrySeed {
  return {
    price: leg.trigger?.price ? normDecimal(leg.trigger.price) : '',
    mode: leg.entryOrder?.priceOption ?? 'ask',
    custom: leg.entryOrder?.customPrice
      ? normDecimal(leg.entryOrder.customPrice)
      : '',
    qty: leg.quantity ? normDecimal(leg.quantity) : '',
    marketExec: leg.entryOrder?.execution === 'taker_limit',
  };
}

const INPUT_CLS =
  'mt-1 w-full rounded-md border border-input bg-card px-2 py-2 font-mono text-sm outline-none focus:border-primary';

function EntryAmendDialog({
  leg,
  onClose,
}: {
  leg: ConditionalOrderView;
  onClose: () => void;
}) {
  const amend = useAmendConditional();
  /**
   * Seeded **once, at open** (the list keeps polling): the draft and the CAS
   * revision belong to the snapshot the user is looking at. Taking the live
   * revision at submit would quietly overwrite a change made elsewhere in
   * between; frozen, that case returns 409 and the user reopens.
   */
  const [seed] = useState(() => entrySeedOf(leg));
  const [revision] = useState(leg.revision);
  const [draft, setDraft] = useState(seed);
  /**
   * The last server refusal, kept in the dialog: the toast is gone in a few
   * seconds while the user is still fixing the field it was about (2026-11-13
   * run: "数量不符合该合约的数量步进" flashed and left)
   */
  const [failed, setFailed] = useState<string>();
  const set = (next: Partial<EntrySeed>) => {
    setFailed(undefined);
    setDraft((d) => ({ ...d, ...next }));
  };
  const refPricesQ = useOptionRefPrices(
    leg.exchange as ExchangeId,
    underlyingOfSymbol(leg.symbol),
    leg.trigger !== undefined && !isPremiumAxisSource(leg.trigger.source),
    leg.simulated,
  );
  const ref = entryRefPrice(leg.trigger, refPricesQ.data);
  const preview = entryDirectionPreview(draft.price, ref);

  /**
   * The custom mode is offered only to orders already on it: since #793 the
   * order form doesn't place custom-priced plan orders (the price is taken at
   * the moment of firing), and amend shouldn't reopen a door creation closed
   */
  const modes: readonly PriceMode[] =
    seed.mode === 'custom' ? [...PLAN_PRICE_MODES, 'custom'] : PLAN_PRICE_MODES;
  const premiumAxis = leg.trigger
    ? isPremiumAxisSource(leg.trigger.source)
    : false;

  const invalid = !(Number(draft.price) > 0)
    ? t('option-plan-amend-enter-trigger-price')
    : !(Number(draft.qty) > 0)
      ? t('perp-invalid-order-size-please-enter')
      : draft.mode === 'custom' && !(Number(draft.custom) > 0)
        ? t('option-enter-valid-custom-order-price')
        : undefined;
  const patch =
    revision !== undefined ? entryAmendPatch(seed, draft, revision) : undefined;
  const disabledReason =
    revision === undefined
      ? t('tpsl-close-reopen')
      : (invalid ?? (patch ? undefined : t('perp-nothing-changed')));

  const submit = () => {
    if (!patch || invalid || amend.isPending) return;
    // Errors are toasted by useAmendConditional; the dialog stays open with
    // the user's draft so they can adjust and retry
    setFailed(undefined);
    amend
      .mutateAsync({ conditionalOrderId: leg.id, patch })
      .then(onClose, (e: Error) => setFailed(e.message));
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-100'
    >
      <div className={MODAL_BODY}>
        <div className='mb-1 font-bold text-base'>
          {t('option-amend-plan-order')}
        </div>
        <div className='mb-3 font-mono text-[11px] text-muted-foreground'>
          {leg.symbol}
        </div>

        <div className='flex flex-col gap-3'>
          <label className='block'>
            <span className='text-[11px] text-muted-foreground'>
              {t('positions-trigger-price')}
              {leg.trigger ? ` · ${triggerSourceLabel(leg.trigger)}` : ''}
              {premiumAxis ? '' : ' (USD)'}
            </span>
            <input
              type='text'
              inputMode='decimal'
              aria-label={t('positions-trigger-price')}
              value={draft.price}
              onChange={(e) => {
                if (PRICE_INPUT_RE.test(e.target.value)) {
                  set({ price: e.target.value });
                }
              }}
              className={INPUT_CLS}
            />
            {preview && ref !== undefined ? (
              <span className='mt-1 block text-[11px] text-foreground leading-relaxed'>
                {t(
                  preview === 'risesTo'
                    ? 'option-plan-amend-fires-rising'
                    : 'option-plan-amend-fires-falling',
                  {
                    ref: fmtPx(String(ref)),
                    price: fmtPx(draft.price),
                  },
                )}
              </span>
            ) : null}
            <span className='mt-1 block text-[11px] text-faint leading-relaxed'>
              {t('option-plan-amend-direction-note')}
            </span>
          </label>

          <div>
            <span className='text-[11px] text-muted-foreground'>
              {t('order-execution-price')}
            </span>
            {seed.marketExec ? (
              <div className='mt-1 text-sm'>
                {t('order-market')}
                <span className='mt-1 block text-[11px] text-faint leading-relaxed'>
                  {t('option-plan-amend-market-price-fixed')}
                </span>
              </div>
            ) : (
              <div className='mt-1 flex gap-2'>
                <Select
                  value={draft.mode}
                  onValueChange={(v) => set({ mode: v as PriceMode })}
                >
                  <SelectTrigger
                    className='h-9 flex-1'
                    aria-label={t('order-execution-price')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {modes.map((m) => (
                      <SelectItem key={m} value={m}>
                        {t(PRICE_MODE_LABEL[m])}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {draft.mode === 'custom' ? (
                  <input
                    type='text'
                    inputMode='decimal'
                    aria-label={t('order-custom')}
                    value={draft.custom}
                    onChange={(e) => {
                      if (PRICE_INPUT_RE.test(e.target.value)) {
                        set({ custom: e.target.value });
                      }
                    }}
                    className='h-9 w-28 rounded-md border border-input bg-card px-2 font-mono text-sm outline-none focus:border-primary'
                  />
                ) : null}
              </div>
            )}
          </div>

          <label className='block'>
            <span className='text-[11px] text-muted-foreground'>
              {t('option-plan-amend-quantity-contracts')}
            </span>
            <input
              type='text'
              inputMode='decimal'
              aria-label={t('option-plan-amend-quantity-contracts')}
              value={draft.qty}
              onChange={(e) => {
                if (QTY_RE.test(e.target.value)) set({ qty: e.target.value });
              }}
              className={INPUT_CLS}
            />
          </label>
        </div>

        {failed ? (
          <div className='mt-3 text-[11px] text-destructive leading-relaxed'>
            {failed}
          </div>
        ) : null}
        <AmendButtons
          pending={amend.isPending}
          disabledReason={amend.isPending ? undefined : disabledReason}
          onCancel={onClose}
          onSubmit={submit}
        />
      </div>
    </ModalSheet>
  );
}

/**
 * Underlying of an option symbol (`BTC-27NOV26-76000-C` → BTC; Deribit's
 * `BTC_USDC-…` → BTC), same parse as the server's `underlyingOf`
 */
function underlyingOfSymbol(symbol: string): OptionUnderlying {
  const head = symbol.split('-')[0] ?? '';
  return (head.split('_')[0] ?? 'BTC') as OptionUnderlying;
}

function TimedCloseAmendDialog({
  leg,
  onClose,
}: {
  leg: ConditionalOrderView;
  onClose: () => void;
}) {
  const amend = useAmendConditional();
  const [revision] = useState(leg.revision);
  const [seed] = useState(() =>
    leg.triggerAt !== undefined ? fmtInputValue(leg.triggerAt) : '',
  );
  const [value, setValue] = useState(seed);
  const [failed, setFailed] = useState<string>();
  // [now, contract expiry]: the same window creation offers and the server
  // enforces (close_at_in_past / close_at_after_expiry)
  const min = fmtInputValue(Date.now());
  const max =
    leg.expiresAt !== undefined ? fmtInputValue(leg.expiresAt) : undefined;
  const nextTs = value ? parseInputValue(value) : undefined;
  const changed = nextTs !== undefined && value !== seed;
  const disabledReason =
    revision === undefined
      ? t('tpsl-close-reopen')
      : changed
        ? undefined
        : t('perp-nothing-changed');

  const submit = () => {
    if (revision === undefined || !changed || nextTs === undefined) return;
    if (amend.isPending) return;
    amend
      .mutateAsync({
        conditionalOrderId: leg.id,
        patch: { expectedRevision: revision, triggerAt: nextTs },
      })
      .then(onClose, (e: Error) => setFailed(e.message));
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-100'
    >
      <div className={MODAL_BODY}>
        <div className='mb-1 font-bold text-base'>
          {t('option-amend-scheduled-close')}
        </div>
        <div className='mb-3 font-mono text-[11px] text-muted-foreground'>
          {leg.symbol}
        </div>
        <DateTimePicker
          value={value}
          onChange={setValue}
          min={min}
          {...(max ? { max } : {})}
          placeholder={t('option-pick-close-time')}
          className='h-12'
        />
        <div className='mt-1.5 text-[11px] text-faint leading-relaxed'>
          {t('option-plan-amend-close-time-note', { v0: displayTzLabel() })}
        </div>
        {failed ? (
          <div className='mt-3 text-[11px] text-destructive leading-relaxed'>
            {failed}
          </div>
        ) : null}

        <AmendButtons
          pending={amend.isPending}
          disabledReason={amend.isPending ? undefined : disabledReason}
          onCancel={onClose}
          onSubmit={submit}
        />
      </div>
    </ModalSheet>
  );
}

function AmendButtons({
  pending,
  disabledReason,
  onCancel,
  onSubmit,
}: {
  pending: boolean;
  disabledReason: string | undefined;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <div className='mt-4 flex gap-2.5'>
      <button
        type='button'
        onClick={onCancel}
        disabled={pending}
        className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
      >
        {t('order-cancel')}
      </button>
      <DisabledHint text={disabledReason} className='flex-1'>
        <button
          type='button'
          onClick={onSubmit}
          disabled={pending || disabledReason !== undefined}
          // flex-1 as well as w-full: DisabledHint wraps the button only while
          // there's a reason, and without the wrapper the button sits in this
          // row directly — w-full alone let the cancel button shrink as soon
          // as the form became valid (2026-11-13 run)
          className='w-full flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
        >
          {pending ? t('auth-submitting') : t('tpsl-save-changes')}
        </button>
      </DisabledHint>
    </div>
  );
}
