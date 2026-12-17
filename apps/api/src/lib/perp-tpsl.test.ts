import { describe, expect, spyOn, test } from 'bun:test';
import { getAdapter } from '@hoko/exchange-adapters';
import type { PerpTpslRule, TpslRule } from '@hoko/schemas';
import {
  perpRulesShape,
  perpTpslCarrier,
  tpslAnchorPrice,
} from '@hoko/schemas';
import {
  planPerpLegs,
  raiseLegsToRules,
} from '../../../../packages/schemas/src/planners/legs-testkit';
import {
  legCrossLevel,
  planPerpTemplateTpsl,
  planPerpTpsl,
  platformTpslViewLegs,
  resolvePerpTemplate,
} from './perp-tpsl';

const tp = (over: Partial<TpslRule> = {}): TpslRule => ({
  triggerType: 'market_trigger',
  value: '10',
  execution: 'market',
  ...over,
});

/**
 * Cases are written in single-leg notation; the native planner reads the
 * rule list's side shapes (#1619), so each case is raised to its rule list
 * and shaped as the order path does (`perpRulesShape`)
 */
function shapeOf(legs: {
  takeProfit?: TpslRule;
  stopLoss?: TpslRule;
  breakevenAfterTp?: boolean;
}) {
  const raised = raiseLegsToRules({
    ...legs,
    breakevenAfterTp: legs.breakevenAfterTp ?? false,
  });
  if (!raised.ok) throw new Error(`not a rule list: ${raised.reason}`);
  const shaped = perpRulesShape(raised.rules);
  if (!shaped.ok) throw new Error(`refused: ${shaped.reason}`);
  return shaped;
}

describe('planPerpTpsl direction', () => {
  test('long: TP above, SL below', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({ value: '10' }),
        stopLoss: tp({ value: '5' }),
      }),
      '100',
      'buy',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.attached.takeProfit?.triggerPrice).toBe('110');
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('95');
  });

  test('short: signs flip entirely (TP below, SL above)', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({ value: '10' }),
        stopLoss: tp({ value: '5' }),
      }),
      '100',
      'sell',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.attached.takeProfit?.triggerPrice).toBe('90');
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('105');
  });

  test('trigger source is always the mark price (not swept by the last price in wick moves)', () => {
    const r = planPerpTpsl(
      shapeOf({ stopLoss: tp({ value: '5' }) }),
      '100',
      'buy',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.attached.stopLoss?.source).toBe('mark');
    expect(r.plan.legs[0]?.source).toBe('mark');
  });
});

describe('planPerpTpsl execution', () => {
  test('market execution carries no order price (exchange-side ordPx=-1)', () => {
    const r = planPerpTpsl(shapeOf({ takeProfit: tp() }), '100', 'buy');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.attached.takeProfit?.execution).toBe('market');
    expect(r.plan.attached.takeProfit?.price).toBeUndefined();
    expect(r.plan.legs[0]?.orderPrice).toBeUndefined();
  });

  test('limit execution offsets from the trigger price by limitOffset', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({ execution: 'limit', value: '10', limitOffset: '-1' }),
      }),
      '100',
      'buy',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Trigger 110, order 110 × 0.99 = 108.9
    expect(r.plan.attached.takeProfit?.triggerPrice).toBe('110');
    expect(r.plan.attached.takeProfit?.price).toBe('108.9');
  });

  /**
   * Audit H3 (2026-09-02): limitOffset is a **price concession amount**; its
   * direction is set by the close side, not by the sign the user enters. The
   * template management page accepts only non-negative numbers and the copy
   * mentions no direction, so a long limit stop-loss with 1 (meant by the
   * user as slippage tolerance) under the old basis = a sell order resting
   * **above** the trigger price, which can't fill in a falling market; the
   * 30-minute TTL expires and cancels it, protection evaporates, while the
   * panel shows "已设置止损" (Stop-loss set) the whole time.
   */
  test('long limit SL + positive offset: the sell concedes below the trigger price (the old basis placed it above)', () => {
    const r = planPerpTpsl(
      shapeOf({
        stopLoss: tp({ execution: 'limit', value: '10', limitOffset: '1' }),
      }),
      '100',
      'buy',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Trigger 90 (long −10%), sell conceding 1% → 89.1, below the trigger
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('90');
    expect(r.plan.attached.stopLoss?.price).toBe('89.1');
  });

  test('short limit SL + the same positive offset: the buy concedes above the trigger price', () => {
    const r = planPerpTpsl(
      shapeOf({
        stopLoss: tp({ execution: 'limit', value: '10', limitOffset: '1' }),
      }),
      '100',
      'sell',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Trigger 110 (short +10%), buy conceding 1% → 111.1
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('110');
    expect(r.plan.attached.stopLoss?.price).toBe('111.1');
  });

  test('negative offsets in existing templates are treated by magnitude, same result as positive', () => {
    const neg = planPerpTpsl(
      shapeOf({
        stopLoss: tp({ execution: 'limit', value: '10', limitOffset: '-1' }),
      }),
      '100',
      'buy',
    );
    expect(neg.ok).toBe(true);
    if (!neg.ok) return;
    expect(neg.plan.attached.stopLoss?.price).toBe('89.1');
  });

  test('an out-of-range limitOffset degrades to placing at the trigger price (same basis as audit L18)', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({
          execution: 'limit',
          value: '10',
          limitOffset: '-100',
        }),
      }),
      '100',
      'buy',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.attached.takeProfit?.price).toBe('110');
  });
});

describe('planPerpTpsl fail-closed', () => {
  test('staged execution rejects the whole order (native attached orders cannot carry it, and the engine does not support perps either)', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({
          execution: 'staged',
          stages: [
            { value: '5', ratio: '50' },
            { value: '10', ratio: '50' },
          ],
        }),
      }),
      '100',
      'buy',
    );
    expect(r).toEqual({ ok: false, reason: 'staged_execution' });
  });

  test('trailing TP/SL rejects the whole order', () => {
    const r = planPerpTpsl(
      shapeOf({ stopLoss: tp({ execution: 'trailing', trailingOffset: '3' }) }),
      '100',
      'buy',
    );
    expect(r).toEqual({ ok: false, reason: 'trailing_execution' });
  });

  /**
   * #1477: routing (`perpTpslCarrier`) sends breakeven platform-side on every
   * path, so this is an assertion — still fail-closed (a native SL can't be
   * ratcheted), but loud, since getting here means routing broke.
   */
  test('breakeven reaching the native planner: fail-closed and [ALERT]', () => {
    const err = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = planPerpTpsl(
        shapeOf({
          takeProfit: tp(),
          stopLoss: tp({ value: '5' }),
          breakevenAfterTp: true,
        }),
        '100',
        'buy',
      );
      expect(r).toEqual({ ok: false, reason: 'breakeven_requires_platform' });
      expect(String(err.mock.calls[0]?.[0])).toContain('[ALERT][perp-tpsl]');
    } finally {
      err.mockRestore();
    }
  });

  test('SL magnitude ≥100%: trigger price ≤0, rejected rather than silently skipped', () => {
    const r = planPerpTpsl(
      shapeOf({ stopLoss: tp({ value: '100' }) }),
      '100',
      'buy',
    );
    expect(r).toEqual({ ok: false, reason: 'sl_beyond_max_loss' });
  });

  test('rejects an invalid anchor price', () => {
    const r = planPerpTpsl(shapeOf({ takeProfit: tp() }), '0', 'buy');
    expect(r).toEqual({ ok: false, reason: 'template_invalid' });
  });

  test('neither TP nor SL: empty plan, no legs placed', () => {
    const r = planPerpTpsl(shapeOf({}), '100', 'buy');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.legs).toEqual([]);
    expect(r.plan.attached).toEqual({});
  });
});

describe('planPerpTpsl tick alignment (directional, never past the anchor)', () => {
  test('long: TP ceils upward, SL floors downward; rounding to nearest would pull both lines toward the anchor', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({ value: '0.01' }),
        stopLoss: tp({ value: '0.01' }),
      }),
      '120000',
      'buy',
      0.5,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Raw triggers 120012 / 119988 already sit on the 0.5 grid and must not be
    // pushed one more tick
    expect(r.plan.attached.takeProfit?.triggerPrice).toBe('120012');
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('119988');
  });

  test('magnitude under half a tick: directional rounding pushes to the adjacent tick instead of rounding back to the anchor', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({ value: '0.0001' }),
        stopLoss: tp({ value: '0.0001' }),
      }),
      '120000',
      'buy',
      1,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Raw 120000.12 / 119999.88: nearest rounding brings both back to
    // 120000 (= entry price); a stop-loss at the entry price triggers as soon
    // as placed
    expect(r.plan.attached.takeProfit?.triggerPrice).toBe('120001');
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('119999');
  });

  test('short: direction flips entirely, and so does the rounding direction', () => {
    const r = planPerpTpsl(
      shapeOf({
        takeProfit: tp({ value: '0.0001' }),
        stopLoss: tp({ value: '0.0001' }),
      }),
      '120000',
      'sell',
      1,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.attached.takeProfit?.triggerPrice).toBe('119999');
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('120001');
  });

  test('anchor itself off the grid: after alignment still strictly separate from the anchor, never equal', () => {
    const r = planPerpTpsl(
      shapeOf({ stopLoss: tp({ value: '0.0001' }) }),
      '120000.4',
      'buy',
      1,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Anchor aligned to 120000; raw trigger 120000.28 → floor gives 120000 =
    // anchor, so push one more tick
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('119999');
  });

  test('tickSize unset (0): no grid alignment, left to the adapter (backward compatible)', () => {
    const r = planPerpTpsl(
      shapeOf({ stopLoss: tp({ value: '5' }) }),
      '100',
      'buy',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.attached.stopLoss?.triggerPrice).toBe('95');
  });
});

describe('tpslAnchorPrice (anchors on the fill price, not the order price)', () => {
  test('market order: anchors on the reference price', () => {
    expect(tpslAnchorPrice('buy', undefined, 95)).toBe(95);
  });

  test('buy limit resting outside the book: order price is the expected fill price, value unchanged', () => {
    expect(tpslAnchorPrice('buy', 90, 95)).toBe(90);
  });

  test('marketable buy limit (limit 100 > current 95): converges to 95 instead of converting from 100', () => {
    expect(tpslAnchorPrice('buy', 100, 95)).toBe(95);
  });

  test('marketable sell limit (limit 90 < current 95): converges to 95', () => {
    expect(tpslAnchorPrice('sell', 90, 95)).toBe(95);
  });

  test('sell limit resting outside the book: value unchanged', () => {
    expect(tpslAnchorPrice('sell', 100, 95)).toBe(100);
  });

  test('reference price unreadable (0): falls back to the order price rather than returning 0 and voiding the whole strategy', () => {
    expect(tpslAnchorPrice('buy', 100, 0)).toBe(100);
  });
});

describe('the SL of a marketable limit order never lands on the wrong side of the fill price', () => {
  test('buy limit 100 / current 95 / SL −2%: anchoring at 95 gives 93.1 (< fill price)', () => {
    const anchored = planPerpTpsl(
      shapeOf({
        stopLoss: {
          triggerType: 'market_trigger',
          value: '2',
          execution: 'market',
        },
      }),
      String(tpslAnchorPrice('buy', 100, 95)),
      'buy',
    );
    expect(anchored.ok).toBe(true);
    if (!anchored.ok) return;
    const sl = anchored.plan.legs.find((l) => l.leg === 'stopLoss');
    expect(Number(sl?.triggerPrice)).toBeLessThan(95);
  });

  test('control: converting from the order price 100 gives an SL of 98, above the fill price 95, which triggers on placement', () => {
    const naive = planPerpTpsl(
      shapeOf({
        stopLoss: {
          triggerType: 'market_trigger',
          value: '2',
          execution: 'market',
        },
      }),
      '100',
      'buy',
    );
    expect(naive.ok).toBe(true);
    if (!naive.ok) return;
    const sl = naive.plan.legs.find((l) => l.leg === 'stopLoss');
    expect(Number(sl?.triggerPrice)).toBeGreaterThan(95);
  });
});

/**
 * Carrier routing on the api side (#1477). The decision is @hoko/schemas'
 * `perpTpslCarrier` (unit-tested there); what's pinned here is what the order
 * paths feed it: the normal order passes the adapter's
 * `orders.attachedTpSl.perp`, the plan order `conditional.attachedTpSl`, both
 * pass the template's breakeven. Before #1477 the normal order's own check
 * ignored breakeven, so a legacy single-leg "breakeven + single-stage TP"
 * template was rejected there (`breakeven_requires_platform`) while the plan
 * order placed it on platform legs. Since #1491 phase ④ a template without a
 * rule list never reaches the carrier decision at all.
 */
describe('perp TP/SL carrier routing (perpTpslCarrier, #1477)', () => {
  test('a template row still in the single-leg format is refused, never placed unprotected (#1491 phase ④)', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        resolvePerpTemplate({
          id: 't-legacy',
          takeProfit: tp(),
          stopLoss: tp({ value: '5' }),
          breakevenAfterTp: true,
        }),
      ).toEqual({ ok: false, reason: 'template_rules_unsupported' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('t-legacy');
    } finally {
      warn.mockRestore();
    }
  });

  test.each(['okx', 'bitget'] as const)(
    '%s: a rule list with breakeven → platform for both the normal order and the plan order',
    (exchange) => {
      const resolved = resolvePerpTemplate({
        breakevenAfterTp: false,
        triggerPriceType: 'mark',
        rules: [
          {
            kind: 'fixed',
            side: 'tp',
            basis: 'change',
            value: '10',
            ratio: '50',
            exec: 'market',
          },
          {
            kind: 'fixed',
            side: 'sl',
            basis: 'change',
            value: '5',
            ratio: '100',
            exec: 'market',
          },
          { kind: 'breakeven', side: 'sl' },
        ],
      });
      if (!resolved.ok) throw new Error('rule list did not resolve');
      expect(resolved.shape.breakeven).toBe(true);
      const caps = getAdapter(exchange).capabilities;
      const contexts = {
        order: caps.orders.attachedTpSl.perp,
        plan: caps.conditional.attachedTpSl === true,
      };
      for (const nativeAvailable of Object.values(contexts)) {
        expect(
          perpTpslCarrier({
            nativeAvailable,
            breakeven: resolved.shape.breakeven,
            shape: resolved.shape,
          }),
        ).toBe('platform');
      }
    },
  );

  test('without breakeven the same single-stage template stays native on OKX', () => {
    expect(
      perpTpslCarrier({
        nativeAvailable:
          getAdapter('okx').capabilities.orders.attachedTpSl.perp,
        breakeven: false,
        shape: shapeOf({ takeProfit: tp(), stopLoss: tp({ value: '5' }) }),
      }),
    ).toBe('native');
  });
});

describe('platformTpslViewLegs (platform-side spec → receipt legs)', () => {
  test('staged tiers / ratios / trailing parameters pass through as-is; carrier is always platform', () => {
    const { specs } = planPerpLegs({
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [
            { value: '2', ratio: '40' },
            { value: '5', ratio: '60' },
          ],
        },
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'trailing',
          value: '3',
          trailingOffset: '1.5',
        },
        breakevenAfterTp: false,
      },
      side: 'buy',
      anchorPrice: '100000',
    });
    const legs = platformTpslViewLegs(specs);
    expect(legs).toHaveLength(3);
    expect(legs.every((l) => l.carrier === 'platform')).toBe(true);
    const tp0 = legs.find((l) => l.leg === 'takeProfit' && l.stageIndex === 0);
    expect(tp0?.triggerPrice).toBe('102000');
    expect(tp0?.ratioPct).toBe('40');
    const sl = legs.find((l) => l.leg === 'stopLoss');
    // SL leg trails from entry (#698): activation price = anchor; the hard stop
    // line comes through with the leg
    expect(sl?.trailing?.activationPrice).toBe('100000');
    expect(sl?.trailing?.hardStopPrice).toBe('98500');
    expect(sl?.trailing?.callbackPct).toBe('1.5');
    expect(sl?.source).toBe('mark');
  });
});

/**
 * The original instance of #399: opening BTC on OKX demo trading with a
 * "止损 −1.5%" (stop-loss −1.5%) strategy, the declared stop-loss frozen into
 * orders.raw.tpsl was `84471.130000000005`. That's what the aligned grid value
 * looks like stringified at 12-digit fixed point; it's now stringified at the
 * tick's decimal places.
 */
describe('planPerpTpsl prices are stringified by tick (#399)', () => {
  test('a batch of BTC-scale anchors: trigger and order prices have only the decimal places of the tick', () => {
    for (let i = 0; i < 300; i++) {
      const anchor = (60000 + i * 137.3).toFixed(1);
      const r = planPerpTpsl(
        shapeOf({
          takeProfit: tp({ value: '1.7' }),
          stopLoss: tp({
            value: '1.5',
            execution: 'limit',
            limitOffset: '0.3',
          }),
        }),
        anchor,
        i % 2 ? 'buy' : 'sell',
        0.1,
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      for (const l of r.plan.legs) {
        expect(l.triggerPrice).toMatch(/^\d+(\.\d)?$/);
        if (l.orderPrice) expect(l.orderPrice).toMatch(/^\d+(\.\d)?$/);
      }
    }
  });
});

/**
 * #698: which line the attach "triggers as soon as placed" check compares
 * against. A trailing leg's trigger price is the activation price (crossing
 * it only starts trailing), so it isn't compared; its hard stop line is the
 * real stop, on the opposite side of activation.
 */
describe('legCrossLevel', () => {
  const plan = (side: 'buy' | 'sell') =>
    planPerpLegs({
      rules: {
        takeProfit: {
          triggerType: 'market_trigger',
          execution: 'trailing',
          value: '3',
          trailingOffset: '1',
        },
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'trailing',
          trailingOffset: '2',
        },
        breakevenAfterTp: false,
      },
      side,
      anchorPrice: '100000',
    }).specs;

  test('long: SL trailing compares against hard-stop line 98000, crossing downward; TP trailing has no comparable line', () => {
    const specs = plan('buy');
    const sl = specs.find((s) => s.kind === 'sl');
    const tp = specs.find((s) => s.kind === 'tp');
    if (!sl || !tp) throw new Error('missing legs');
    expect(legCrossLevel(sl)).toEqual({ level: 98000, direction: 'fallsTo' });
    expect(legCrossLevel(tp)).toBeUndefined();
  });

  test('short: hard-stop line 102000, crossing upward', () => {
    const sl = plan('sell').find((s) => s.kind === 'sl');
    if (!sl) throw new Error('missing leg');
    expect(legCrossLevel(sl)).toEqual({ level: 102000, direction: 'risesTo' });
  });

  test('fixed leg: the trigger price itself', () => {
    const [sl] = planPerpLegs({
      rules: {
        stopLoss: {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [{ value: '5', ratio: '50' }],
        },
        breakevenAfterTp: false,
      },
      side: 'buy',
      anchorPrice: '100000',
    }).specs;
    if (!sl) throw new Error('missing leg');
    expect(legCrossLevel(sl)).toEqual({ level: 95000, direction: 'fallsTo' });
  });
});

/**
 * #1627: per-side trigger types reach both carriers of a template order
 * (regular order and plan order share `planPerpTemplateTpsl`; the adhoc
 * template is just a row with the same columns). An old row with only
 * `triggerPriceType` plans both legs on it, as before.
 */
describe('template per-side trigger types (#1627)', () => {
  const rules: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '2',
      ratio: '100',
      exec: 'limit',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '1',
      ratio: '100',
      exec: 'market',
    },
  ];
  const plan = (template: Record<string, unknown>, nativeAvailable: boolean) =>
    planPerpTemplateTpsl({
      template: { breakevenAfterTp: false, rules, ...template },
      side: 'buy',
      qty: 1,
      anchorPrice: '100',
      tickSize: 0.1,
      marginMode: 'cross',
      nativeAvailable,
      leverage: {
        known: undefined,
        side: 'long',
        read: () => Promise.reject(new Error('not needed for change %')),
      },
    });
  const nativeSources = async (template: Record<string, unknown>) => {
    const r = await plan(template, true);
    if (!r.ok || !r.tpslPlan) throw new Error(JSON.stringify(r));
    return {
      tp: r.tpslPlan.plan.attached.takeProfit?.source,
      sl: r.tpslPlan.plan.attached.stopLoss?.source,
    };
  };
  const platformSources = async (template: Record<string, unknown>) => {
    const r = await plan(template, false);
    if (!r.ok || !r.platformSpecs) throw new Error(JSON.stringify(r));
    return Object.fromEntries(
      r.platformSpecs.map((s) => [
        s.kind,
        'trigger' in s ? s.trigger?.source : undefined,
      ]),
    );
  };
  const perSide = {
    triggerPriceType: 'mark',
    tpTriggerPriceType: 'last',
    slTriggerPriceType: 'mark',
  };

  test('native attach: TP and SL each on their side', async () => {
    expect(await nativeSources(perSide)).toEqual({ tp: 'last', sl: 'mark' });
  });

  test('platform legs: TP and SL each on their side', async () => {
    expect(await platformSources(perSide)).toEqual({ tp: 'last', sl: 'mark' });
  });

  test('old row: both legs on triggerPriceType, on both carriers', async () => {
    for (const type of ['last', 'mark', 'index'] as const) {
      expect(await nativeSources({ triggerPriceType: type })).toEqual({
        tp: type,
        sl: type,
      });
      expect(await platformSources({ triggerPriceType: type })).toEqual({
        tp: type,
        sl: type,
      });
    }
  });

  test('resolver: old row resolves to one type for both sides', () => {
    const r = resolvePerpTemplate({
      breakevenAfterTp: false,
      rules,
      triggerPriceType: 'index',
    });
    expect(r.ok && r.triggerSources).toEqual({
      strategy: 'index',
      tp: 'index',
      sl: 'index',
    });
  });
});
