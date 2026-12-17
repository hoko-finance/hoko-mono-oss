import type { ProTimeInForce } from '@hoko/schemas';
import { t } from '@/i18n';
import {
  PRICE_MODE_LABEL,
  type PriceMode,
  priceTakenAtTrigger,
} from './use-pro-order-form';

/**
 * The three fragments of the pro confirm dialog concerned with "which
 * moment's market the order price is computed from".
 *
 * A separate file so it **can be tested by rendering**: the failure mode
 * isn't a wrong number but "copy changed, a branch didn't follow" — miss any
 * one of the four places and the dialog says "以触发时行情为准" (based on the
 * market at trigger time) while presenting the current number as a
 * promise. Pure-function tests can't catch this kind of divergence (same
 * reasoning as option-ratio-hint).
 */

/**
 * The form fields the criteria need (same-named fields taken from
 * useProOrderForm's return value)
 */
export type ConfirmPricingForm = {
  isMarket: boolean;
  isAdvanced: boolean;
  isPlan: boolean;
  usesPriceOption: boolean;
  priceMode: PriceMode;
  timeInForce: Exclude<ProTimeInForce, 'gtc'>;
  effectiveTtlForDisplay: number | undefined;
};

/**
 * The branch where the above is true and the form **displays** a number that
 * follows the market (plan limit + ask/bid/mark price)
 */
function showsStalePrice(form: ConfirmPricingForm): boolean {
  return priceTakenAtTrigger(form) && form.usesPriceOption;
}

/** Value of the "委托价" (Order price) cell */
export function ConfirmPriceValue({
  form,
  priceStr,
  settleCcy,
  perLotUsdText,
}: {
  form: ConfirmPricingForm;
  priceStr: string;
  settleCcy: string;
  /**
   * Per-contract premium in USD, formatted; not passed when it can't be
   * estimated (no quote yet)
   */
  perLotUsdText?: string;
}) {
  const stale = showsStalePrice(form);
  return (
    <>
      {form.usesPriceOption
        ? // priceMode is a state value (PRICE_MODES), not copy; map it through
          // PRICE_MODE_LABEL before putting it in a sentence, or the UI shows
          // the raw state value
          stale
          ? t('option-limit-pricemode-now-pricestr-settleccy', {
              priceMode: t(PRICE_MODE_LABEL[form.priceMode]),
              priceStr,
              settleCcy,
            })
          : t('option-limit-pricemode-pricestr-settleccy', {
              priceMode: t(PRICE_MODE_LABEL[form.priceMode]),
              priceStr,
              settleCcy,
            })
        : t('option-market-limit-ask-pricestr-settleccy', {
            priceStr,
            settleCcy,
          })}
      {perLotUsdText !== undefined &&
        t('option-v0-contract-v1', {
          v0: perLotUsdText,
          // A plan order is estimated from the current book, not the fill
          // price at that time
          v1: stale ? t('option-estimated-from-current-market-paren') : '',
        })}
    </>
  );
}

/**
 * Is the "所需权利金 / 最大亏损" (Required premium / Max loss) number an
 * estimate? If so, append its basis
 */
export function ConfirmCostCaveat({ form }: { form: ConfirmPricingForm }) {
  const label = showsStalePrice(form)
    ? t('option-estimated-from-current-market')
    : undefined;
  if (label === undefined) return null;
  return (
    <span className='ml-1 font-normal font-sans text-[11px] text-faint'>
      {label}
    </span>
  );
}

/**
 * Fill semantics per tab: the forms fail in completely different ways
 */
export function ConfirmExecutionNote({
  form,
  priceStr,
  settleCcy,
}: {
  form: ConfirmPricingForm;
  priceStr: string;
  settleCcy: string;
}) {
  return (
    <div className='text-[11px] text-faint leading-relaxed'>
      {form.isMarket &&
        t('option-placed-best-market-price-available-ask', {
          priceStr,
          settleCcy,
          v2:
            form.effectiveTtlForDisplay !== undefined
              ? t(
                  'option-canceled-automatically-if-unfilled-after-effectivettlfordisplay',
                  {
                    effectiveTtlForDisplay: form.effectiveTtlForDisplay,
                  },
                )
              : '',
        })}
      {form.isAdvanced &&
        form.timeInForce === 'ioc' &&
        t('option-fills-whatever-can-right-away-rest')}
      {form.isAdvanced &&
        form.timeInForce === 'fok' &&
        t('option-voided-full-unless-whole-order-fills')}
      {form.isAdvanced &&
        form.timeInForce === 'postOnly' &&
        t('option-adds-liquidity-only-if-would-fill')}
      {/* Plan order: the cell above shows the current number; we must say
      upfront that it isn't binding — the trigger may fire days later. No mode
      name (ask/bid/mark share this one sentence; mark isn't a book level) */}
      {showsStalePrice(form) && t('option-when-fires-limit-price-taken-from')}
    </div>
  );
}
