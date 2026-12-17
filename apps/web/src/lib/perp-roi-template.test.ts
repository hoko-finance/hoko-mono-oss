/**
 * Perp ROE-based strategies (Issue #924): the strategy management page /
 * dropdown no longer greys them out as "暂不可下单" (not orderable yet), and
 * the order panel previews the same trigger price as the server using this
 * side's leverage.
 */
import { describe, expect, test } from 'bun:test';
import type { TpslTemplate } from '@hoko/schemas';
import { t } from '@/i18n';
import { perpTemplateUnusableReason } from './perp-orders';
import {
  perpTemplateShape,
  previewTpslLegs,
  sizingBasisNotice,
  type TpslPerpPreviewCtx,
} from './tpsl-templates';

/** The one in the screenshot: SL -5% (ROE), close 100% (limit) */
const roiTpl = (
  rules: NonNullable<TpslTemplate['rules']> = [
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'roi',
      value: '5',
      ratio: '100',
      exec: 'limit',
    },
  ],
) =>
  ({
    id: '00000000-0000-4000-8000-000000000924',
    name: 'roi',
    scope: 'perp',
    mode: 'all',
    rules,
    triggerPriceType: 'mark',
    breakevenAfterTp: false,
    trailingStop: false,
    laddered: false,
    isDefault: false,
    version: 1,
  }) as unknown as TpslTemplate;

const ctx = (leverage?: number): TpslPerpPreviewCtx => ({
  perp: {
    side: 'buy',
    anchorPrice: 100,
    tickSize: 0.1,
    ...(leverage !== undefined ? { leverage } : {}),
  },
  fmtPrice: (n) => String(n),
});

describe('perp strategies on the ROE basis', () => {
  test('no longer "not orderable", but carry a note about conversion at the order leverage', () => {
    expect(perpTemplateUnusableReason(roiTpl())).toBeUndefined();
    expect(sizingBasisNotice(roiTpl())).toBe(
      t('tpsl-roi-converted-at-order-leverage'),
    );
  });

  test('the PnL amount basis can be ordered too (#927), the note switches to the qty-conversion sentence', () => {
    const pnl = roiTpl([
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'pnl',
        value: '30',
        ratio: '100',
        exec: 'market',
      },
    ]);
    expect(perpTemplateUnusableReason(pnl)).toBeUndefined();
    expect(sizingBasisNotice(pnl)).toBe(t('tpsl-pnl-converted-at-order-size'));
  });

  test('PnL amount preview uses the qty of this order × anchor: notional 1000, TP gaining 30 → 103', () => {
    const pnl = roiTpl([
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'pnl',
        value: '30',
        ratio: '100',
        exec: 'market',
      },
    ]);
    const tp = previewTpslLegs(pnl, {
      perp: { side: 'buy', anchorPrice: 100, tickSize: 0.1, quantity: 10 },
      fmtPrice: (n) => String(n),
    }).find((r) => r.kind === 'tp');
    expect(tp?.trigger).toBe('103');
    // No size entered: don't print a price from a made-up size
    expect(previewTpslLegs(pnl, ctx(10))).toEqual([]);
  });

  test('preview converts at the panel leverage: at 10x an SL of -5% ROE = 99.5', () => {
    const sl = previewTpslLegs(roiTpl(), ctx(10)).find((r) => r.kind === 'sl');
    expect(sl?.pending).toBe(false);
    expect(sl?.trigger).toBe('99.5');
  });

  test('no guessing without leverage: shaped to sizing_required, the preview shows no row', () => {
    expect(perpTemplateShape(roiTpl(), {})).toEqual({
      ok: false,
      reason: 'sizing_required',
    });
    expect(previewTpslLegs(roiTpl(), ctx())).toEqual([]);
  });
});
