import { describe, expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';
import {
  ConfirmCostCaveat,
  ConfirmExecutionNote,
  ConfirmPriceValue,
  type ConfirmPricingForm,
} from './confirm-pricing';
import { PRICE_MODE_LABEL, priceTakenAtTrigger } from './use-pro-order-form';

/**
 * A plan order's order price is only taken **at the moment it fires** (only
 * the mode is frozen at creation; see priceTakenAtTrigger in
 * confirm-pricing), so the number in the confirm dialog isn't binding.
 *
 * Why this must be tested by rendering: the failure mode isn't a wrong
 * number but **one branch missed** — miss any one of the four display points
 * (order price, "≈$/张" (≈$ per contract), the fill-semantics note line, the
 * required-premium caveat) and the dialog says "以触发时行情为准" (based on
 * the market at trigger time) while presenting the current number as a
 * promise, which is exactly the hole being fixed here. The criterion
 * function itself is a boolean; testing it only proves the boolean is right,
 * not that all four places read it.
 *
 * Counter-examples (custom price, regular limit/market) are locked too: the
 * new copy should **only** appear on the "plan + follow market" branch; any
 * extra place means telling a frozen price that it will change.
 *
 * The "plan + market execution" branch was removed with #793: the form no
 * longer sends `execution:'market'`; ask price is one of the three follow
 * prices and goes through the "plan + follow market" branch here.
 */

setupDom();

const BASE: ConfirmPricingForm = {
  isMarket: false,
  isAdvanced: false,
  isPlan: false,
  usesPriceOption: true,
  priceMode: 'ask',
  timeInForce: 'ioc',
  effectiveTtlForDisplay: undefined,
};
const formOf = (o: Partial<ConfirmPricingForm>): ConfirmPricingForm => ({
  ...BASE,
  ...o,
});

/** Plan + limit + follow market: all three modes are taken at trigger time */
const FOLLOW = { isPlan: true, usesPriceOption: true } as const;
const PRICE = '0.0123';
const CCY = 'BTC';
const USD = '1,180.00';

const priceText = (form: ConfirmPricingForm, perLotUsdText?: string) =>
  render(
    <ConfirmPriceValue
      form={form}
      priceStr={PRICE}
      settleCcy={CCY}
      perLotUsdText={perLotUsdText}
    />,
  ).container.textContent ?? '';

const noteText = (form: ConfirmPricingForm) =>
  render(<ConfirmExecutionNote form={form} priceStr={PRICE} settleCcy={CCY} />)
    .container.textContent ?? '';

const caveatText = (form: ConfirmPricingForm) =>
  render(<ConfirmCostCaveat form={form} />).container.textContent ?? '';

/**
 * The "≈$/张" (≈$ per contract) segment (including the estimate-basis
 * suffix); omitted entirely when perLotUsdText isn't passed
 */
const PER_LOT = (caveat: string) =>
  t('option-v0-contract-v1', { v0: USD, v1: caveat });

/** The "current X" wording for the follow state */
const NOW = (mode: ConfirmPricingForm['priceMode']) =>
  t('option-limit-pricemode-now-pricestr-settleccy', {
    priceMode: t(PRICE_MODE_LABEL[mode]),
    priceStr: PRICE,
    settleCcy: CCY,
  });
/** The "this exact price" wording for the regular state */
const FLAT = (mode: ConfirmPricingForm['priceMode']) =>
  t('option-limit-pricemode-pricestr-settleccy', {
    priceMode: t(PRICE_MODE_LABEL[mode]),
    priceStr: PRICE,
    settleCcy: CCY,
  });
const STALE_NOTE = t('option-when-fires-limit-price-taken-from');

describe('priceTakenAtTrigger', () => {
  test('plan order: the three market-following modes all take the price at trigger time', () => {
    for (const priceMode of ['ask', 'bid', 'mark'] as const) {
      expect(priceTakenAtTrigger(formOf({ ...FOLLOW, priceMode }))).toBe(true);
    }
  });

  test('custom is the only price frozen into the snapshot', () => {
    expect(
      priceTakenAtTrigger(formOf({ ...FOLLOW, priceMode: 'custom' })),
    ).toBe(false);
  });

  test('the regular path is not included: the price is taken at submit time, only seconds after confirming', () => {
    expect(priceTakenAtTrigger(formOf({ isPlan: false }))).toBe(false);
    expect(
      priceTakenAtTrigger(formOf({ isPlan: false, usesPriceOption: false })),
    ).toBe(false);
  });
});

describe('plan order + limit + market-following', () => {
  test('the order price demotes the number to "current" instead of presenting it as a promise', () => {
    for (const priceMode of ['ask', 'bid', 'mark'] as const) {
      expect(priceText(formOf({ ...FOLLOW, priceMode }))).toBe(NOW(priceMode));
    }
  });

  test('the explanation line says upfront that it will re-fetch the price', () => {
    expect(noteText(formOf(FOLLOW))).toBe(STALE_NOTE);
  });

  test('≈$/contract and the required premium both note that the estimate is based on current market data', () => {
    expect(priceText(formOf(FOLLOW), USD)).toBe(
      NOW('ask') + PER_LOT(t('option-estimated-from-current-market-paren')),
    );
    expect(caveatText(formOf(FOLLOW))).toBe(
      t('option-estimated-from-current-market'),
    );
  });

  test('no ≈$ line is forced when the per-contract premium cannot be estimated', () => {
    expect(priceText(formOf(FOLLOW))).not.toContain('≈');
  });
});

describe('the four shapes that must not get the new copy', () => {
  test('plan + limit + custom: the price is really frozen, the number is shown as before', () => {
    const form = formOf({ ...FOLLOW, priceMode: 'custom' });
    expect(priceText(form, USD)).toBe(FLAT('custom') + PER_LOT(''));
    expect(noteText(form)).toBe('');
    expect(caveatText(form)).toBe('');
  });

  test('regular limit + best ask: price taken at submit time, no hint added', () => {
    const form = formOf({ priceMode: 'ask' });
    expect(priceText(form, USD)).toBe(FLAT('ask') + PER_LOT(''));
    expect(noteText(form)).toBe('');
    expect(caveatText(form)).toBe('');
  });

  test('regular market: keeps the best-ask sentence, explanation line as before', () => {
    const form = formOf({
      isMarket: true,
      usesPriceOption: false,
      effectiveTtlForDisplay: 3,
    });
    expect(priceText(form)).toBe(
      t('option-market-limit-ask-pricestr-settleccy', {
        priceStr: PRICE,
        settleCcy: CCY,
      }),
    );
    expect(noteText(form)).toBe(
      t('option-placed-best-market-price-available-ask', {
        priceStr: PRICE,
        settleCcy: CCY,
        v2: t(
          'option-canceled-automatically-if-unfilled-after-effectivettlfordisplay',
          {
            effectiveTtlForDisplay: 3,
          },
        ),
      }),
    );
  });
});
