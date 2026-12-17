import { describe, expect, test } from 'bun:test';
import { render, within } from '@testing-library/react';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';
import { PriceFields } from './price-fields';

/**
 * The order form's order-price field **looks identical** for plan orders
 * and regular limit: the same dropdown, the same number ticking with the
 * market. The whole difference is when that number is taken — regular at
 * submit (seconds later), plan at the moment it fires (possibly days
 * later). Unless we say so, the user has no clue to tell.
 *
 * Locks two things: when true, the visible short hint below the field is
 * present (ⓘ needs a hover / tap to show, so it can't be the only place);
 * when false, not a single extra word — telling a price that takes effect at
 * submit that it will change is misinformation in the other direction.
 */

setupDom();

const PROPS = {
  usesPriceOption: true,
  settleCcy: 'BTC',
  priceMode: 'ask' as const,
  onPriceModeChange: () => {},
  priceStr: '0.0123',
  onCustomPriceChange: () => {},
  placeholder: '',
  perLotUsdText: '$1,180.00',
  ivText: '62%',
  selectClassName: '',
};

const NOTE = t('order-repriced-from-market-when-fires');

describe('"re-fetch price at trigger" in the order price field', () => {
  test('plan order: a short visible hint under the field', () => {
    const { container } = render(<PriceFields {...PROPS} takenAtTrigger />);
    expect(within(container).getByText(NOTE, { exact: true })).not.toBeNull();
  });

  test('regular path: not a single extra word', () => {
    const { container } = render(<PriceFields {...PROPS} />);
    expect(within(container).queryByText(NOTE, { exact: true })).toBeNull();
  });

  test('market forms only have the reference card and must not get this hint', () => {
    const { container } = render(
      <PriceFields {...PROPS} usesPriceOption={false} takenAtTrigger />,
    );
    expect(within(container).queryByText(NOTE, { exact: true })).toBeNull();
  });
});
