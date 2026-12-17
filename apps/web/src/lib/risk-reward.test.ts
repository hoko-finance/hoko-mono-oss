import { describe, expect, test } from 'bun:test';
import { t } from '@/i18n';
import { riskReward, riskRewardText, weightedRiskReward } from './risk-reward';

describe('weightedRiskReward (SL label when TP is staged)', () => {
  test('each tier weighted by the size it closes; the farthest SL is the risk', () => {
    // Long 100, SL 90 / 95 → risk 10 (farthest). Tiers 110 (R 1) × 0.6 and
    // 120 (R 2) × 1.4 → (0.6 + 2.8) / 2 = 1.7
    expect(
      weightedRiskReward({
        long: true,
        entry: 100,
        tp: [
          { price: 110, qty: 0.6 },
          { price: 120, qty: 1.4 },
        ],
        sl: [95, 90],
      }),
    ).toBeCloseTo(1.7);
  });

  test('short mirrored', () => {
    expect(
      weightedRiskReward({
        long: false,
        entry: 100,
        tp: [
          { price: 90, qty: 1 },
          { price: 70, qty: 1 },
        ],
        sl: [110],
      }),
    ).toBeCloseTo(2);
  });

  test('unknown tier size, a tier on the wrong side, or no loss-side SL → none (never a guess)', () => {
    const base = { long: true, entry: 100, sl: [90] };
    expect(
      weightedRiskReward({
        ...base,
        tp: [
          { price: 110, qty: 1 },
          { price: 120, qty: undefined },
        ],
      }),
    ).toBeUndefined();
    expect(
      weightedRiskReward({
        ...base,
        tp: [
          { price: 110, qty: 1 },
          { price: 95, qty: 1 },
        ],
      }),
    ).toBeUndefined();
    // Breakeven / locked-in SL: zero risk
    expect(
      weightedRiskReward({
        long: true,
        entry: 100,
        sl: [100, 104],
        tp: [{ price: 110, qty: 1 }],
      }),
    ).toBeUndefined();
  });

  test("riskReward with one tier is that tier's own ratio", () => {
    expect(
      riskReward({ long: true, entry: 100, tp: [125], sl: [90, 95] }),
    ).toBeCloseTo(2.5);
  });

  test('text truncates to two places', () => {
    expect(riskRewardText(2 / 3)).toBe(
      t('perp-chart-risk-reward', { v: '0.66' }),
    );
  });
});
