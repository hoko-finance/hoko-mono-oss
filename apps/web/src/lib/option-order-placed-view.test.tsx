import { describe, expect, test } from 'bun:test';
import type { NoviceOrderResult } from '@hoko/schemas';
import { render } from '@testing-library/react';
import { t } from '../i18n';
import { setupDom } from '../test/dom';
import { OrderPlacedView } from './option-orders';

/**
 * #1479: one tier of a staged TP entered as an absolute price that is already
 * crossed is skipped while the other tiers are placed. The ack used to read
 * "placed" with the tier silently missing; it must now say which tier.
 */

setupDom();

const PLACED: NoviceOrderResult = {
  orderId: '11111111-1111-4111-8111-111111111111',
  clientOrderId: 'c1',
  exchangeOrderId: 'x1',
  ref: {
    exchange: 'okx',
    marketType: 'option',
    symbol: 'BTC-USD-261225-80000-C',
  },
  side: 'buy',
  type: 'limit',
  price: '0.04',
  quantity: '1',
  baseQty: '0.01',
  status: 'open',
  simulated: false,
  tpsl: {
    templateId: '22222222-2222-4222-8222-222222222222',
    templateVersion: 1,
    attached: [],
    deferred: [{ leg: 'takeProfit', reason: 'staged_execution' }],
  },
};

const view = (placed: NoviceOrderResult) =>
  render(
    <OrderPlacedView
      placed={placed}
      asset='BTC'
      settle='coin'
      coinPrice={80000}
      onClose={() => {}}
    />,
  );

const lines = (container: HTMLElement) =>
  [...container.querySelectorAll('div')]
    .filter((d) => d.children.length === 0)
    .map((d) => d.textContent);

describe('OrderPlacedView: skipped stages (#1479)', () => {
  test('a skipped TP tier gets its own line naming the tier', () => {
    const { container } = view({
      ...PLACED,
      tpsl: {
        ...(PLACED.tpsl as NonNullable<NoviceOrderResult['tpsl']>),
        skippedStages: [
          { leg: 'takeProfit', stage: 2, reason: 'price_crossed' },
        ],
      },
    });
    expect(lines(container)).toContain(
      t('tpsl-take-profit-tier-v0-trigger-already-crossed', { v0: 2 }),
    );
  });

  test('without skippedStages no such line appears (the whole-leg lines are unchanged)', () => {
    const { container } = view(PLACED);
    const tierLine = t('tpsl-take-profit-tier-v0-trigger-already-crossed', {
      v0: 2,
    });
    expect(lines(container)).not.toContain(tierLine);
    expect(lines(container)).toContain(
      t('option-above-executed-under-hoko-monitoring-view'),
    );
  });
});
