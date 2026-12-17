/**
 * A single trailing rule that closes less than 100% (Issue #929): the strategy
 * is usable, the preview states how much it closes, the small-position hint is
 * computed from this share, and it isn't called a "移动收尾" (trailing tail) —
 * it's not staged.
 */
import { describe, expect, test } from 'bun:test';
import type { TpslTemplate } from '@hoko/schemas';
import { t } from '@/i18n';
import { perpTemplateUnusableReason } from './perp-orders';
import { perpSubLotStages, previewTpslLegs } from './tpsl-templates';

const tpl = {
  id: '00000000-0000-4000-8000-000000000929',
  name: 'half-trail',
  scope: 'perp',
  mode: 'all',
  rules: [
    {
      kind: 'trailing',
      side: 'tp',
      actBasis: 'change',
      act: '3',
      cbMode: 'ratio',
      cb: '1',
      ratio: '50',
    },
  ],
  triggerPriceType: 'mark',
  breakevenAfterTp: false,
  trailingStop: false,
  laddered: false,
  isDefault: false,
  version: 1,
} as unknown as TpslTemplate;

describe('single trailing rule closing 50%', () => {
  test('the strategy can be ordered', () => {
    expect(perpTemplateUnusableReason(tpl)).toBeUndefined();
  });

  test('preview: the leg name is just "Take-profit", the params carry the close ratio', () => {
    const rows = previewTpslLegs(tpl, {
      perp: { side: 'buy', anchorPrice: 100, tickSize: 0.1 },
      fmtPrice: (n) => String(n),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.label).toBe(t('perp-take-profit'));
    expect(rows[0]?.params).toContain(
      t('tpsl-trailing-close-ratio-suffix', { ratio: '50' }),
    );
  });

  test('the small-position hint uses the 50% share: 0.003 × 50% is below the lot 0.002', () => {
    const stages = perpSubLotStages(tpl, 0.003, 0.002);
    expect(stages).toEqual([
      expect.objectContaining({ kind: 'tp', ratio: 50 }),
    ]);
  });
});
