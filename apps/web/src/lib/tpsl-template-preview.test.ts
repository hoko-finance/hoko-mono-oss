/**
 * Trigger price preview of the attach dialog's "按策略" (By strategy) tab
 * (#447).
 *
 * The ctx the attach dialog gave the preview used to have no reference price,
 * so cross-contract legs (underlying index price …) always printed "暂不可用，
 * 下单时按实时行情计算" (unavailable, computed from live market at order time)
 * — yet the position is already held, and that price is the current live
 * market. Premium legs on the position batch entry printed "委托价未确定"
 * (order price undetermined) even though the positions are all filled: the
 * truth is that N orders each have their own anchor and there's no single
 * number to print. Both are locked down by **behavior**.
 */
import { describe, expect, test } from 'bun:test';
import type { TpslTemplate } from '@hoko/schemas';
import { t } from '@/i18n';
import { previewTpslLegs, type TpslPreviewCtx } from './tpsl-templates';

/**
 * An option template as the api returns it (#1491): the rule list in
 * `optionRules` plus its lowered single legs, which the row text reads
 */
const tpl = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 't',
  scope: 'option',
  mode: 'pro',
  optionRules: [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '50',
      ratio: '100',
      exec: 'market',
      source: 'premium',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '10',
      ratio: '100',
      exec: 'market',
      source: 'underlying',
    },
  ],
  takeProfit: {
    triggerType: 'market_trigger',
    triggerPriceSource: 'premium',
    value: '50',
    execution: 'market',
  },
  stopLoss: {
    triggerType: 'market_trigger',
    triggerPriceSource: 'underlying',
    value: '10',
    execution: 'market',
  },
  breakevenAfterTp: false,
  trailingStop: false,
  laddered: false,
  isDefault: false,
  version: 1,
} as unknown as TpslTemplate;

const base: TpslPreviewCtx = {
  optionType: 'call',
  fmtPremium: (n) => String(n),
  fmtUsd: (n) => `$${n}`,
};

describe('attach-later "By strategy" preview', () => {
  test('with an underlying index price reference → cross-instrument legs print the trigger price (call SL 10% below)', () => {
    const rows = previewTpslLegs(tpl, {
      ...base,
      refPrices: { underlying: 80_000 },
    });
    const sl = rows.find((r) => r.kind === 'sl');
    expect(sl?.pending).toBe(false);
    expect(sl?.trigger).toBe('$72000');
  });

  test('no reference price (control) → still honestly marked pending', () => {
    const sl = previewTpslLegs(tpl, base).find((r) => r.kind === 'sl');
    expect(sl?.pending).toBe(true);
  });

  test('position bulk entry: premium legs say "calculated per opening order", not "order price undetermined"', () => {
    const tp = previewTpslLegs(tpl, {
      ...base,
      premiumAnchorPerOrder: true,
    }).find((r) => r.kind === 'tp');
    expect(tp?.pending).toBe(true);
    expect(tp?.trigger).toBe(t('tpsl-computed-per-opening-order-from-orders'));

    const single = previewTpslLegs(tpl, base).find((r) => r.kind === 'tp');
    expect(single?.trigger).toBe(t('tpsl-pending-order-price-not-settled-yet'));
  });

  test('single-order entry with an anchor → premium legs print the trigger price', () => {
    const tp = previewTpslLegs(tpl, { ...base, anchorPremium: 0.02 }).find(
      (r) => r.kind === 'tp',
    );
    expect(tp?.pending).toBe(false);
    expect(Number(tp?.trigger)).toBeCloseTo(0.03, 10);
  });
});
