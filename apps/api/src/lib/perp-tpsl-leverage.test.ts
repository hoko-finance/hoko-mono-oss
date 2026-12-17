import { describe, expect, test } from 'bun:test';
import type { PerpLeverageSetting } from '@hoko/exchange-adapters';
import type { PerpTpslRule } from '@hoko/schemas';
import { planPerpTpsl, resolvePerpTemplate } from './perp-tpsl';
import { tpslLeverage } from './perp-tpsl-leverage';

/**
 * ROE converted by the order's leverage (Issue #924): the lookup and
 * downgrade shared by all three entry points. The entry points themselves
 * (order / plan order / attach) only wire in their own known / read.
 */

const roiSl: PerpTpslRule = {
  kind: 'fixed',
  side: 'sl',
  basis: 'roi',
  value: '5',
  ratio: '100',
  exec: 'limit',
};
const changeTp: PerpTpslRule = {
  kind: 'fixed',
  side: 'tp',
  basis: 'change',
  value: '3',
  ratio: '100',
  exec: 'market',
};

/**
 * Counts how many times read is called: strategies without ROE must never
 * read
 */
function reader(setting: PerpLeverageSetting | undefined | Error) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    read: async () => {
      calls++;
      if (setting instanceof Error) throw setting;
      return setting;
    },
  };
}

describe('tpslLeverage', () => {
  test('no ROE: leverage is not fetched and the exchange is not read', async () => {
    const r = reader({ long: 10, short: 10, perSide: false });
    expect(
      await tpslLeverage({
        rules: [changeTp],
        known: undefined,
        side: 'long',
        read: r.read,
      }),
    ).toEqual({ ok: true });
    expect(r.calls).toBe(0);
  });
  test('legacy single-leg templates (empty rules) do not fetch either', async () => {
    const r = reader(undefined);
    expect(
      await tpslLeverage({
        rules: null,
        known: undefined,
        side: 'long',
        read: r.read,
      }),
    ).toEqual({ ok: true });
    expect(r.calls).toBe(0);
  });
  test('request carries leverage: used directly without reading the exchange', async () => {
    const r = reader({ long: 3, short: 3, perSide: false });
    expect(
      await tpslLeverage({
        rules: [roiSl],
        known: 10,
        side: 'long',
        read: r.read,
      }),
    ).toEqual({ ok: true, leverage: 10 });
    expect(r.calls).toBe(0);
  });
  test('not carried: reads the exchange and takes the side of the opening direction', async () => {
    const setting = { long: 20, short: 5, perSide: true };
    expect(
      await tpslLeverage({
        rules: [roiSl],
        known: undefined,
        side: 'long',
        read: reader(setting).read,
      }),
    ).toEqual({ ok: true, leverage: 20 });
    expect(
      await tpslLeverage({
        rules: [roiSl],
        known: undefined,
        side: 'short',
        read: reader(setting).read,
      }),
    ).toEqual({ ok: true, leverage: 5 });
  });
  test('exchange does not implement getLeverage / contract has no individual setting → 422', async () => {
    for (const setting of [undefined, { perSide: false }]) {
      expect(
        await tpslLeverage({
          rules: [roiSl],
          known: undefined,
          side: 'long',
          read: reader(setting).read,
        }),
      ).toEqual({
        ok: false,
        status: 422,
        reason: 'tpsl_leverage_unavailable',
      });
    }
  });
  test('read failure → 502 (transient, retry works), never guessing a leverage', async () => {
    expect(
      await tpslLeverage({
        rules: [roiSl],
        known: undefined,
        side: 'long',
        read: reader(new Error('timeout')).read,
      }),
    ).toEqual({ ok: false, status: 502, reason: 'tpsl_leverage_unavailable' });
  });
  test('invalid leverage in the request: treated as absent, falls back to reading', async () => {
    const r = reader({ long: 8, short: 8, perSide: false });
    expect(
      await tpslLeverage({
        rules: [roiSl],
        known: 0,
        side: 'long',
        read: r.read,
      }),
    ).toEqual({ ok: true, leverage: 8 });
    expect(r.calls).toBe(1);
  });
});

describe('resolvePerpTemplate × ROE basis', () => {
  const template = {
    breakevenAfterTp: false,
    rules: [roiSl, changeTp],
    triggerPriceType: 'mark',
  };

  test('with leverage: ROE converts to a price move; placed SL price = anchor × (1 − 5% ÷ 10)', () => {
    const r = resolvePerpTemplate(template, { leverage: 10 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.shape.sl).toEqual({
      mode: 'single',
      rule: { ...roiSl, basis: 'change', value: '0.5' },
    });
    const plan = planPerpTpsl(r.shape, '100', 'buy', 0.1, r.triggerSource);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.plan.attached.stopLoss?.triggerPrice).toBe('99.5');
    expect(plan.plan.attached.takeProfit?.triggerPrice).toBe('103');
  });
  test('missing leverage → tpsl_leverage_unavailable (not "strategy unsupported")', () => {
    expect(resolvePerpTemplate(template)).toEqual({
      ok: false,
      reason: 'tpsl_leverage_unavailable',
    });
  });
  test('PnL amount basis without notional value → tpsl_anchor_unavailable (#927)', () => {
    expect(
      resolvePerpTemplate(
        { ...template, rules: [{ ...changeTp, basis: 'pnl' }] },
        { leverage: 10 },
      ),
    ).toEqual({ ok: false, reason: 'tpsl_anchor_unavailable' });
  });
});

describe('resolvePerpTemplate × PnL amount basis (#927)', () => {
  test('notional 1000, full-close SL losing 20 → 2% price move; a long at 100 places at 98', () => {
    const r = resolvePerpTemplate(
      {
        breakevenAfterTp: false,
        rules: [{ ...roiSl, basis: 'pnl', value: '20', exec: 'market' }],
        triggerPriceType: 'mark',
      },
      { notional: 1000 },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const plan = planPerpTpsl(r.shape, '100', 'buy', 0.1, r.triggerSource);
    expect(plan.ok && plan.plan.attached.stopLoss?.triggerPrice).toBe('98');
  });
});
