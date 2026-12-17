import type { ExchangeId, TpslRulesUpsert, TpslTemplate } from '@hoko/schemas';
import { useState } from 'react';
import { DisabledHint } from '@/components/hint';
import {
  MODAL_FOOT,
  MODAL_HEAD,
  MODAL_SCROLL,
  ModalSheet,
} from '@/components/modal-sheet';
import { OptionCustomRulesForm } from '@/components/tpsl/option-custom-rules-form';
import { t } from '@/i18n';
import { useCreateOptionAdhocTemplate } from '@/lib/tpsl-templates';

/**
 * The option order panel's "自定义…" (Custom…) (Issue #455): fill in TP/SL
 * rules for **this order**.
 *
 * The form is the same "自定义" (Custom) one used for attach / rebind
 * (`OptionCustomRulesForm`) — all three fill the same set of things
 * (magnitude % + ratio % + per-leg trigger source + breakeven) and produce
 * the same shape (`TpslRulesUpsert`). The only difference is where it
 * lands: here it's first saved as a one-off strategy
 * (`POST /templates/adhoc/option`; identical rules reuse the same row), and
 * the id is handed back to the panel as the selected strategy; the order
 * carries `templateId` as usual — the order path, conversion and
 * attribution don't change a line.
 *
 * The anchor is **this order's order price and quantity** (not filled yet,
 * no average fill price): the card uses it to print the premium leg's
 * trigger price and expected return. After placing, the server re-anchors
 * on the real average fill price, so the numbers here are a preview.
 *
 * If the confirm step fails, stay in the dialog rather than stuffing an
 * unsaved "自定义" (Custom) back into the panel.
 */
export function OptionAdhocTpslDialog({
  exchange,
  symbol,
  anchor,
  initial,
  onConfirm,
  onClose,
}: {
  exchange: ExchangeId;
  symbol: string;
  /**
   * This order's order price and quantity; not passed when not yet available
   * (price not read / quantity not filled)
   */
  anchor?: { entry: string; qty: string } | undefined;
  /** Rules last confirmed here: refilled when reopened */
  initial?: TpslRulesUpsert | undefined;
  onConfirm: (template: TpslTemplate, rules: TpslRulesUpsert) => void;
  onClose: () => void;
}) {
  const create = useCreateOptionAdhocTemplate();
  const [rules, setRules] = useState<TpslRulesUpsert | undefined>(initial);

  const submit = () => {
    if (!rules || create.isPending) return;
    create.mutate(rules, { onSuccess: (tpl) => onConfirm(tpl, rules) });
  };
  // The form itself prints "why it can't submit" under the relevant rule
  // (the gate refused, breakeven doesn't hold…); here we only cover "nothing
  // filled at all" — a grayed button that says nothing leaves the user not
  // knowing what's missing
  const problem = rules ? undefined : t('tpsl-add-least-one-take-profit-stop');

  return (
    <ModalSheet
      onClose={onClose}
      closable={!create.isPending}
      className='md:w-125'
    >
      <div className={MODAL_HEAD}>
        <div className='mb-1 font-bold text-base'>{t('tpsl-custom-tp-sl')}</div>
        <div className='mb-1 text-[12px] text-muted-foreground'>
          {t('tpsl-applies-order-only-not-saved-strategy')}
        </div>
        <div className='mb-3 font-mono text-[11px] text-muted-foreground'>
          {symbol}
        </div>
      </div>
      <div className={MODAL_SCROLL}>
        <OptionCustomRulesForm
          {...(initial ? { initial } : {})}
          onChange={setRules}
          exchange={exchange}
          symbol={symbol}
          anchor={anchor}
        />
      </div>
      <div className={MODAL_FOOT}>
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={create.isPending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-cancel')}
          </button>
          <DisabledHint
            text={create.isPending ? undefined : problem}
            className='flex-1'
          >
            <button
              type='button'
              onClick={submit}
              disabled={!rules || create.isPending}
              className='w-full rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
            >
              {create.isPending ? t('tpsl-saving') : t('tpsl-confirm')}
            </button>
          </DisabledHint>
        </div>
        {create.isError ? (
          <div className='mt-2 text-[10.5px] text-destructive leading-relaxed'>
            {create.error.message}
          </div>
        ) : null}
      </div>
    </ModalSheet>
  );
}
