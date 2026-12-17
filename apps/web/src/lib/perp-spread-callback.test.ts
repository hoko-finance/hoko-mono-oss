/**
 * Price-spread callback (Issue #928): the strategy is usable, and the preview
 * prints the absolute spread rather than a percentage.
 */
import { describe, expect, test } from 'bun:test';
import type { TpslTemplate } from '@hoko/schemas';
import { t } from '@/i18n';
import { perpTemplateUnusableReason } from './perp-orders';
import { previewTpslLegs } from './tpsl-templates';

const tpl = (side: 'tp' | 'sl') =>
  ({
    id: '00000000-0000-4000-8000-000000000928',
    name: 'spread',
    scope: 'perp',
    mode: 'all',
    rules: [
      {
        kind: 'trailing',
        side,
        actBasis: 'change',
        ...(side === 'tp' ? { act: '5' } : {}),
        cbMode: 'spread',
        cb: '30',
        ratio: '100',
      },
    ],
    triggerPriceType: 'mark',
    breakevenAfterTp: false,
    trailingStop: false,
    laddered: false,
    isDefault: false,
    version: 1,
  }) as unknown as TpslTemplate;
const ctx = {
  perp: { side: 'buy' as const, anchorPrice: 1000, tickSize: 0.1 },
  fmtPrice: (n: number) => String(n),
};

describe('spread pullback strategy', () => {
  test('can be ordered', () => {
    expect(perpTemplateUnusableReason(tpl('tp'))).toBeUndefined();
    expect(perpTemplateUnusableReason(tpl('sl'))).toBeUndefined();
  });
  test('SL: trails from the open price, starting line = 1000 − 30', () => {
    const [row] = previewTpslLegs(tpl('sl'), ctx);
    expect(row?.params).toContain(
      t('tpsl-trail-from-entry-retrace-abs', { cb: '30' }),
    );
    expect(row?.trigger).toBe('970');
  });
  test('TP: activation move is still %, pullback prints the spread', () => {
    const [row] = previewTpslLegs(tpl('tp'), ctx);
    expect(row?.params).toContain(
      t('tpsl-activates-favorsign-value-retrace-abs', {
        favorSign: '+',
        value: '5',
        cb: '30',
      }),
    );
  });
});
