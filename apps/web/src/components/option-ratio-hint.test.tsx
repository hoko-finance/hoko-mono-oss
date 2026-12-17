import { describe, expect, test } from 'bun:test';
import type { OptionPanelPosition } from '@hoko/schemas';
import { render } from '@testing-library/react';
import { t } from '../i18n';
import { setupDom } from '../test/dom';
import { OptionRatioHintBody } from './option-ratio-hint';

/**
 * The "扣手续费后" (After fees) tier's **denominator only holds for the
 * buyer**; this test pins exactly that.
 *
 * The exchange's `unrealizedPnlRatio` is a single number and its denominator
 * is only known by testing: on four long positions on OKX demo trading,
 * `upl ÷ opening premium` matched it digit for digit, so on the buyer side
 * "fee ÷ opening premium" can be used to derive the after-fee return. A
 * sell-to-open position ties up margin and the premium is a small amount
 * received, so the same formula inflates this tier several-fold — printing a
 * percentage with no basis.
 *
 * Why it must be a component-level test: the failure mode is "copy changed,
 * numbers still computed" (that is how pre-release review caught it — the
 * comment said "buyer only" while the net ternary computed for both sides).
 * A pure-function test can't see that fork; only rendering and checking
 * whether that cell exists can.
 */

setupDom();

const LONG: OptionPanelPosition = {
  ref: {
    exchange: 'okx',
    symbol: 'BTC-USD-261225-100000-C',
    marketType: 'option',
  },
  side: 'long',
  quantity: '0.05',
  entryPrice: '0.037',
  markPrice: '0.0443',
  unrealizedPnl: '0.00039',
  unrealizedPnlRatio: '0.2109088458133622',
  realizedPnl: '-0.000015',
  realizedPnlParts: { closingPnl: '0', funding: '0', fee: '-0.000015' },
} as OptionPanelPosition;

/** Opening premium = 0.037 × 0.05 */
const PREMIUM = 0.00185;
const fmt = (v: string | number) => `${Number(v)} BTC`;

function body(p: OptionPanelPosition) {
  const { container } = render(
    <OptionRatioHintBody position={p} entryPremium={PREMIUM} format={fmt} />,
  );
  return container.textContent ?? '';
}

describe('option return explanation', () => {
  test('buyer: the definition formula + after fees (ratio + fees ÷ opening premium)', () => {
    const text = body(LONG);
    expect(text).toContain(t('perp-after-fees'));
    // 21.09% − 0.000015/0.00185 = 20.28% (truncated, not rounded)
    expect(text).toContain('+20.28%');
    expect(text).toContain(t('positions-net-fees'));
  });

  test('seller: only the source sentence, no percentage computed', () => {
    const text = body({ ...LONG, side: 'short' });
    expect(text).not.toContain(t('perp-after-fees'));
    expect(text).not.toContain('%');
    expect(text).toContain(t('option-roe-comes-from-exchange-matches-figure'));
  });

  test('no fee breakdown (Deribit only gives the total): only the definition formula', () => {
    const { realizedPnlParts: _drop, ...noParts } = LONG;
    const text = body(noParts as OptionPanelPosition);
    expect(text).not.toContain(t('perp-after-fees'));
    expect(text).toContain(t('option-roe-unrealized-pnl-entry-premium'));
  });
});
