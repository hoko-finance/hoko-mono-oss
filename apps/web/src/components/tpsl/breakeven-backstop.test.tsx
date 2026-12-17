import { describe, expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';
import { BackstopInline, BackstopLegList } from './breakeven-backstop';

/**
 * #1488: the breakeven backstop's rows — named for what it is, dormant until
 * the first TP fills (no price), armed with its line. Read-only: no button
 * of any kind (it can't be amended, and the editor doesn't seed it).
 */

setupDom();

const ID = '00000000-0000-4000-8000-000000001488';

describe('BackstopLegList (perp TP/SL dialog)', () => {
  test('dormant → name + "active after the first take-profit", no price, no buttons', () => {
    const { container } = render(
      <BackstopLegList backstops={[{ conditionalId: ID }]} tick='0.1' />,
    );
    expect(container.textContent).toBe(
      `${t('tpsl-breakeven-backstop')}${t('tpsl-breakeven-backstop-dormant')}`,
    );
    expect(container.querySelectorAll('input, select').length).toBe(0);
    // The only button is the name's ⓘ hint trigger
    expect(
      [...container.querySelectorAll('button')].map((b) => b.textContent),
    ).toEqual([t('tpsl-breakeven-backstop')]);
  });

  test('armed → its price at the tick', () => {
    const { container } = render(
      <BackstopLegList
        backstops={[{ conditionalId: ID, effectiveTriggerPrice: '100.25' }]}
        tick='0.1'
      />,
    );
    expect(container.textContent).toBe(`${t('tpsl-breakeven-backstop')}100.2`);
  });

  test('none → nothing rendered', () => {
    const { container } = render(
      <BackstopLegList backstops={undefined} tick='0.1' />,
    );
    expect(container.textContent).toBe('');
  });
});

describe('BackstopInline (order-tab TP/SL row)', () => {
  test('dormant vs armed', () => {
    const dormant = render(<BackstopInline armedPriceText={undefined} />);
    expect(dormant.container.textContent).toBe(
      `${t('tpsl-breakeven-backstop')}${t('tpsl-breakeven-backstop-dormant')}`,
    );
    const armed = render(<BackstopInline armedPriceText='100.2' />);
    expect(armed.container.textContent).toBe(
      `${t('tpsl-breakeven-backstop')}100.2`,
    );
  });
});
