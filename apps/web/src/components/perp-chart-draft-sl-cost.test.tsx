import { describe, expect, test } from 'bun:test';
import { act, render } from '@testing-library/react';
import { t } from '@/i18n';
import { draftLegKey } from '@/lib/vela/draft-tpsl';
import { setupDom } from '../test/dom';
import { useChartDraftSlCost } from './perp-chart-draft-sl-cost';
import type { ChartPick } from './perp-chart-pick-order';

setupDom();

const draft: ChartPick = {
  order: { side: 'buy', kind: 'limit' },
  price: '100000.0',
  tpsl: {
    sl: '99000.0',
    tp: [
      { id: 1, price: '102000.0', ratio: '50' },
      { id: 2, price: '104000.0', ratio: '50' },
    ],
  },
};
const at = { top: 300, bottom: 316, left: 500, right: 560 };

function mount(pick: ChartPick = draft) {
  let hover: (key: string | undefined, a?: typeof at) => void = () => {};
  function Host() {
    const h = useChartDraftSlCost({
      draft: pick,
      qty: 0.1,
      exchange: 'okx',
      tick: '0.1',
      slippagePct: 0.1,
      band: undefined,
      busy: false,
    });
    hover = h.hover;
    return <>{h.popover}</>;
  }
  render(<Host />);
  return (key: string | undefined) => act(() => hover(key, at));
}

describe('draft leg price-tag popover', () => {
  test('a TP tier: the estimated profit on its share', () => {
    const hover = mount();
    hover(draftLegKey({ leg: 'tp', id: 2 }));
    const body = document.body.textContent ?? '';
    expect(body).toContain(
      t('perp-chart-draft-tp-profit-title-share', {
        price: '104,000.0',
        share: '50',
      }),
    );
    expect(body).toContain(t('perp-chart-draft-tp-profit-gain'));
    // 0.05 × 4,000
    expect(body).toContain('+$200.00');
    hover(undefined);
    expect(document.body.textContent).not.toContain(
      t('perp-chart-draft-tp-profit-gain'),
    );
  });

  test('a single full TP has no share in the title; the SL still shows its loss', () => {
    const hover = mount({
      ...draft,
      tpsl: { sl: '99000.0', tp: [{ id: 3, price: '101000.0', ratio: '100' }] },
    });
    hover(draftLegKey({ leg: 'tp', id: 3 }));
    expect(document.body.textContent).toContain(
      t('perp-chart-draft-tp-profit-title', { price: '101,000.0' }),
    );
    hover(draftLegKey({ leg: 'sl' }));
    expect(document.body.textContent).toContain(
      t('perp-chart-draft-sl-cost-title', { price: '99,000.0' }),
    );
  });
});
