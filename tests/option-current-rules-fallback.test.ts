/**
 * The frozen-original fallback gate of the panel's "当前规则" (current
 * rules) (`currentRulesOf` in apps/api/src/lib/option-activity.ts).
 *
 * When this check breaks, **a leg appears out of nowhere**: the frozen
 * original records the rules from some historical round of this order, which
 * may no longer hold. Without the gate, after "attach via custom (TP + SL) →
 * cancel → re-attach a template with TP only", there's no leg on the SL side
 * at all, yet the panel still digs the old stop-loss out of the frozen
 * original; the amend dialog pre-fills it into the rebind form, and once the
 * user confirms, a stop-loss leg they never configured really gets created.
 *
 * The other side must hold too: the fallback exists precisely for "the leg
 * is there but its rules can't be inferred back" (staged legs, trailing
 * legs, pending legs not yet anchored to an absolute trigger price), and for
 * protection placed on the exchange side, where the platform has no leg to
 * read at all — the decay warning near expiry relies on it.
 */
import { describe, expect, test } from 'bun:test';
import { currentRulesOf } from '../apps/api/src/lib/option-activity';

/**
 * The frozen strategy as stored: a rule list (#1491); the view lowers it to
 * a limit TP at 35% and a market SL at `sl`%
 */
const rulesWith = (sl: string) => ({
  breakevenAfterTp: false,
  optionRules: [
    {
      kind: 'fixed' as const,
      side: 'tp' as const,
      basis: 'change' as const,
      value: '35',
      ratio: '100',
      exec: 'limit' as const,
      source: 'premium' as const,
    },
    {
      kind: 'fixed' as const,
      side: 'sl' as const,
      basis: 'change' as const,
      value: sl,
      ratio: '100',
      exec: 'market' as const,
      source: 'premium' as const,
    },
  ],
});
const RULES = rulesWith('15');

/**
 * Feed only the fields currentRulesOf actually reads (the full row is a wide
 * type derived by drizzle)
 */
const rowWith = (tpsl: Record<string, unknown>) =>
  ({ tpsl }) as unknown as Parameters<typeof currentRulesOf>[0];

/**
 * A leg whose **rules can't be inferred back** (no trigger.price): verifies
 * "fall back while the leg exists"
 */
const bareLeg = (kind: 'tp' | 'sl') =>
  ({
    kind,
    spec: { kind, execution: { type: 'market' } },
  }) as unknown as Parameters<typeof currentRulesOf>[1][number];

const snapshot = { rules: RULES, origin: 'post_attach' as const };

describe('currentRulesOf: the frozen original is a fallback only when something actually backs that direction', () => {
  test('no legs at all (protection canceled) → reports no rules', () => {
    expect(currentRulesOf(rowWith(snapshot), [])).toBeUndefined();
  });

  test('only a take-profit leg left → stop-loss is no longer resurrected from the frozen original (ghost leg)', () => {
    const out = currentRulesOf(rowWith(snapshot), [bareLeg('tp')]);
    expect(out?.takeProfit?.value).toBe('35');
    expect(out?.stopLoss).toBeUndefined();
  });

  test('legs present but not reversible (staged/trailing/unanchored) → falls back to the frozen original as before', () => {
    const out = currentRulesOf(rowWith(snapshot), [
      bareLeg('tp'),
      bareLeg('sl'),
    ]);
    expect(out?.takeProfit?.value).toBe('35');
    expect(out?.stopLoss?.value).toBe('15');
  });

  test('protection on the exchange side (no platform legs) → still falls back per the attached direction', () => {
    // The decay warning near expiry reads exactly this stopLoss (web's
    // summaryHasPremiumSlExposure)
    const out = currentRulesOf(
      rowWith({
        ...snapshot,
        attached: [{ leg: 'stopLoss', triggerPrice: '0.01' }],
      }),
      [],
    );
    expect(out?.stopLoss?.value).toBe('15');
    expect(out?.takeProfit).toBeUndefined();
  });

  test('currentRules takes precedence over frozen rules (current state after rebinding to custom)', () => {
    const out = currentRulesOf(
      rowWith({
        ...snapshot,
        currentTemplate: 'custom',
        currentRules: rulesWith('8'),
      }),
      [bareLeg('sl')],
    );
    expect(out?.stopLoss?.value).toBe('8');
  });
});

/**
 * Inferring rules back for cross-contract source legs (Discussion #260): the
 * anchor is `trigger.refPrice` (USD) snapshotted at creation, and the engine
 * layer's `perp + basis:'mark'` is restored to the template layer's
 * `perp_mark`. Previously only premium was recognized, and these legs always
 * fell back to the frozen original — an amended leg got pre-filled with the
 * old value.
 */
describe('currentRulesOf: cross-contract source legs reversed via refPrice, restoring perp_mark', () => {
  const liveLeg = (
    kind: 'tp' | 'sl',
    trigger: Record<string, unknown>,
    breakevenFloor?: string,
  ) =>
    ({
      kind,
      spec: {
        kind,
        execution: { type: 'market' },
        anchorPremium: '0.04',
        trigger,
      },
      ...(breakevenFloor ? { state: { breakevenFloor } } : {}),
    }) as unknown as Parameters<typeof currentRulesOf>[1][number];

  test('put underlying-index take-profit (down to 95000, anchor 100000) → underlying 5%', () => {
    const r = currentRulesOf(rowWith({ rules: RULES, origin: 'post_attach' }), [
      liveLeg('tp', {
        source: 'underlying',
        direction: 'fallsTo',
        price: '95000',
        refPrice: '100000',
      }),
    ]);
    expect(r?.takeProfit).toMatchObject({
      triggerPriceSource: 'underlying',
      value: '5',
      execution: 'market',
    });
  });

  test('perp + basis mark → perp_mark; the effective line (breakeven floor above the stop) takes precedence over the creation price', () => {
    const r = currentRulesOf(rowWith({ rules: RULES, origin: 'post_attach' }), [
      liveLeg(
        'sl',
        {
          source: 'perp',
          basis: 'mark',
          direction: 'fallsTo',
          price: '95000',
          refPrice: '100000',
        },
        '97000',
      ),
    ]);
    expect(r?.stopLoss).toMatchObject({
      triggerPriceSource: 'perp_mark',
      value: '3',
    });
  });

  /**
   * `premium_last` (option last price, Discussion #294) must **restore to
   * itself**. The inference function used to end with `default → undefined`
   * (caller falls back to the frozen original), and wiring it into the
   * premium branch doesn't work either: the amend dialog rebuilds the leg
   * from this pre-fill, the source gets written as "期权标记价" (option mark
   * price), and one confirm click moves a leg judged on trade price onto the
   * mark-price track — the two tracks share an axis, the inferred magnitude
   * is identical, and the UI shows nothing amiss (the #267 kind of silent
   * source swap).
   */
  test('premium_last legs restore to premium_last (same anchor as premium, same magnitude)', () => {
    const r = currentRulesOf(rowWith({ rules: RULES, origin: 'post_attach' }), [
      liveLeg('tp', {
        source: 'premium_last',
        direction: 'risesTo',
        price: '0.05',
        refPrice: '0.04',
      }),
      liveLeg('sl', {
        source: 'premium_last',
        direction: 'fallsTo',
        price: '0.03',
        refPrice: '0.04',
      }),
    ]);
    expect(r?.takeProfit).toMatchObject({
      triggerPriceSource: 'premium_last',
      value: '25',
    });
    expect(r?.stopLoss).toMatchObject({
      triggerPriceSource: 'premium_last',
      value: '25',
    });
  });

  test('premium legs still convert via anchorPremium', () => {
    const r = currentRulesOf(rowWith({ rules: RULES, origin: 'post_attach' }), [
      liveLeg('tp', {
        source: 'premium',
        direction: 'risesTo',
        price: '0.05',
        refPrice: '0.04',
      }),
    ]);
    expect(r?.takeProfit).toMatchObject({
      triggerPriceSource: 'premium',
      value: '25',
    });
  });
});

describe('currentRulesOf: the breakeven backstop is never raised as a user rule (#1488)', () => {
  /** An armed backstop: no stage index, line = the ratchet's floor */
  const backstop = {
    kind: 'sl',
    spec: {
      kind: 'sl',
      role: 'breakevenBackstop',
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '0.04',
      trigger: { source: 'premium', direction: 'fallsTo', refPrice: '0.04' },
      breakevenAfterTp: true,
    },
    state: { breakevenApplied: true, breakevenFloor: '0.045' },
  } as unknown as Parameters<typeof currentRulesOf>[1][number];

  test('next to a staged user stop → the stop falls back to the frozen rule, not "stop at the floor"', () => {
    const out = currentRulesOf(rowWith(snapshot), [
      bareLeg('tp'),
      backstop,
      bareLeg('sl'),
    ]);
    expect(out?.stopLoss?.value).toBe('15');
  });

  test('alone (the user stops are gone) → it backs no stop rule', () => {
    const out = currentRulesOf(rowWith(snapshot), [bareLeg('tp'), backstop]);
    expect(out?.stopLoss).toBeUndefined();
  });
});
