/**
 * SL side "fixed + trailing" (Issue #993): one fixed stop-loss guards the bulk,
 * one trailing stop follows the rally. The strategy can be ordered, and the
 * order panel preview shows two SL rows — the fixed one prints its trigger
 * price, the trailing one is called "移动收尾" (trailing tail), says "从开仓价起
 * 跟踪" (tracks from the entry price) and prints the starting hard stop line,
 * without mentioning an activation distance that doesn't exist.
 */
import { describe, expect, test } from 'bun:test';
import type { TpslTemplate } from '@hoko/schemas';
import { t } from '@/i18n';
import { perpTemplateUnusableReason } from './perp-orders';
import { previewTpslLegs } from './tpsl-templates';

const tpl = {
  id: '00000000-0000-4000-8000-000000000993',
  name: 'fixed-plus-trailing-sl',
  scope: 'perp',
  mode: 'all',
  rules: [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '3',
      ratio: '50',
      exec: 'market',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '3',
      ratio: '50',
      exec: 'market',
    },
    {
      kind: 'trailing',
      side: 'sl',
      actBasis: 'change',
      cbMode: 'ratio',
      cb: '2',
      ratio: '50',
    },
    { kind: 'breakeven', side: 'sl' },
  ],
  triggerPriceType: 'mark',
  breakevenAfterTp: true,
  trailingStop: true,
  laddered: false,
  isDefault: false,
  version: 1,
} as unknown as TpslTemplate;

describe('SL fixed 50% + trailing 50%', () => {
  test('the strategy can be ordered', () => {
    expect(perpTemplateUnusableReason(tpl)).toBeUndefined();
  });

  test('preview: two SLs, the trailing one trails from the open price and prints the starting SL line', () => {
    const rows = previewTpslLegs(tpl, {
      perp: { side: 'buy', anchorPrice: 100, tickSize: 0.1 },
      fmtPrice: (n) => String(n),
    }).filter((r) => r.kind === 'sl');
    expect(rows).toHaveLength(2);
    const [fixed, trail] = rows;
    expect(fixed?.trigger).toBe('97');
    expect(fixed?.triggerLabel).toBe(t('positions-trigger-price'));
    expect(trail?.label).toBe(
      t('tpsl-name-trailing-tail', { name: t('perp-stop-loss') }),
    );
    expect(trail?.triggerLabel).toBe(t('tpsl-initial-stop-line'));
    expect(trail?.trigger).toBe('98');
    expect(
      trail?.params.startsWith(
        t('tpsl-trail-from-entry-retrace-trailingoffset', {
          trailingOffset: '2',
        }) + t('tpsl-trailing-close-ratio-suffix', { ratio: '50' }),
      ),
    ).toBe(true);
  });
});
