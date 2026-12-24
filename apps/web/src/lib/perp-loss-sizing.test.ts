import { describe, expect, test } from 'bun:test';
import { PERP_NEW_RULE_DEFAULTS, perpAdhocTemplateCreate } from '@hoko/schemas';
import { t } from '../i18n';
import {
  type AtrStop,
  atrLiqWarning,
  atrStopBeyondLiq,
  lossLegsBlock,
  lossLegsBlockText,
  lossMoveText,
  lossPerUnit,
  lossPickLegs,
  lossPickPlan,
  lossSideOutline,
  lossStopChangePct,
  lossStopTemplate,
  lossTpChangePct,
  orderStopPlan,
  perpLossForQuantity,
  perpQuantityForLoss,
  stopPctKey,
} from './perp-loss-sizing';
import { perpOrderQty } from './perp-order-qty';
import {
  perpPreviewAnchor,
  perpTpslPreviewAnchor,
} from './perp-preview-anchor';
import { planFillAnchor } from './vela/plan-lines';

/**
 * Ordering by loss amount (#1972): loss → size / stop price / price move,
 * and the one-off stop the order carries
 */

const ISSUE = { price: 51_000, leverage: 20, stopPct: 50 };

describe('lossSideOutline: where the stop sits', () => {
  test('the issue example: 50% at 20x on 51,000 → long stop 49,725 (price −2.50%)', () => {
    const o = lossSideOutline({ side: 'buy', ...ISSUE });
    expect(o.stop).toBeCloseTo(49_725, 6);
    expect(o.movePct).toBeCloseTo(-2.5, 9);
    expect(lossMoveText(o.movePct ?? 0)).toBe('−2.50%');
  });

  test('a short stops the same distance above', () => {
    const o = lossSideOutline({ side: 'sell', ...ISSUE });
    expect(o.stop).toBeCloseTo(52_275, 6);
    expect(lossMoveText(o.movePct ?? 0)).toBe('+2.50%');
  });

  test('nothing made up when price / leverage are unknown', () => {
    expect(lossSideOutline({ side: 'buy', ...ISSUE, price: 0 }).stop).toBe(
      undefined,
    );
    expect(lossSideOutline({ side: 'buy', ...ISSUE, leverage: 0 }).stop).toBe(
      undefined,
    );
  });
});

describe('size from the loss', () => {
  test('10 U → 0.0078 BTC on a 0.0001 lot (floored, never rounded up)', () => {
    // 10 ÷ 1,275 = 0.007843…
    expect(perpQuantityForLoss({ loss: 10, ...ISSUE })).toBeCloseTo(
      10 / 1_275,
      12,
    );
    const q = perpOrderQty(
      {
        value: 10,
        unit: 'loss',
        price: ISSUE.price,
        contractMultiplier: 0,
        leverage: { long: 20, short: 20 },
        lotSize: 0.0001,
        qtyDp: 4,
        stopPct: 50,
      },
      'buy',
    );
    expect(q).toBe(0.0078);
  });

  test('per side: a different leverage per side is a different stop and a different size', () => {
    const params = {
      value: 10,
      unit: 'loss' as const,
      price: ISSUE.price,
      contractMultiplier: 0,
      leverage: { long: 20, short: 10 },
      lotSize: 0.0001,
      qtyDp: 4,
      stopPct: 50,
    };
    expect(perpOrderQty(params, 'buy')).toBe(0.0078);
    // 10x: stop 5% away → 10 ÷ 2,550 = 0.00392…
    expect(perpOrderQty(params, 'sell')).toBe(0.0039);
  });

  test('the reference price is the panel’s: limit = limit price, plan = trigger, market = last', () => {
    const anchor = (over: Partial<Parameters<typeof perpPreviewAnchor>[0]>) =>
      perpPreviewAnchor({
        plan: false,
        planLimit: false,
        bboMode: false,
        needsPrice: false,
        price: 0,
        triggerPrice: 0,
        bboBuy: 0,
        bboSell: 0,
        lastPrice: 51_000,
        ...over,
      }).price;
    const qty = (price: number) =>
      perpQuantityForLoss({ loss: 10, price, leverage: 20, stopPct: 50 });
    expect(anchor({})).toBe(51_000);
    expect(anchor({ needsPrice: true, price: 50_000 })).toBe(50_000);
    expect(anchor({ plan: true, triggerPrice: 52_000 })).toBe(52_000);
    // A lower reference = a nearer stop in price = a bigger size
    expect(qty(50_000)).toBeGreaterThan(qty(51_000));
  });

  test('no size when it can’t be worked out', () => {
    expect(perpQuantityForLoss({ loss: 10, ...ISSUE, price: 0 })).toBe(0);
    expect(perpQuantityForLoss({ loss: 10, ...ISSUE, leverage: 0 })).toBe(0);
    expect(perpQuantityForLoss({ loss: 10, ...ISSUE, stopPct: 0 })).toBe(0);
    expect(perpQuantityForLoss({ loss: 0, ...ISSUE })).toBe(0);
  });
});

describe('lossStopTemplate: the one-off stop + TP the order carries (#1974)', () => {
  test('one SL and one TP: change −X÷lev % and ×R:R, 100% each, SL mark + market, TP last + limit', () => {
    expect(lossStopTemplate(50, 20, 2)).toEqual({
      rules: [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '2.5',
          ratio: '100',
          exec: 'market',
        },
        {
          kind: 'fixed',
          side: 'tp',
          basis: 'change',
          value: '5',
          ratio: '100',
          exec: 'limit',
        },
      ],
      triggerPriceType: 'last',
      tpTriggerPriceType: 'last',
      slTriggerPriceType: 'mark',
    });
  });

  test('the TP is the new-rule default (PERP_NEW_RULE_DEFAULTS.tp.fixed)', () => {
    const tpl = lossStopTemplate(50, 20, 2);
    const tp = tpl?.rules.find((r) => r.side === 'tp');
    expect(tp && 'exec' in tp ? tp.exec : undefined).toBe(
      PERP_NEW_RULE_DEFAULTS.tp.fixed.exec,
    );
    expect(tpl?.tpTriggerPriceType).toBe(PERP_NEW_RULE_DEFAULTS.tp.fixed.src);
  });

  test('passes the adhoc endpoint’s own schema (an ROE rule would not: sizing_required)', () => {
    expect(
      perpAdhocTemplateCreate.safeParse(lossStopTemplate(50, 20, 2)).success,
    ).toBe(true);
    expect(
      perpAdhocTemplateCreate.safeParse(lossStopTemplate(50, 3, 3.5)).success,
    ).toBe(true);
    const roi = {
      ...lossStopTemplate(50, 20, 2),
      rules: [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'roi',
          value: '50',
          ratio: '100',
          exec: 'market',
        },
      ],
    };
    expect(perpAdhocTemplateCreate.safeParse(roi).success).toBe(false);
  });

  test('same percent + leverage + ratio → byte-identical rules, so the server dedupe reuses one row', () => {
    for (const [pct, lev, rr] of [
      [50, 20, 2],
      [50, 3, 3.5],
      [80, 125, 1],
    ] as const)
      expect(JSON.stringify(lossStopTemplate(pct, lev, rr))).toBe(
        JSON.stringify(lossStopTemplate(pct, lev, rr)),
      );
    // …and the chart's orders build the very same one (lossPickPlan)
    const pick = lossPickPlan({
      side: 'buy',
      kind: 'limit',
      price: 50_000,
      loss: 10,
      leverage: 20,
      stopPct: 50,
      rewardRisk: 2,
      lotSize: 0.0001,
      qtyDp: 4,
    });
    expect(JSON.stringify(pick?.create)).toBe(
      JSON.stringify(lossStopTemplate(50, 20, 2)),
    );
    // A different ratio is a different strategy
    expect(JSON.stringify(lossStopTemplate(50, 20, 3))).not.toBe(
      JSON.stringify(lossStopTemplate(50, 20, 2)),
    );
  });

  test('a repeating ratio is floored to 6 decimals (the stop lands a hair nearer, never further)', () => {
    expect(lossStopChangePct(50, 3)).toBe('16.666666');
    expect(lossStopChangePct(80, 125)).toBe('0.64');
  });

  test('the TP is the floored stop × R:R, floored again (1 / 2 / 3.5)', () => {
    expect(lossTpChangePct(50, 20, 1)).toBe('2.5');
    expect(lossTpChangePct(50, 20, 2)).toBe('5');
    expect(lossTpChangePct(50, 20, 3.5)).toBe('8.75');
    // 16.666666 × 3.5 = 58.333331
    expect(lossTpChangePct(50, 3, 3.5)).toBe('58.333331');
    expect(lossTpChangePct(50, 20, 0)).toBeUndefined();
  });

  test('no template without a usable leverage / percent / ratio', () => {
    expect(lossStopTemplate(50, 0, 2)).toBeUndefined();
    expect(lossStopTemplate(0, 20, 2)).toBeUndefined();
    expect(lossStopTemplate(50, 20, 0)).toBeUndefined();
  });
});

describe('lossSideOutline: the TP at the stop distance × R:R (#1974)', () => {
  test('long at 20x / 50% / R:R 2 on 51,000: SL 49,725 (−2.50%), TP 53,550 (+5.00%)', () => {
    const o = lossSideOutline({ side: 'buy', ...ISSUE, rewardRisk: 2 });
    expect(o.tp).toBeCloseTo(53_550, 6);
    expect(lossMoveText(o.tpMovePct ?? 0)).toBe('+5.00%');
  });
  test('short mirrors it; without a ratio no TP is made up', () => {
    const o = lossSideOutline({ side: 'sell', ...ISSUE, rewardRisk: 3.5 });
    expect(o.tp).toBeCloseTo(51_000 - 1_275 * 3.5, 6);
    expect(lossMoveText(o.tpMovePct ?? 0)).toBe('−8.75%');
    expect(lossSideOutline({ side: 'buy', ...ISSUE }).tp).toBeUndefined();
  });
});

describe('lossPickPlan: a chart order sized by the loss amount (#1974)', () => {
  const base = {
    loss: 10,
    leverage: 20,
    stopPct: 50,
    rewardRisk: 2,
    lotSize: 0.0001,
    qtyDp: 4,
  };

  test.each([
    // [side, kind, price, limit, mark, anchor]
    ['buy', 'limit', 50_000, undefined, 51_000, 50_000],
    ['sell', 'limit', 52_000, undefined, 51_000, 52_000],
    ['buy', 'stop', 52_000, undefined, 51_000, 52_000],
    ['sell', 'stop', 50_000, undefined, 51_000, 50_000],
    // A stop limit fills at the more conservative of trigger and limit:
    // the trigger, as a Buy Stop Limit's limit sits above it
    ['buy', 'stop-limit', 52_000, 52_052, 51_000, 52_000],
    ['sell', 'stop-limit', 50_000, 49_950, 51_000, 50_000],
    // A marketable limit (picked across the price on an index / mark
    // chart) is converted from the mark, where it fills — the server's own
    // anchor, so the loss at the stop stays the amount
    ['buy', 'limit', 52_000, undefined, 51_000, 51_000],
    ['sell', 'limit', 50_000, undefined, 51_000, 51_000],
  ] as const)(
    '%s %s @ %d: anchored where the server converts the legs from',
    (side, kind, price, limitPrice, markPrice, anchor) => {
      const p = lossPickPlan({
        ...base,
        side,
        kind,
        price,
        ...(limitPrice ? { limitPrice } : {}),
        markPrice,
      });
      expect(p?.anchor).toBe(anchor);
      // The same anchor the chart's plan-order legs are judged against
      if (kind !== 'limit')
        expect(
          planFillAnchor({
            side,
            triggerPrice: String(price),
            execution: kind === 'stop-limit' ? 'limit' : 'market',
            ...(limitPrice ? { price: String(limitPrice) } : {}),
          }),
        ).toBe(anchor);
      const dist = anchor * 0.025;
      const dir = side === 'buy' ? 1 : -1;
      expect(p?.stop).toBeCloseTo(anchor - dir * dist, 6);
      expect(p?.tp).toBeCloseTo(anchor + dir * dist * 2, 6);
      // loss ÷ stop distance, floored to the lot: never loses more
      expect(p?.quantity).toBe(Math.floor((10 / dist) * 1e4) / 1e4);
      expect((p?.quantity ?? 0) * dist).toBeLessThanOrEqual(10 + 1e-9);
    },
  );

  test.each([1, 2, 3.5])('R:R %d: TP distance = SL distance × R:R', (rr) => {
    for (const side of ['buy', 'sell'] as const) {
      const p = lossPickPlan({
        ...base,
        rewardRisk: rr,
        side,
        kind: 'limit',
        price: 50_000,
      });
      if (!p) throw new Error('no plan');
      expect(
        Math.abs(p.tp - p.anchor) / Math.abs(p.anchor - p.stop),
      ).toBeCloseTo(rr, 9);
      expect(JSON.stringify(p.create)).toBe(
        JSON.stringify(lossStopTemplate(50, 20, rr)),
      );
    }
  });

  test('the same size as the order form’s loss unit at the same price', () => {
    const p = lossPickPlan({
      ...base,
      side: 'buy',
      kind: 'limit',
      price: 51_000,
    });
    expect(p?.quantity).toBe(
      perpOrderQty(
        {
          value: 10,
          unit: 'loss',
          price: 51_000,
          contractMultiplier: 0,
          leverage: { long: 20, short: 20 },
          lotSize: 0.0001,
          qtyDp: 4,
          stopPct: 50,
        },
        'buy',
      ),
    );
  });

  test('nothing when it can’t be worked out', () => {
    expect(
      lossPickPlan({
        ...base,
        leverage: 0,
        side: 'buy',
        kind: 'limit',
        price: 1,
      }),
    ).toBeUndefined();
    expect(
      lossPickPlan({ ...base, loss: 0, side: 'buy', kind: 'limit', price: 1 }),
    ).toBeUndefined();
    expect(
      lossPickPlan({ ...base, side: 'buy', kind: 'stop', price: 0 }),
    ).toBeUndefined();
  });
});

describe('orderStopPlan: what the order request carries', () => {
  const PICKED = '22222222-2222-4222-8222-222222222222';

  test('loss unit: only the loss stop + TP — the picked / default strategy is not carried', () => {
    const plan = orderStopPlan({
      unit: 'loss',
      side: 'buy',
      templateId: PICKED,
      stopPct: 50,
      rewardRisk: 2,
      leverage: 20,
    });
    expect(plan.kind).toBe('loss-stop');
    expect(plan.kind === 'loss-stop' ? plan.create : undefined).toEqual(
      lossStopTemplate(50, 20, 2),
    );
    // One SL + one TP (#1974; #1972 carried the SL alone)
    expect(
      plan.kind === 'loss-stop' ? plan.create.rules.map((r) => r.side) : [],
    ).toEqual(['sl', 'tp']);
    expect(JSON.stringify(plan)).not.toContain(PICKED);
  });

  test('loss unit without a leverage: blocked, never sent bare', () => {
    expect(
      orderStopPlan({
        unit: 'loss',
        side: 'buy',
        templateId: PICKED,
        stopPct: 50,
        rewardRisk: 2,
        leverage: 0,
      }),
    ).toEqual({ kind: 'blocked' });
  });

  test('loss unit, a short whose TP would sit at or below zero: blocked; the long still goes (#1976)', () => {
    const at1x = {
      unit: 'loss',
      templateId: PICKED,
      stopPct: 50,
      rewardRisk: 2,
      leverage: 1,
    };
    expect(orderStopPlan({ ...at1x, side: 'sell' })).toEqual({
      kind: 'blocked',
    });
    expect(orderStopPlan({ ...at1x, side: 'buy' }).kind).toBe('loss-stop');
  });

  test.each(['base', 'quote', 'cont', 'lot', 'cost'])(
    'other units (%s): exactly the strategy chosen before, or none',
    (unit) => {
      expect(
        orderStopPlan({
          unit,
          side: 'sell',
          templateId: PICKED,
          stopPct: 50,
          rewardRisk: 2,
          leverage: 20,
        }),
      ).toEqual({ kind: 'strategy', templateId: PICKED });
      expect(
        orderStopPlan({
          unit,
          side: 'sell',
          templateId: undefined,
          stopPct: 50,
          rewardRisk: 2,
          leverage: 20,
        }),
      ).toEqual({ kind: 'strategy', templateId: undefined });
    },
  );
});

/**
 * #1976 (review of the #1971 release). A short's TP is the anchor × (1 −
 * change %): at a change of 100% or more it is at or below zero. The
 * strategy has no side and still builds, so every entry point used to send
 * it and leave the refusal to the server.
 */
describe('lossLegsBlock: whether a side can carry the stop + TP (#1976)', () => {
  test.each([
    // [stop %, leverage, R:R, TP change %]
    [50, 1, 2, '100'],
    [80, 2, 2.5, '100'],
    [50, 5, 10, '100'],
    [80, 1, 2, '160'],
  ])(
    '%s%% at %sx with R:R %s: the short is blocked, the long is not',
    (stopPct, leverage, rewardRisk, tp) => {
      const a = { stopPct, leverage, rewardRisk };
      expect(lossTpChangePct(stopPct, leverage, rewardRisk)).toBe(tp);
      expect(lossLegsBlock({ ...a, side: 'sell' })).toBe('tp-beyond-zero');
      expect(lossLegsBlock({ ...a, side: 'buy' })).toBeUndefined();
      // The strategy itself builds either way: it is the side that decides
      expect(lossStopTemplate(stopPct, leverage, rewardRisk)).toBeDefined();
    },
  );

  test('just under 100% still goes (50% at 5x with R:R 9.9 → 99%)', () => {
    const a = { stopPct: 50, leverage: 5, rewardRisk: 9.9 };
    expect(lossLegsBlock({ ...a, side: 'sell' })).toBeUndefined();
  });

  test('no leverage: both sides, as before', () => {
    const a = { stopPct: 50, leverage: 0, rewardRisk: 2 };
    expect(lossLegsBlock({ ...a, side: 'buy' })).toBe('no-leverage');
    expect(lossLegsBlock({ ...a, side: 'sell' })).toBe('no-leverage');
    expect(lossLegsBlockText({ ...a, side: 'sell' })).toBe(
      t('perp-loss-no-leverage'),
    );
  });

  test('the reason names the fall and what it is made of — not "leverage unavailable"', () => {
    const text = lossLegsBlockText({
      side: 'sell',
      stopPct: 50,
      leverage: 1,
      rewardRisk: 2,
    });
    expect(text).toBe(
      t('perp-loss-short-tp-beyond-zero-v0-v1-v2-v3', {
        v0: '100',
        v1: '50%',
        v2: '1x',
        v3: 2,
      }),
    );
    expect(text).not.toBe(t('perp-loss-no-leverage'));
    expect(
      lossLegsBlockText({
        side: 'buy',
        stopPct: 50,
        leverage: 1,
        rewardRisk: 2,
      }),
    ).toBeUndefined();
  });
});

describe('lossPickLegs: the legs without the loss-led size (#1976)', () => {
  const order = { leverage: 20, stopPct: 50, rewardRisk: 2 };

  test('the same anchor, legs and strategy as lossPickPlan, with no amount needed', () => {
    const args = {
      ...order,
      side: 'sell' as const,
      kind: 'limit' as const,
      price: 52_000,
      markPrice: 51_000,
    };
    const legs = lossPickLegs(args);
    const plan = lossPickPlan({ ...args, loss: 10, lotSize: 0.0001, qtyDp: 4 });
    expect(legs?.anchor).toBe(52_000);
    expect(legs?.stop).toBeCloseTo(53_300, 6);
    expect(legs?.tp).toBeCloseTo(49_400, 6);
    expect(legs?.create).toEqual(lossStopTemplate(50, 20, 2));
    expect(plan).toMatchObject({ ...legs });
    // 10 ÷ (52,000 × 2.5%) = 0.00769… → the 0.0001 lot
    expect(plan?.quantity).toBe(0.0076);
  });

  test('a short whose TP would sit at or below zero: no legs, no plan — never "TP 0"', () => {
    const args = {
      stopPct: 50,
      leverage: 1,
      rewardRisk: 2,
      kind: 'limit' as const,
      price: 52_000,
      markPrice: 51_000,
    };
    expect(lossPickLegs({ ...args, side: 'sell' })).toBeUndefined();
    expect(
      lossPickPlan({
        ...args,
        side: 'sell',
        loss: 10,
        lotSize: 0.0001,
        qtyDp: 4,
      }),
    ).toBeUndefined();
    // Buy Limit under the mark so it rests: TP at +100%
    const long = lossPickLegs({ ...args, side: 'buy', price: 50_000 });
    expect(long?.tp).toBeCloseTo(100_000, 6);
  });
});

/**
 * The order form under the loss unit (#1976): each side is sized, and its
 * legs shown, at the anchor the server converts the legs from
 * (`perpTpslPreviewAnchor` → `PerpOrderQtyParams.lossPrice`), not at the
 * margin-estimate price. The numbers are the review's: mark 100,000, 20x,
 * stop 50% (2.5% in price), loss 10 U
 */
describe('the order form sizes each side at the server’s anchor (#1976)', () => {
  const form = (over: {
    price?: number;
    needsPrice?: boolean;
    plan?: boolean;
    planLimit?: boolean;
    triggerPrice?: number;
  }) => {
    const p = {
      plan: false,
      planLimit: false,
      bboMode: false,
      needsPrice: true,
      price: 0,
      triggerPrice: 0,
      bboBuy: 0,
      bboSell: 0,
      lastPrice: 100_000,
      ...over,
    };
    const anchor = (side: 'buy' | 'sell') =>
      perpTpslPreviewAnchor({ ...p, side, markPrice: 100_000 }).price;
    const lossPrice = { buy: anchor('buy'), sell: anchor('sell') };
    const params = {
      value: 10,
      unit: 'loss' as const,
      // What every other unit converts at (the margin estimate's price)
      price: perpPreviewAnchor(p).price,
      contractMultiplier: 0,
      leverage: { long: 20, short: 20 },
      lotSize: 0.0001,
      qtyDp: 4,
      stopPct: 50,
      lossPrice,
    };
    return { params, lossPrice };
  };

  test('a marketable sell limit (90,000 under a mark of 100,000) is sized at the mark: 0.004, stop ≈ 102,500', () => {
    const { params, lossPrice } = form({ price: 90_000 });
    expect(lossPrice).toEqual({ buy: 90_000, sell: 100_000 });
    expect(perpOrderQty(params, 'sell')).toBe(0.004);
    // Without the anchor it came out at the limit: 10 ÷ 2,250 = 0.0044,
    // losing 11.11 at the stop the server places
    const { lossPrice: _, ...old } = params;
    expect(perpOrderQty(old, 'sell')).toBe(0.0044);
    const o = lossSideOutline({
      side: 'sell',
      price: lossPrice.sell,
      leverage: 20,
      stopPct: 50,
      rewardRisk: 2,
    });
    expect(o.stop).toBeCloseTo(102_500, 6);
    expect(o.tp).toBeCloseTo(95_000, 6);
    // The buy at the same price rests off the book: its own price
    expect(perpOrderQty(params, 'buy')).toBe(0.0044);
  });

  test('a marketable buy limit (110,000 over the mark) is sized at the mark; the sell rests at its price', () => {
    const { params, lossPrice } = form({ price: 110_000 });
    expect(lossPrice).toEqual({ buy: 100_000, sell: 110_000 });
    expect(perpOrderQty(params, 'buy')).toBe(0.004);
    // 10 ÷ (110,000 × 2.5%) = 0.003636…
    expect(perpOrderQty(params, 'sell')).toBe(0.0036);
  });

  test('a market order and a limit resting off the book: unchanged', () => {
    const market = form({ needsPrice: false });
    expect(market.lossPrice).toEqual({ buy: 100_000, sell: 100_000 });
    expect(perpOrderQty(market.params, 'buy')).toBe(0.004);
    const { lossPrice: _, ...old } = market.params;
    expect(perpOrderQty(old, 'buy')).toBe(0.004);
  });

  test('a plan limit whose limit is on the far side of its trigger anchors at the trigger', () => {
    // Sell: trigger 95,000, limit 94,000 → max(limit, trigger)
    const { params, lossPrice } = form({
      plan: true,
      planLimit: true,
      triggerPrice: 95_000,
      price: 94_000,
    });
    expect(lossPrice.sell).toBe(95_000);
    expect(lossPrice.buy).toBe(94_000);
    // 10 ÷ (95,000 × 2.5%) = 0.00421…
    expect(perpOrderQty(params, 'sell')).toBe(0.0042);
  });
});

describe('fee-inclusive loss (#2226): open + close at the taker rate', () => {
  test('lossPerUnit: move + entry × f + stop × f; no rate = the move', () => {
    expect(lossPerUnit(50_000, 49_000)).toBe(1_000);
    expect(lossPerUnit(50_000, 49_000, 0.0005)).toBeCloseTo(1_049.5);
    expect(lossPerUnit(50_000, 51_000, 0.0005)).toBeCloseTo(1_050.5);
    expect(lossPerUnit(50_000, 50_000, 0.0005)).toBe(0);
  });

  test('the loss unit: size ↔ loss round-trips, fees counted at the higher (short) stop', () => {
    const plain = perpQuantityForLoss({ loss: 10, ...ISSUE });
    const fee = perpQuantityForLoss({ loss: 10, ...ISSUE, feeRate: 0.0005 });
    expect(fee).toBeLessThan(plain);
    // 51 000 × 50% ÷ 20 = 1 275 move; the short's stop sits at 52 275
    expect(fee).toBeCloseTo(10 / (1_275 + (51_000 + 52_275) * 0.0005), 10);
    expect(
      perpLossForQuantity({ quantity: fee, ...ISSUE, feeRate: 0.0005 }),
    ).toBeCloseTo(10, 9);
    // The order panel's path carries it through the qty params
    expect(
      perpOrderQty(
        {
          value: 10,
          unit: 'loss',
          ...ISSUE,
          contractMultiplier: 1,
          leverage: { long: 20, short: 20 },
          lotSize: 0,
          qtyDp: 8,
          feeRate: 0.0005,
        },
        'buy',
      ),
    ).toBeCloseTo(fee, 10);
  });

  test('a chart pick sized by the loss pays both fees out of it', () => {
    const args = {
      side: 'buy' as const,
      kind: 'limit' as const,
      price: 50_000,
      loss: 10,
      leverage: 20,
      stopPct: 50,
      rewardRisk: 2,
      lotSize: 0,
      qtyDp: 8,
    };
    const plain = lossPickPlan(args);
    const fee = lossPickPlan({ ...args, feeRate: 0.0005 });
    expect(plain && fee).toBeTruthy();
    if (!plain || !fee) return;
    const total =
      fee.quantity * (fee.anchor - fee.stop) +
      fee.quantity * (fee.anchor + fee.stop) * 0.0005;
    expect(total).toBeCloseTo(10, 9);
    expect(fee.quantity).toBeLessThan(plain.quantity);
    // Same legs either way: only the size changes
    expect(fee.stop).toBe(plain.stop);
    expect(fee.tp).toBe(plain.tp);
  });
});

/** #2514: the stop set by multiple × ATR rather than a share of the margin */
describe('ATR stop', () => {
  const atr: AtrStop = { mult: 1.5, length: 14, interval: '1H', changePct: 3 };
  const at = (leverage: number) => ({ stopPct: atr, leverage, rewardRisk: 2 });

  test('leverage moves neither the stop nor the size', () => {
    for (const leverage of [1, 5, 20]) {
      const o = lossSideOutline({
        side: 'buy',
        price: 50_000,
        ...at(leverage),
      });
      expect(o.stop).toBeCloseTo(48_500, 6);
      expect(o.tp).toBeCloseTo(53_000, 6);
      expect(
        perpQuantityForLoss({ loss: 30, price: 50_000, ...at(leverage) }),
      ).toBeCloseTo(0.02, 9);
    }
  });

  test('the outline, the strategy and a chart pick agree on one distance', () => {
    const tpl = lossStopTemplate(atr, 20, 2);
    expect(tpl?.rules.map((r) => ('value' in r ? r.value : ''))).toEqual([
      '3',
      '6',
    ]);
    const pick = lossPickPlan({
      side: 'sell',
      kind: 'limit',
      price: 50_000,
      loss: 30,
      lotSize: 0.0001,
      qtyDp: 4,
      marginMode: 'cross',
      ...at(20),
    });
    expect(pick?.stop).toBeCloseTo(51_500, 6);
    expect(pick?.tp).toBeCloseTo(47_000, 6);
    expect(pick?.quantity).toBe(0.02);
    expect(pick?.create).toEqual(tpl as NonNullable<typeof tpl>);
  });

  test('not available: every path is blocked, nothing falls back to a number', () => {
    const none: AtrStop = { ...atr, changePct: undefined, unready: 'failed' };
    const a = { stopPct: none, leverage: 10, rewardRisk: 2 };
    expect(perpQuantityForLoss({ loss: 10, price: 100, ...a })).toBe(0);
    expect(lossStopTemplate(none, 10, 2)).toBeUndefined();
    expect(
      orderStopPlan({ unit: 'loss', side: 'buy', templateId: 't', ...a }),
    ).toEqual({ kind: 'blocked' });
    expect(lossLegsBlockText({ side: 'buy', ...a })).toBe(
      t('perp-loss-atr-failed'),
    );
  });

  test('past the est. liquidation price: isolated (or unsaid) blocks, cross only warns', () => {
    // 50x: 1/50 − 0.5% − 0.1% = 1.4% away; 20x: 4.4%
    expect(atrStopBeyondLiq({ side: 'buy', stopPct: atr, leverage: 50 })).toBe(
      true,
    );
    expect(lossLegsBlock({ side: 'buy', ...at(20) })).toBeUndefined();
    for (const side of ['buy', 'sell'] as const) {
      expect(lossLegsBlock({ side, ...at(50) })).toBe('beyond-liquidation');
      expect(
        lossLegsBlock({ side, ...at(50), marginMode: 'cross' }),
      ).toBeUndefined();
    }
    const warn = { side: 'buy' as const, price: 100, tick: '0.1' };
    expect(
      atrLiqWarning({ ...warn, ...at(50), marginMode: 'cross' }),
    ).toBeDefined();
    expect(
      atrLiqWarning({ ...warn, ...at(20), marginMode: 'cross' }),
    ).toBeUndefined();
    // The stop percent keeps its behavior at any leverage
    expect(
      lossLegsBlock({ side: 'buy', stopPct: 80, leverage: 125, rewardRisk: 2 }),
    ).toBeUndefined();
  });

  test('100% or more below a long’s entry, and a short’s TP past zero', () => {
    const wide = { stopPct: { ...atr, changePct: 120 }, leverage: 1 };
    const m = { rewardRisk: 2, marginMode: 'cross' as const };
    expect(lossLegsBlock({ side: 'buy', ...wide, ...m })).toBe(
      'sl-beyond-zero',
    );
    expect(lossLegsBlock({ side: 'sell', ...wide, ...m })).toBe(
      'tp-beyond-zero',
    );
  });

  test('the idempotency part ignores the moving distance', () => {
    expect(stopPctKey({ ...atr, changePct: 3.1 })).toBe(stopPctKey(atr));
    expect(stopPctKey({ ...atr, mult: 2 })).not.toBe(stopPctKey(atr));
    expect(stopPctKey(50)).toBe('50');
  });
});
