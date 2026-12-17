import { describe, expect, test } from 'bun:test';
import { trailingHit } from '@hoko/schemas';
import {
  breakevenDueGroups,
  breakevenSettled,
  ConditionalOrderMonitor,
  conditionalStateBasis,
  expiryNotice,
  frozenBaseQtyFor,
  lotsOpenFeeRate,
  mergeRuntimeState,
  optionBreakevenFeePct,
  optionBreakevenTrigger,
  optionFeePremiumCapPct,
  optionPremiumCcys,
  PENDING_ACTIVATION_ALERT_MS,
  PERP_BREAKEVEN_FEE_BUFFER_PCT,
  pendingActivationAlertDue,
  perpBreakevenFeePct,
  planActivationAction,
  premiumLastPrice,
  premiumPrice,
  rearmDelayMs,
  rescaleSpecByFill,
  SOURCE_UNFILLED_SETTLE_MS,
  shouldCheckStagedTpSpent,
  shouldReapOcoSiblings,
  sourceUnfilledAction,
} from './monitor';

describe('conditionalStateBasis (the write basis is always a copy)', () => {
  test('when the revision matches, memory is the basis, but mutating the copy must not pollute memory', () => {
    const memory = { revision: 7, state: { attempts: 2 } };
    const basis = conditionalStateBasis(memory, { revision: 7, state: null });
    expect(basis).toEqual({ attempts: 2 });
    // Callers mutate fields first, then CAS, and the CAS can fail: aliasing
    // would leave in memory a breakevenApplied the DB never accepted, later
    // written back to the DB via reactivate as a phantom
    basis.breakevenApplied = true;
    expect(memory.state).toEqual({ attempts: 2 });
  });

  test('when the revision mismatches, the DB row is always the basis (memory is stale; do not overwrite the user amend)', () => {
    const memory = { revision: 6, state: { manualOverrideFields: [] } };
    const basis = conditionalStateBasis(memory, {
      revision: 7,
      state: { manualOverrideFields: ['trigger.price'] },
    });
    expect(basis.manualOverrideFields).toEqual(['trigger.price']);
  });

  test('gives an empty object, not null, when the DB row state is empty', () => {
    expect(
      conditionalStateBasis(undefined, { revision: 1, state: null }),
    ).toEqual({});
  });
});

/**
 * Audit M5: correct the trigger price snapshot by average fill price (the
 * anchor is the order price; buyers often get price improvement)
 */
describe('rescaleSpecByFill', () => {
  test('fill price below the order price: trigger price shifts down proportionally, anchor updates to the average fill price', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.1',
      avgFillPrice: '0.09',
      source: 'premium',
      triggerPrice: '0.08', // order price −20%
    });
    expect(out?.anchorPremium).toBe('0.09');
    // fill price −20%
    expect(Number(out?.triggerPrice)).toBeCloseTo(0.072, 10);
  });

  test('the trailing activation price scales too', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.1',
      avgFillPrice: '0.05',
      source: 'premium',
      activationPrice: '0.12',
    });
    expect(Number(out?.activationPrice)).toBeCloseTo(0.06, 10);
  });

  /**
   * #698: for a trailing stop that tracks from open, the hard stop line =
   * anchor × (1 − pullback). When the anchor is re-anchored to the average
   * fill price, it must shrink along with it and be aligned on the
   * **adverse side** (down for longs); aligning in the activation direction
   * would push it back to the anchor.
   */
  test('perp hard stop-loss line scales with the anchor, aligned on the adverse side', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '100000',
      avgFillPrice: '99000.3',
      source: 'mark',
      activationPrice: '100000',
      hardStopPrice: '99000',
      tick: 0.5,
      direction: 'risesTo',
    });
    expect(out?.anchorPremium).toBe('99000.3');
    // 99000 × 0.990003 = 98010.297 → the long's hard stop rounds down to
    // 98010
    expect(out?.hardStopPrice).toBe('98010');
    // The activation price is still aligned in the activation direction (up)
    expect(Number(out?.activationPrice)).toBeGreaterThan(99000.3);
  });

  /**
   * #928: the hard stop line for a price-offset pullback = anchor ∓ offset.
   * After re-anchoring it is recomputed as "new anchor ∓ offset", not scaled
   * proportionally — scaling would shrink the offset itself too (the
   * 99000 × 0.99 kind of math is wrong here).
   */
  test('perp spread-based pullback: hard stop-loss line = new anchor ∓ spread', () => {
    const base = {
      anchorPremium: '100000',
      avgFillPrice: '99000',
      source: 'mark',
      activationPrice: '100000',
      callbackAbs: '1000',
      tick: 0.5,
    } as const;
    expect(
      rescaleSpecByFill({
        ...base,
        hardStopPrice: '99000',
        direction: 'risesTo',
      })?.hardStopPrice,
    ).toBe('98000');
    expect(
      rescaleSpecByFill({
        ...base,
        hardStopPrice: '101000',
        direction: 'fallsTo',
      })?.hardStopPrice,
    ).toBe('100000');
  });

  test('deviation under one tick: not rewritten', () => {
    expect(
      rescaleSpecByFill({
        anchorPremium: '0.1',
        avgFillPrice: '0.10001',
        source: 'premium',
        triggerPrice: '0.08',
      }),
    ).toBeUndefined();
  });

  /**
   * For all perp sources the trigger price is derived by the creating side
   * from the **contract anchor** (anchor × (1 ± pct)), regardless of which
   * price track it's compared against — when the anchor moves, it must move
   * proportionally. The same-axis check once hard-coded premium/last/mark, so
   * re-anchoring an index-source leg only changed the anchor, the trigger
   * price stayed at the old spot computed from the estimated anchor, and the
   * pct quietly changed (−8% became −6.7%) while the panel looked fine.
   */
  test.each(['last', 'mark', 'index'])(
    'perp source %s: trigger price and anchor are re-anchored together proportionally',
    (source) => {
      const out = rescaleSpecByFill({
        anchorPremium: '76100',
        avgFillPrice: '75000',
        source,
        triggerPrice: '70012', // anchor −8%
      });
      expect(out?.anchorPremium).toBe('75000');
      // Still −8% of the new anchor, not 70012 left in place
      expect(Number(out?.triggerPrice)).toBeCloseTo(70012 * (75000 / 76100), 6);
    },
  );

  /**
   * `premium_last` is on the **same axis** as premium: its trigger price is
   * likewise a premium derived from anchorPremium by pct, and must move
   * proportionally when the anchor moves. Missing it has the same effect as
   * missing the index source back then — the protection line stays at the old
   * spot computed from the **order price** (buy limit orders often get price
   * improvement), and the pct quietly changes while the panel looks fine.
   */
  test('premium_last: trigger price and anchor are re-anchored together proportionally (same axis)', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.1',
      avgFillPrice: '0.08',
      source: 'premium_last',
      triggerPrice: '0.07', // anchor −30%
      activationPrice: '0.13',
    });
    expect(out?.anchorPremium).toBe('0.08');
    // −30% of the new anchor
    expect(Number(out?.triggerPrice)).toBeCloseTo(0.056, 10);
    expect(Number(out?.activationPrice)).toBeCloseTo(0.104, 10);
  });

  test('cross-instrument trigger source: only the anchor updates, the USD trigger price stays', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.1',
      avgFillPrice: '0.05',
      source: 'spot',
      triggerPrice: '70000',
    });
    expect(out?.anchorPremium).toBe('0.05');
    expect(out?.triggerPrice).toBeUndefined();
  });

  test('no average fill price / invalid anchor: not rewritten', () => {
    expect(
      rescaleSpecByFill({ anchorPremium: '0.1', avgFillPrice: null }),
    ).toBeUndefined();
    expect(
      rescaleSpecByFill({ anchorPremium: '0', avgFillPrice: '0.05' }),
    ).toBeUndefined();
  });
});

/**
 * Audit E6/E8: the fallback re-place cooldown increases and is capped
 * (prevents tight loops / busy-waiting)
 */
describe('rearmDelayMs', () => {
  test('grows with the number of re-places and is capped', () => {
    expect(rearmDelayMs(1)).toBe(15_000);
    expect(rearmDelayMs(2)).toBe(60_000);
    expect(rearmDelayMs(3)).toBe(300_000);
    expect(rearmDelayMs(4)).toBe(900_000);
    expect(rearmDelayMs(99)).toBe(900_000);
  });

  test('never returns 0 even on bad input (otherwise it degrades into a busy loop)', () => {
    expect(rearmDelayMs(0)).toBe(15_000);
    expect(rearmDelayMs(-5)).toBe(15_000);
  });
});

describe('rescaleSpecByFill (perp last/mark sources share the axis of the fill price and must scale)', () => {
  test('mark source: trigger price scales proportionally with the average fill price (perp row re-anchors as fills advance)', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '100000',
      avgFillPrice: '99000',
      source: 'mark',
      triggerPrice: '105000',
    });
    expect(out?.anchorPremium).toBe('99000');
    expect(Number(out?.triggerPrice)).toBeCloseTo(103950, 6);
  });

  test('option cross-instrument source (underlying) still only updates the anchor, no price scaling', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.05',
      avgFillPrice: '0.04',
      source: 'underlying',
      triggerPrice: '120000',
    });
    expect(out?.anchorPremium).toBe('0.04');
    expect(out?.triggerPrice).toBeUndefined();
  });
});

/**
 * Audit R14: OCO reap check. Accepted ≠ filled — a GTC limit whole leg is
 * done on acceptance, and canceling the sibling leg with zero fills means
 * "canceling the SL before the TP has filled" (the position is naked for the
 * 30-minute TTL window, and GTC expiry rearm revives only itself; the
 * canceled sibling is gone for good). Besides ratio-100, reaping requires
 * closeComplete === true.
 */
describe('shouldReapOcoSiblings (reaping only accepts a whole leg confirmed fully filled)', () => {
  const row = (over: Record<string, unknown> = {}) =>
    ({
      marketType: 'perp',
      kind: 'sl',
      groupId: 'g-1',
      spec: { kind: 'sl', ratioPct: '100' },
      ...over,
    }) as Parameters<typeof shouldReapOcoSiblings>[0];
  const placed = (over: Record<string, unknown> = {}) =>
    ({
      ok: true,
      placed: true,
      localOrderId: 'o-1',
      ...over,
    }) as Parameters<typeof shouldReapOcoSiblings>[1];

  test('reaps a ratio-100 leg fully filled by IOC (closeComplete=true)', () => {
    expect(shouldReapOcoSiblings(row(), placed({ closeComplete: true }))).toBe(
      true,
    );
  });

  test('GTC accepted with zero fill (closeComplete=false) is not reaped — accepted ≠ filled', () => {
    expect(shouldReapOcoSiblings(row(), placed({ closeComplete: false }))).toBe(
      false,
    );
  });

  test('reconciliation recovery path (closeComplete absent = unknown outcome) is not reaped', () => {
    expect(shouldReapOcoSiblings(row(), placed())).toBe(false);
  });

  test('partial legs (ratio<100) / no group / non-perp are never reaped', () => {
    const done = placed({ closeComplete: true });
    expect(
      shouldReapOcoSiblings(
        row({ spec: { kind: 'tp', ratioPct: '40' }, kind: 'tp' }),
        done,
      ),
    ).toBe(false);
    expect(shouldReapOcoSiblings(row({ groupId: null }), done)).toBe(false);
  });

  /**
   * Audit H7, option side (2026-09-03, tested live on Deribit): this used to
   * assert options are **not** reaped, on the grounds that "options finalize
   * naturally via expiresAt". In practice that meant after the TP closed out
   * the position, the SL leg in the same group stayed "监控中" (Monitoring) on
   * the panel until contract expiry — a false protection signal (funds are
   * still safe via the already_done fallback, but users take it to mean a
   * newly opened position is protected). The two market types are
   * isomorphic on this check anyway, so the per-type split was removed.
   */
  test('options are reaped too: once one leg is confirmed fully filled, whole-leg siblings in the group have nothing left to close', () => {
    expect(
      shouldReapOcoSiblings(
        row({ marketType: 'option' }),
        placed({ closeComplete: true }),
      ),
    ).toBe(true);
  });

  test('options likewise require confirmed full fill: GTC accepted with zero fill is not reaped', () => {
    expect(
      shouldReapOcoSiblings(
        row({ marketType: 'option' }),
        placed({ closeComplete: false }),
      ),
    ).toBe(false);
    expect(shouldReapOcoSiblings(row({ marketType: 'option' }), placed())).toBe(
      false,
    );
  });
});

/**
 * Audit H7 (2026-09-02): each staged TP tier has ratio < 100 and never hits
 * the ratio-100 whole-leg reap check, so after all tiers filled and the
 * position went to zero, the SL leg stayed active — the panel kept showing
 * "监控中" (Monitoring), and a same-side position opened three days later
 * would be closed out entirely by that stale stop line.
 *
 * This check only answers "is it worth one re-query"; the real reap
 * condition (no live TP tiers left in the group + the child orders' real
 * cumulative fill ≥ baseQty) is in reapStagedTpSiblings, which hits the DB
 * and is outside pure-function unit test scope.
 */
describe('shouldCheckStagedTpSpent (reap candidates for staged TP)', () => {
  const row = (over: Record<string, unknown> = {}) =>
    ({
      marketType: 'perp',
      kind: 'tp',
      groupId: 'g-1',
      spec: { kind: 'tp', ratioPct: '40' },
      ...over,
    }) as Parameters<typeof shouldCheckStagedTpSpent>[0];
  const placed = (over: Record<string, unknown> = {}) =>
    ({
      ok: true,
      placed: true,
      localOrderId: 'o-1',
      ...over,
    }) as Parameters<typeof shouldCheckStagedTpSpent>[1];

  test('staged TP fully filled → worth a read-back', () => {
    expect(
      shouldCheckStagedTpSpent(row(), placed({ closeComplete: true })),
    ).toBe(true);
  });

  test('accepted but unfilled is not read back (same basis as the whole-leg check: accepted ≠ filled)', () => {
    expect(
      shouldCheckStagedTpSpent(row(), placed({ closeComplete: false })),
    ).toBe(false);
    expect(shouldCheckStagedTpSpent(row(), placed())).toBe(false);
  });

  test('whole legs / no group never take this path', () => {
    const done = placed({ closeComplete: true });
    expect(
      shouldCheckStagedTpSpent(
        row({ spec: { kind: 'tp', ratioPct: '100' } }),
        done,
      ),
    ).toBe(false);
    expect(shouldCheckStagedTpSpent(row({ groupId: null }), done)).toBe(false);
  });

  /**
   * #695: same-side ratios may sum to > 100%, so the fill that closes out the
   * group may also be a staged SL tier (ratio < 100); TP and SL tiers still
   * alive afterwards must all be reaped. This used to assert SL legs don't
   * take this path.
   */
  test('staged SL (ratio < 100) is also a reap candidate; a whole-leg SL is not', () => {
    const done = placed({ closeComplete: true });
    expect(
      shouldCheckStagedTpSpent(
        row({ kind: 'sl', spec: { kind: 'sl', ratioPct: '60' } }),
        done,
      ),
    ).toBe(true);
    expect(
      shouldCheckStagedTpSpent(
        row({ kind: 'sl', spec: { kind: 'sl', ratioPct: '100' } }),
        done,
      ),
    ).toBe(false);
  });

  /**
   * Audit H7, option side (2026-09-03, tested live on Deribit): this used to
   * assert options don't take staged reaping. In practice that meant after
   * every staged TP tier filled and the position was long at zero, the SL
   * leg stayed "监控中" (Monitoring) on the panel until contract expiry. The
   * denominator takes `stagedReapBase`'s fallback branch (filledQuantity no
   * longer changes once the source order is terminal), which already works
   * for options; only this check was keeping them out.
   */
  test('options also take staged reaping: once all stages fill, that SL leg is reaped', () => {
    expect(
      shouldCheckStagedTpSpent(
        row({ marketType: 'option' }),
        placed({ closeComplete: true }),
      ),
    ).toBe(true);
  });

  test('mutually exclusive with the whole-leg check: one outcome never matches both', () => {
    const done = placed({ closeComplete: true });
    const staged = row();
    const whole = row({ spec: { kind: 'tp', ratioPct: '100' } });
    expect(shouldReapOcoSiblings(staged, done)).toBe(false);
    expect(shouldCheckStagedTpSpent(staged, done)).toBe(true);
    expect(shouldReapOcoSiblings(whole, done)).toBe(true);
    expect(shouldCheckStagedTpSpent(whole, done)).toBe(false);
  });
});

describe('premiumPrice (audit H9: the premium source uses the mark price)', () => {
  test('takes the mark price when present — last on an illiquid instrument may be a trade from hours ago', () => {
    // The case from the itemized report: last 0.05 traded 6 hours ago, mark
    // is long at 0.02, and under the old definition the 0.03 stop line never
    // gets its turn
    expect(premiumPrice({ last: '0.05', markPrice: '0.02' })).toBe(0.02);
  });

  test('falls back to last only without a mark price (Deribit tickers always carry mark; fallback is for missing frames)', () => {
    expect(premiumPrice({ last: '0.05' })).toBe(0.05);
    expect(premiumPrice({ last: '0.05', markPrice: '0' })).toBe(0.05);
  });

  test('neither present → no price, not evaluated this round (0 is never used as a price)', () => {
    expect(premiumPrice({ last: '0', markPrice: '0' })).toBeUndefined();
    expect(premiumPrice({ last: '' })).toBeUndefined();
  });
});

/**
 * `premium_last` (option last price, Discussion #294): the whole point of
 * this source is "read only real trade prices, never fall back". Two ready
 * fallback paths sit right next to it (premiumPrice's mark-first, the Deribit
 * adapter's `last_price ?? mark_price`), so these checks aren't about "is the
 * value right" but that **no other price may ever substitute**.
 */
describe('premiumLastPrice (option last price: reads only the trade price, no fallback)', () => {
  test('takes the real trade price when present (regardless of how far it is from the mark)', () => {
    expect(
      premiumLastPrice({
        last: '0.05',
        markPrice: '0.02',
        lastTradePrice: '0.05',
      }),
    ).toBe(0.05);
  });

  test('lastTradePrice missing → undefined: falls back to neither the mark price nor last', () => {
    // This ticker looks like OKX's mark-price resend frame (last='0') +
    // Deribit's `last = last_price ?? mark_price` (0.02 is really the mark
    // price) — with both fallbacks right there, it must still yield
    // undefined: skip this round; the leg keeps monitoring for the next
    // trade
    expect(
      premiumLastPrice({ last: '0.02', markPrice: '0.02' }),
    ).toBeUndefined();
    expect(premiumLastPrice({ markPrice: '0.02' })).toBeUndefined();
    expect(premiumLastPrice({})).toBeUndefined();
  });

  test('instruments that never traded (absent / 0 / empty string) have no price; 0 is never used as a price', () => {
    expect(premiumLastPrice({ lastTradePrice: '0' })).toBeUndefined();
    expect(premiumLastPrice({ lastTradePrice: '' })).toBeUndefined();
  });
});

/**
 * Audit W-L5 (2026-09-02): re-anchoring a perp leg on fill progress must
 * align directionally to the contract tickSize, with the same ruler as the
 * creating side's planRulesToSpecs (alignTriggerAwayFromAnchor).
 * Previously no tick was passed: an 8-decimal proportional price is off the
 * grid and nearest-rounding could push it to the other side of the anchor.
 */
describe('rescaleSpecByFill (perp tick alignment)', () => {
  test('long SL (fallsTo): proportional price floored to the grid, anchor = average fill price', () => {
    // Order 100 → fill 99.37; SL 98 (−2%) → proportional 97.3826 → tick 0.5
    // floor = 97
    const out = rescaleSpecByFill({
      anchorPremium: '100',
      avgFillPrice: '99.37',
      source: 'mark',
      triggerPrice: '98',
      tick: 0.5,
      direction: 'fallsTo',
    });
    expect(out?.anchorPremium).toBe('99.37');
    expect(out?.triggerPrice).toBe('97');
  });

  test('long TP (risesTo): ceiled to the grid', () => {
    // TP 103 → proportional 102.3511 → ceil 0.5 = 102.5
    const out = rescaleSpecByFill({
      anchorPremium: '100',
      avgFillPrice: '99.37',
      source: 'mark',
      triggerPrice: '103',
      tick: 0.5,
      direction: 'risesTo',
    });
    expect(out?.triggerPrice).toBe('102.5');
  });

  test('a trigger price next to the anchor must not snap back onto it: pushed away by at least one tick', () => {
    // Order 100 → fill 98.2; SL 99.9 (−0.1%) → proportional 98.1018 →
    // floor(tick 1) = 98 = anchor round(98.2) → push one more tick to 97,
    // never coinciding with the anchor (coinciding = triggers as soon as
    // placed)
    const out = rescaleSpecByFill({
      anchorPremium: '100',
      avgFillPrice: '98.2',
      source: 'mark',
      triggerPrice: '99.9',
      tick: 1,
      direction: 'fallsTo',
    });
    expect(out?.triggerPrice).toBe('97');
  });

  test('the trailing activation price aligns in the same direction (trigger.direction is the activation direction)', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '100',
      avgFillPrice: '99.37',
      source: 'mark',
      activationPrice: '105',
      tick: 0.5,
      direction: 'risesTo',
    });
    // 105 × 0.9937 = 104.3385 → ceil 0.5 = 104.5
    expect(out?.activationPrice).toBe('104.5');
  });

  test('tick passed but deviation under one tick: not rewritten (threshold follows the tick)', () => {
    expect(
      rescaleSpecByFill({
        anchorPremium: '100',
        avgFillPrice: '100.3',
        source: 'mark',
        triggerPrice: '98',
        tick: 0.5,
        direction: 'fallsTo',
      }),
    ).toBeUndefined();
  });

  test('no tick / no direction (option path): behavior unchanged, proportional price to 8 decimals', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.1',
      avgFillPrice: '0.09',
      source: 'premium',
      triggerPrice: '0.08',
    });
    expect(Number(out?.triggerPrice)).toBeCloseTo(0.072, 10);
    const noDir = rescaleSpecByFill({
      anchorPremium: '100',
      avgFillPrice: '99.37',
      source: 'mark',
      triggerPrice: '98',
      tick: 0.5,
    });
    expect(Number(noDir?.triggerPrice)).toBeCloseTo(97.3826, 6);
  });
});

/**
 * Audit P-L1 (2026-09-02): after persistState's CAS misses because an api
 * amend advanced the revision, re-overlay engine-owned runtime fields onto
 * the new row's state and retry — otherwise the next poll overwrites memory
 * with the DB row's whole column, and a just-activated trailing / just-moved
 * extreme is lost.
 */
describe('mergeRuntimeState', () => {
  test('engine-owned fields come from memory, api-written fields from the new row', () => {
    const fresh = {
      manualOverrideFields: ['trigger.price'], // what the user just amended
      // Stale value api wrote back starting from the pre-activation state
      trailingActivated: false,
    };
    const memory = {
      trailingActivated: true,
      trailingExtreme: '101',
      lastRescaledAvgPrice: '99.37',
      lastError: 'ioc_partial:0/1',
    };
    const out = mergeRuntimeState(fresh, memory);
    expect(out.trailingActivated).toBe(true);
    expect(out.trailingExtreme).toBe('101');
    expect(out.lastRescaledAvgPrice).toBe('99.37');
    expect(out.lastError).toBe('ioc_partial:0/1');
    expect(out.manualOverrideFields).toEqual(['trigger.price']);
  });

  test('carriedAttempt is engine-owned: survives an api amend bumping the revision (#547)', () => {
    // api wrote back starting from the state before marking (without
    // carriedAttempt)
    const fresh = { manualOverrideFields: ['trigger.price'], attempts: 0 };
    const out = mergeRuntimeState(fresh, { attempts: 0, carriedAttempt: 0 });
    expect(out.carriedAttempt).toBe(0);
    expect(out.manualOverrideFields).toEqual(['trigger.price']);
  });

  test('attempts is the clientOrderId generation number: takes the larger one, never goes back', () => {
    expect(mergeRuntimeState({ attempts: 3 }, { attempts: 2 }).attempts).toBe(
      3,
    );
    expect(mergeRuntimeState({ attempts: 1 }, { attempts: 4 }).attempts).toBe(
      4,
    );
    expect(mergeRuntimeState({}, {}).attempts).toBeUndefined();
  });

  test('engine-owned fields undefined in memory do not overwrite the new row (no undefined written into jsonb)', () => {
    const out = mergeRuntimeState(
      { trailingExtreme: '100', breakevenApplied: true },
      { attempts: 1 },
    );
    expect(out.trailingExtreme).toBe('100');
    expect(out.breakevenApplied).toBe(true);
    expect(out.attempts).toBe(1);
  });

  test('new row state is null: the result is just the in-memory engine-owned fields', () => {
    const out = mergeRuntimeState(null, { trailingActivated: true });
    expect(out).toEqual({ trailingActivated: true });
  });

  test('always returns a new object (not an alias of fresh)', () => {
    const fresh = { manualOverrideFields: ['trigger.price'] };
    const out = mergeRuntimeState(fresh, { trailingExtreme: '2' });
    expect(out).not.toBe(fresh);
    expect(fresh).toEqual({ manualOverrideFields: ['trigger.price'] });
  });
});

/**
 * Audit H7 gap A (2026-09-02): an attached perp leg freezes its base into
 * spec.baseQty once the **source order is terminal**, so staged TP reaping
 * has a denominator; never freeze while the source order is in flight (the
 * executor would then stop following later fills).
 */
describe('frozenBaseQtyFor', () => {
  const row = (over: Record<string, unknown> = {}) =>
    ({
      marketType: 'perp',
      spec: { kind: 'tp', ratioPct: '40' },
      ...over,
    }) as Parameters<typeof frozenBaseQtyFor>[0];

  test('perp order-attached leg + source order filled → frozen at the fill qty of the source order', () => {
    expect(frozenBaseQtyFor(row(), 'filled', 0.5)).toBe('0.5');
    // Canceled/expired after a partial fill: that partial fill is the final
    // base
    expect(frozenBaseQtyFor(row(), 'canceled', 0.3)).toBe('0.3');
  });

  test('source order still in flight: not frozen (the base can still grow)', () => {
    expect(frozenBaseQtyFor(row(), 'partiallyFilled', 0.3)).toBeUndefined();
    expect(frozenBaseQtyFor(row(), 'open', 0)).toBeUndefined();
    expect(frozenBaseQtyFor(row(), 'pending', 0)).toBeUndefined();
  });

  test('already has baseQty (attached later / standalone trailing order) untouched; option legs not frozen; zero fill not frozen', () => {
    expect(
      frozenBaseQtyFor(
        row({ spec: { kind: 'sl', ratioPct: '100', baseQty: '1' } }),
        'filled',
        0.5,
      ),
    ).toBeUndefined();
    expect(
      frozenBaseQtyFor(row({ marketType: 'option' }), 'filled', 0.5),
    ).toBeUndefined();
    expect(frozenBaseQtyFor(row(), 'filled', 0)).toBeUndefined();
  });
});

/**
 * **Activation state machine for plan-order platform legs** (internal plan
 * "Perp Plan Order Platform Tpsl Plan" §5).
 *
 * The leg is pre-built at order time, while the source order (the execution
 * order the exchange places when triggered) only enters the DB once
 * claimed. Any mistake on a branch in between is silent, and all point to
 * the same consequence: either the leg is canceled early (naked position),
 * or it stays pending forever (the carrier mutual-exclusion gate counts it
 * as "platform protection already exists", and the user can never attach
 * anything again).
 */
describe('planActivationAction (what the platform leg of a plan order should do this round)', () => {
  const ledger = (status: string, planOrderId: string | null = 'ex-1') => ({
    status,
    planOrderId,
  });

  test('ledger row gone → close out (the leg lost its only ownership key)', () => {
    expect(
      planActivationAction({ ledger: undefined, hasChild: false }),
    ).toEqual({ action: 'finalize', reason: 'plan_request_missing' });
  });

  test('plan order rejected by the exchange → close out', () => {
    expect(
      planActivationAction({ ledger: ledger('rejected'), hasChild: false }),
    ).toEqual({ action: 'finalize', reason: 'plan_rejected' });
  });

  test('triggered and child order in the DB → bind the source order, continue activation this round', () => {
    expect(
      planActivationAction({ ledger: ledger('triggered'), hasChild: true }),
    ).toEqual({ action: 'bind' });
  });

  /**
   * The claim's two writes (insert orders / push the ledger to triggered)
   * **aren't one transaction**, leaving a natural window in between.
   * Finalizing it as an anomaly would cancel the leg in that instant — while
   * the position has already opened. Just wait; alert only on timeout.
   */
  test('triggered but child order not yet persisted → wait (not close out)', () => {
    expect(
      planActivationAction({ ledger: ledger('triggered'), hasChild: false }),
    ).toEqual({ action: 'awaitChild' });
  });

  test('placed with a planOrderId → fast path queries the child order once', () => {
    expect(
      planActivationAction({ ledger: ledger('placed'), hasChild: false }),
    ).toEqual({ action: 'probe' });
  });

  /**
   * Neither `ack_unknown` nor `pending` **finalizes**: the order may already
   * be accepted by the exchange (the idempotency ledger's conservative
   * semantics exist for exactly this), and canceling the leg turns a really
   * resting plan order into a naked one. They can't look up the child order
   * either — without planOrderId there's nothing to query; wait for
   * confirmPlanOrderAcked to settle the ledger as placed and backfill the id.
   */
  test.each([
    ['ack_unknown', null],
    ['pending', null],
  ] as const)(
    '%s without a planOrderId → wait, never close out',
    (status, planOrderId) => {
      expect(
        planActivationAction({
          ledger: ledger(status, planOrderId),
          hasChild: false,
        }),
      ).toEqual({ action: 'wait' });
    },
  );

  test('ack_unknown but planOrderId already backfilled → can still query', () => {
    expect(
      planActivationAction({ ledger: ledger('ack_unknown'), hasChild: false }),
    ).toEqual({ action: 'probe' });
  });

  /**
   * An untriggered row must not bind even if a child order mysteriously
   * exists in the DB: that means ownership was misjudged elsewhere, and
   * binding would accept a fill of unknown origin as this leg's source order.
   * The ledger has the final say.
   */
  test('ledger does not say triggered → no binding even with hasChild', () => {
    expect(
      planActivationAction({ ledger: ledger('placed'), hasChild: true }),
    ).toEqual({ action: 'probe' });
  });
});

/**
 * TP side "staged + trailing tail" (internal plan "Perp Tpsl Fixed +
 * Trailing Tail Plan" §4): the tail leg is a trailing tp leg with ratio < 100
 * in the same group. engine adds no branch for it — it must fall under
 * existing checks: the whole-leg check (shouldReapOcoSiblings requires ratio
 * 100) doesn't match it, the staged reap candidate check
 * (shouldCheckStagedTpSpent) does; the DB-side reapStagedTpSiblings
 * re-queries the real fills of every tp leg in the group, covered by the
 * demo trading smoke test.
 */
describe('trailing final leg (trailing + ratio < 100) falls under the staged reaping check', () => {
  const tail = {
    marketType: 'perp',
    kind: 'tp',
    groupId: 'g-tail',
    spec: {
      kind: 'tp',
      ratioPct: '95',
      stageIndex: 1,
      trailing: { activationPrice: '102000', callbackPct: '1.5' },
    },
  } as Parameters<typeof shouldCheckStagedTpSpent>[0];
  const filled = {
    ok: true,
    placed: true,
    localOrderId: 'o-tail',
    closeComplete: true,
  } as Parameters<typeof shouldCheckStagedTpSpent>[1];

  test('final leg fully filled → staged reaping read-back, not whole-leg OCO reaping', () => {
    expect(shouldCheckStagedTpSpent(tail, filled)).toBe(true);
    expect(shouldReapOcoSiblings(tail, filled)).toBe(false);
  });

  test('accepted but unfilled is not read back (accepted ≠ filled, same basis as fixed stages)', () => {
    expect(
      shouldCheckStagedTpSpent(tail, {
        ...filled,
        closeComplete: false,
      } as Parameters<typeof shouldCheckStagedTpSpent>[1]),
    ).toBe(false);
  });

  test('control: a whole trailing leg (ratio 100) still takes whole-leg OCO reaping', () => {
    const whole = {
      ...tail,
      spec: { ...tail.spec, ratioPct: '100', stageIndex: undefined },
    } as Parameters<typeof shouldCheckStagedTpSpent>[0];
    expect(shouldReapOcoSiblings(whole, filled)).toBe(true);
    expect(shouldCheckStagedTpSpent(whole, filled)).toBe(false);
  });
});

/**
 * Whether to notify when contract expiry finalizes an untriggered row as
 * expired. This path used to be entirely silent: finalization only wrote the
 * DB and logged, and voided rows aren't in the visible status set the panel
 * fetches — the user's plan order just silently disappeared.
 */
describe('expiryNotice (whether an expiry void should notify)', () => {
  const entrySpec = {
    kind: 'entry' as const,
    trigger: {
      source: 'premium' as const,
      direction: 'fallsTo' as const,
      price: '0.032',
    },
    order: {} as never,
  };

  test('plan order → notify, with the trigger price frozen in the spec', () => {
    expect(expiryNotice({ kind: 'entry', spec: entrySpec })).toEqual({
      triggerPrice: '0.032',
    });
  });

  test('TP/SL leg → no notification (instrument settles at expiry; the protection leg ending is its normal lifecycle)', () => {
    expect(
      expiryNotice({
        kind: 'sl',
        spec: { kind: 'sl' } as never,
      }),
    ).toBeUndefined();
  });

  test('timed close → no notification (the close time is always before expiry; reaching expiry means the position is long gone)', () => {
    expect(
      expiryNotice({ kind: 'timed_close', spec: { kind: 'timed_close' } }),
    ).toBeUndefined();
  });

  test('kind and spec disagree → still notifies, just without the price', () => {
    expect(
      expiryNotice({ kind: 'entry', spec: { kind: 'timed_close' } }),
    ).toEqual({});
  });
});

/**
 * #438: when the source order is canceled/expired with zero fills on the
 * order row, canceling the legs requires positive evidence. In the prod
 * incident, "zero fills" was a stale read after an api cancel, and engine
 * canceled two stop-losses on a real position within 1 second based on it.
 */
describe('sourceUnfilledAction (when a zero-fill terminal state may cancel the legs)', () => {
  const settled = SOURCE_UNFILLED_SETTLE_MS;

  test('prod incident shape: 1 second in terminal state, unverified → wait, do not cancel', () => {
    expect(
      sourceUnfilledAction({
        terminalAgeMs: 1_000,
        localFillQty: 0,
        probe: 'none',
      }),
    ).toBe('wait');
    // Even if the exchange also says zero fills right then (the eventual
    // consistency window between cancel ack and order query), still wait
    // within the window
    expect(
      sourceUnfilledAction({
        terminalAgeMs: 1_000,
        localFillQty: 0,
        probe: 'zero',
      }),
    ).toBe('wait');
  });

  test('local fill ledger has fills for this order → never cancel, whatever the read-back says', () => {
    for (const probe of ['none', 'zero', 'gone', 'failed'] as const) {
      expect(
        sourceUnfilledAction({
          terminalAgeMs: settled * 10,
          localFillQty: 2193.6,
          probe,
        }),
      ).toBe('wait');
    }
  });

  test('past the settle window: cancel only when the exchange confirms zero fill or no such order', () => {
    expect(
      sourceUnfilledAction({
        terminalAgeMs: settled,
        localFillQty: 0,
        probe: 'zero',
      }),
    ).toBe('finalize');
    expect(
      sourceUnfilledAction({
        terminalAgeMs: settled,
        localFillQty: 0,
        probe: 'gone',
      }),
    ).toBe('finalize');
  });

  test('unreadable ≠ unfilled: read-back failed or throttled this round → wait for the next round', () => {
    for (const probe of ['none', 'failed'] as const) {
      expect(
        sourceUnfilledAction({
          terminalAgeMs: settled * 10,
          localFillQty: 0,
          probe,
        }),
      ).toBe('wait');
    }
  });
});

describe('pendingActivationAlertDue (#937: the stuck-activation alert must consult the exchange self-check)', () => {
  const overdue = PENDING_ACTIVATION_ALERT_MS + 1_000;

  test('false-alarm shape after the #923 deploy: limit source order resting, self-check zero fill, leg age past threshold → no alert', () => {
    for (const sourceStatus of ['open', 'partiallyFilled', 'pending']) {
      expect(
        pendingActivationAlertDue({
          pendingMs: overdue,
          sourceStatus,
          sourceType: 'limit',
          lastProbe: 'zero',
        }),
      ).toBe(false);
    }
    // Same after resting a whole day: the exchange confirms it's still
    // resting, so the leg waiting is correct
    expect(
      pendingActivationAlertDue({
        pendingMs: 24 * 3_600_000,
        sourceStatus: 'open',
        sourceType: 'limit',
        lastProbe: 'zero',
      }),
    ).toBe(false);
  });

  test('self-check failed / no such order / never self-checked → alert by leg age as before', () => {
    for (const lastProbe of ['failed', 'gone', undefined] as const) {
      expect(
        pendingActivationAlertDue({
          pendingMs: overdue,
          sourceStatus: 'open',
          sourceType: 'limit',
          lastProbe,
        }),
      ).toBe(true);
    }
  });

  test('a market source order in flight past the threshold gets no exemption: market orders do not rest waiting for fills', () => {
    expect(
      pendingActivationAlertDue({
        pendingMs: overdue,
        sourceStatus: 'open',
        sourceType: 'market',
        lastProbe: 'zero',
      }),
    ).toBe(true);
  });

  test('locally filled but zero fill qty (the ack only wrote the status) gets no exemption', () => {
    expect(
      pendingActivationAlertDue({
        pendingMs: overdue,
        sourceStatus: 'filled',
        sourceType: 'limit',
        lastProbe: 'zero',
      }),
    ).toBe(true);
  });

  test('never alerts before the threshold, even if never self-checked', () => {
    for (const lastProbe of ['zero', 'failed', 'gone', undefined] as const) {
      expect(
        pendingActivationAlertDue({
          pendingMs: PENDING_ACTIVATION_ALERT_MS,
          sourceStatus: 'open',
          sourceType: 'market',
          lastProbe,
        }),
      ).toBe(false);
    }
  });
});

/**
 * A trigger price the user entered as an absolute price (`trigger.absolute`,
 * Issue #492) doesn't take part in fill re-anchoring: it isn't derived from
 * the anchor, so a changed average fill price is no reason to move it. The
 * anchor still updates (the breakeven ratchet needs it), and the trailing
 * activation price still scales (that one is still derived).
 */
describe('rescaleSpecByFill: absolute-price trigger prices are not scaled', () => {
  test('absolute: anchorPremium updates, triggerPrice stays, activationPrice still scales', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.1',
      avgFillPrice: '0.08',
      source: 'premium',
      triggerPrice: '0.07',
      absolute: true,
      activationPrice: '0.13',
    });
    expect(out?.anchorPremium).toBe('0.08');
    expect(out?.triggerPrice).toBeUndefined();
    expect(Number(out?.activationPrice)).toBeCloseTo(0.104, 10);
  });

  test('absent (a converted value) still re-anchors proportionally — control', () => {
    const out = rescaleSpecByFill({
      anchorPremium: '0.1',
      avgFillPrice: '0.08',
      source: 'premium',
      triggerPrice: '0.07',
    });
    expect(Number(out?.triggerPrice)).toBeCloseTo(0.056, 10);
  });
});

/**
 * #225 / audit P-L4: drive the **real** evaluateTrailing (a private method),
 * stubbing the four methods it depends on (get trigger params / get current
 * price / fire / persist). The constructor doesn't run — it needs the DB.
 */
describe('evaluateTrailing: the hard stop-loss line holds both before and after activation (#225)', () => {
  type Fired = { triggerPrice: number; observed: number };
  function drive(args: {
    side: 'long' | 'short';
    trailing: Record<string, string>;
    state?: Record<string, unknown>;
    prices: number[];
  }) {
    const up = args.side === 'long';
    const trigger = {
      source: 'mark',
      direction: up ? 'risesTo' : 'fallsTo',
      price: args.trailing.activationPrice,
    };
    const t = {
      row: {
        id: 'leg-1',
        spec: {
          kind: 'sl',
          trigger,
          execution: { type: 'market' },
          ratioPct: '100',
          anchorPremium: '100',
          positionSide: args.side,
          trailing: args.trailing,
        },
      },
      state: { ...(args.state ?? {}) },
      executing: false,
    };
    const fired: Fired[] = [];
    let price = 0;
    const m = Object.create(ConditionalOrderMonitor.prototype) as Record<
      string,
      unknown
    >;
    m.specTrigger = () => trigger;
    m.currentPrice = () => price;
    m.fire = (_t: unknown, _a: unknown, ctx: Fired) => {
      fired.push(ctx);
    };
    m.persistState = async () => {};
    const evaluate = (
      m.evaluateTrailing as (t: unknown, a: unknown) => void
    ).bind(m);
    for (const p of args.prices) {
      price = p;
      evaluate(t, {});
      if (fired.length) break;
    }
    return { fired, state: t.state };
  }

  test('long not activated, price falls through the hard stop-loss line → triggers at that line (previously did nothing)', () => {
    const r = drive({
      side: 'long',
      trailing: {
        activationPrice: '110',
        callbackPct: '3',
        hardStopPrice: '95',
      },
      prices: [100, 97, 94.5],
    });
    expect(r.fired).toEqual([{ triggerPrice: 95, observed: 94.5 }]);
    expect(r.state.trailingActivated).toBeUndefined();
  });

  test('control: without a hard stop-loss line, falling to 80 does not trigger (the original P-L4 shape)', () => {
    const r = drive({
      side: 'long',
      trailing: { activationPrice: '110', callbackPct: '3' },
      prices: [100, 90, 80],
    });
    expect(r.fired).toEqual([]);
  });

  test('short not activated, price rises through the hard stop-loss line → triggers', () => {
    const r = drive({
      side: 'short',
      trailing: {
        activationPrice: '90',
        callbackPct: '3',
        hardStopPrice: '105',
      },
      prices: [100, 104, 105.5],
    });
    expect(r.fired).toEqual([{ triggerPrice: 105, observed: 105.5 }]);
  });

  test('after activation, trails as usual: triggers at the pullback line when it is above the hard stop-loss line', () => {
    // Activates at 110 → extreme 120 → pullback line 116.4; the hard stop at
    // 95 is below and has no effect
    const r = drive({
      side: 'long',
      trailing: {
        activationPrice: '110',
        callbackPct: '3',
        hardStopPrice: '95',
      },
      prices: [111, 120, 116],
    });
    expect(r.fired.length).toBe(1);
    expect(r.fired[0]?.triggerPrice).toBeCloseTo(116.4, 9);
  });

  test('after activation, hard stop-loss line above the pullback line: uses the hard stop-loss line (earlier exit)', () => {
    // Activation 101, extreme 102 → pullback line (10%) 91.8; the hard stop
    // at 99 exits earlier
    const r = drive({
      side: 'long',
      trailing: {
        activationPrice: '101',
        callbackPct: '10',
        hardStopPrice: '99',
      },
      prices: [101, 102, 98.9],
    });
    expect(r.fired).toEqual([{ triggerPrice: 99, observed: 98.9 }]);
  });

  test('breakeven floor above the hard stop-loss line: uses the breakeven floor (the earlier exit of the two)', () => {
    const r = drive({
      side: 'long',
      trailing: {
        activationPrice: '110',
        callbackPct: '3',
        hardStopPrice: '95',
      },
      state: { breakevenFloor: '100.12', breakevenApplied: true },
      prices: [105, 100],
    });
    expect(r.fired).toEqual([{ triggerPrice: 100.12, observed: 100 }]);
  });
});

/**
 * #697: the round-trip fee for perp breakeven = the open side's actual fee
 * rate + the account's close-side taker rate, each falling back to the
 * one-side constant (0.06%) when unreadable. The fallback always errs
 * conservative: unreadable is never treated as a low rate.
 */
describe('perpBreakevenFeePct / lotsOpenFeeRate (#697)', () => {
  test('both sides readable: uses actual rates (OKX regular tier 0.05% + 0.05% = 0.1%)', () => {
    expect(
      perpBreakevenFeePct({ openRate: 0.0005, closeRate: 0.0005 }),
    ).toBeCloseTo(0.1, 12);
  });
  test('lower VIP tier: the breakeven price moves closer accordingly', () => {
    expect(
      perpBreakevenFeePct({ openRate: 0.0002, closeRate: 0.0003 }),
    ).toBeCloseTo(0.05, 12);
  });
  test('either side unreadable / invalid: that side falls back to 0.06%; both unreadable = the original constant 0.12%', () => {
    expect(perpBreakevenFeePct({ openRate: 0.0005 })).toBeCloseTo(0.11, 12);
    expect(perpBreakevenFeePct({ closeRate: Number.NaN })).toBeCloseTo(
      0.12,
      12,
    );
    expect(perpBreakevenFeePct({})).toBeCloseTo(
      PERP_BREAKEVEN_FEE_BUFFER_PCT,
      12,
    );
    expect(perpBreakevenFeePct({ openRate: -0.0001 })).toBeCloseTo(0.12, 12);
  });

  const lot = (over: Record<string, unknown> = {}) => ({
    entryFee: '0.00401154',
    feeCurrency: 'USDT',
    openQty: '0.003',
    entryPrice: '2674.36',
    ...over,
  });
  test('lot actual fee rate = Σfees / Σnotional (OKX demo measurement for the 0.003 ETH trade = 0.05%)', () => {
    expect(lotsOpenFeeRate([lot()], 'USDT')).toBeCloseTo(0.0005, 8);
    // One order split into two fills → two lots: computed together
    expect(
      lotsOpenFeeRate(
        [
          lot({
            entryFee: '0.00401262',
            openQty: '0.003',
            entryPrice: '2675.08',
          }),
          lot({
            entryFee: '0.006687725',
            openQty: '0.005',
            entryPrice: '2675.09',
          }),
        ],
        'USDT',
      ),
    ).toBeCloseTo(0.0005, 8);
  });
  test('unreadable: no lots / fees not yet written back (column default 0) / non-quote currency / missing open price', () => {
    expect(lotsOpenFeeRate([], 'USDT')).toBeUndefined();
    expect(lotsOpenFeeRate([lot({ entryFee: '0' })], 'USDT')).toBeUndefined();
    expect(
      lotsOpenFeeRate([lot({ feeCurrency: 'ETH' })], 'USDT'),
    ).toBeUndefined();
    expect(
      lotsOpenFeeRate([lot({ entryPrice: null })], 'USDT'),
    ).toBeUndefined();
  });
});

/**
 * #728: the fee basis for option breakeven. It used to adjust by a constant
 * 0.1%, while option fees are "underlying notional × 0.03%, capped at
 * premium × cap ratio" — tens to hundreds of times that as a share of the
 * premium. The numbers come from real lots on local demo trading
 * (position_lots).
 */
describe('option breakeven fees (#728)', () => {
  const lot = (over: Record<string, unknown> = {}) => ({
    entryFee: '0.000003',
    feeCurrency: 'BTC',
    openQty: '0.01',
    entryPrice: '0.0155',
    ...over,
  });

  test('open-side actual fee rate = fee as a share of the opening premium (OKX 0.01 contracts × 0.0155 = 1.94%)', () => {
    expect(
      lotsOpenFeeRate([lot()], optionPremiumCcys('BTC-02OCT26-84000-C')),
    ).toBeCloseTo(0.000003 / 0.000155, 12);
    // Deribit 0.1 × 0.016, charged 0.00003 = 1.875%
    expect(
      lotsOpenFeeRate(
        [lot({ entryFee: '0.00003', openQty: '0.1', entryPrice: '0.016' })],
        optionPremiumCcys('BTC-02OCT26-84000-C'),
      ),
    ).toBeCloseTo(0.01875, 12);
  });

  test('the trade that hit the cap: OKX 0.02 × 0.0037 charged 0.00000518 = 7% of premium', () => {
    const rate = lotsOpenFeeRate(
      [lot({ entryFee: '0.00000518', openQty: '0.02', entryPrice: '0.0037' })],
      ['BTC'],
    );
    expect(rate).toBeCloseTo(optionFeePremiumCapPct('okx') / 100, 12);
  });

  test('quote currency: coin-margined = underlying coin; USDT-margined = USD / USDC; other coins unreadable', () => {
    expect(optionPremiumCcys('BTC-02OCT26-84000-C')).toEqual(['BTC']);
    expect(optionPremiumCcys('ETH-02OCT26-4000-P')).toEqual(['ETH']);
    expect(optionPremiumCcys('BTC_USDC-02OCT26-84000-C')).toEqual([
      'USD',
      'USDC',
    ]);
    expect(optionPremiumCcys('BTC_USD-02OCT26-84000-C')).toEqual([
      'USD',
      'USDC',
    ]);
    expect(
      lotsOpenFeeRate(
        [lot({ feeCurrency: 'USDT' })],
        optionPremiumCcys('BTC_USDC-02OCT26-84000-C'),
      ),
    ).toBeUndefined();
    // genesis lots have no fee currency
    expect(lotsOpenFeeRate([lot({ feeCurrency: null })], ['BTC'])).toBe(
      undefined,
    );
  });

  test('round trip = (1+r)/(1−r) − 1: close side estimated symmetrically with open side, slightly more conservative than the true 2r when not capped', () => {
    const r = 0.000003 / 0.000155;
    const pct = optionBreakevenFeePct({ openRate: r, capPct: 7 });
    expect(pct).toBeCloseTo(((1 + r) / (1 - r) - 1) * 100, 12);
    expect(pct).toBeGreaterThan(2 * r * 100);
    // At the cap it's an exact solution: P − c·P = A + c·A
    const cap = optionBreakevenFeePct({ openRate: 0.125, capPct: 12.5 });
    const P = 1 + cap / 100;
    expect(P - 0.125 * P).toBeCloseTo(1 + 0.125, 12);
  });

  test('open fee rate unreadable: uses the premium cap of that exchange (an upper bound), never a low rate', () => {
    expect(optionBreakevenFeePct({ capPct: 7 })).toBeCloseTo(
      (1.07 / 0.93 - 1) * 100,
      12,
    );
    for (const bad of [0, -0.001, Number.NaN, 1, 2]) {
      expect(optionBreakevenFeePct({ openRate: bad, capPct: 7 })).toBeCloseTo(
        (1.07 / 0.93 - 1) * 100,
        12,
      );
    }
    expect(optionFeePremiumCapPct('okx')).toBe(7);
    expect(optionFeePremiumCapPct('deribit')).toBe(12.5);
    // Unlisted exchanges use the widest known cap
    expect(optionFeePremiumCapPct('bybit')).toBe(12.5);
  });

  test('the old 0.1% was more than an order of magnitude below the real round trip (regression: do not use the face-value fee rate as a premium ratio)', () => {
    const r = 0.000003 / 0.000155;
    expect(optionBreakevenFeePct({ openRate: r, capPct: 7 })).toBeGreaterThan(
      30 * 0.1,
    );
  });
});

/**
 * #728: when the real breakeven price is past the current price, fall back
 * to the entry price (the user's call). Otherwise a cheap option + small
 * first tier closes the remaining position the moment the first tier fills —
 * the same "cleared out after the first TP tier" shape as audit H4.
 */
describe('option breakeven line crossing handling (#728)', () => {
  const anchor = 0.0037;
  const fee = (1.07 / 0.93 - 1) * 100; // capped round trip ≈ 15.05%

  test('not crossed: places the real breakeven price', () => {
    const r = optionBreakevenTrigger({
      anchor,
      currentTrigger: 0.003,
      feePct: fee,
      price: 0.0048, // after the first +30% tier fills
    });
    expect(r.clamped).toBe(false);
    expect(r.price).toBeCloseTo(anchor * (1 + fee / 100), 12);
    expect(trailingHit(true, 0.0048, r.price)).toBe(false);
  });

  test('crossed (first stage +10% < round trip 15%): lowered to the open price, current price does not trigger', () => {
    const price = anchor * 1.1;
    const r = optionBreakevenTrigger({
      anchor,
      currentTrigger: 0.003,
      feePct: fee,
      price,
    });
    expect(r).toEqual({ price: anchor, clamped: true, provisional: false });
    expect(trailingHit(true, price, r.price)).toBe(false);
    // Placing the real breakeven price would trigger on this very frame —
    // exactly what must be avoided
    expect(trailingHit(true, price, anchor * (1 + fee / 100))).toBe(true);
  });

  /**
   * #743: an unreadable current price likewise falls back to the entry price
   * first (no immediate close), but is marked provisional — it used to end
   * breakeven just like "really crossed", and was never raised again even
   * when market data recovered seconds later.
   */
  test('current price unreadable: lowered to the open price first, marked provisional', () => {
    expect(
      optionBreakevenTrigger({
        anchor,
        currentTrigger: 0.003,
        feePct: fee,
        price: undefined,
      }),
    ).toEqual({ price: anchor, clamped: true, provisional: true });
  });

  test('price read after provisional breakeven: fixed leg recomputes with the provisional line as current, raised to the real breakeven price', () => {
    const provisional = optionBreakevenTrigger({
      anchor,
      currentTrigger: 0.003,
      feePct: fee,
      price: undefined,
    });
    const r = optionBreakevenTrigger({
      anchor,
      currentTrigger: provisional.price,
      feePct: fee,
      price: 0.0048,
    });
    expect(r.clamped).toBe(false);
    expect(r.provisional).toBe(false);
    expect(r.price).toBeCloseTo(anchor * (1 + fee / 100), 12);
    expect(r.price).toBeGreaterThan(provisional.price);
  });

  test('price read after provisional breakeven but really crossed: stays at the open price, becomes final', () => {
    expect(
      optionBreakevenTrigger({
        anchor,
        currentTrigger: anchor,
        feePct: fee,
        price: anchor * 1.05,
      }),
    ).toEqual({ price: anchor, clamped: true, provisional: false });
  });

  test('ratchet does not fall back: kept when the existing SL line is above the open price', () => {
    expect(
      optionBreakevenTrigger({
        anchor,
        currentTrigger: 0.0039,
        feePct: fee,
        price: 0.0041,
      }),
    ).toEqual({ price: 0.0039, clamped: true, provisional: false });
    // Existing line above the real breakeven price, current price above it:
    // not crossed, keep the existing line
    expect(
      optionBreakevenTrigger({
        anchor,
        currentTrigger: 0.0045,
        feePct: fee,
        price: 0.005,
      }),
    ).toEqual({ price: 0.0045, clamped: false, provisional: false });
  });

  test('trailing SL leg (currentTrigger=0, audit H4) follows the same rules: floor = open price when crossed', () => {
    expect(
      optionBreakevenTrigger({
        anchor,
        currentTrigger: 0,
        feePct: fee,
        price: anchor * 1.05,
      }),
    ).toEqual({ price: anchor, clamped: true, provisional: false });
  });
});

/**
 * #743: provisional breakeven isn't final — both applyBreakeven and
 * breakevenSweep must pick it up again
 */
describe('breakevenSettled (#743)', () => {
  test('not ratcheted / provisional breakeven → not final; ratcheted and not provisional → final', () => {
    expect(breakevenSettled(undefined)).toBe(false);
    expect(breakevenSettled({})).toBe(false);
    expect(
      breakevenSettled({ breakevenApplied: true, breakevenProvisional: true }),
    ).toBe(false);
    expect(breakevenSettled({ breakevenApplied: true })).toBe(true);
  });
});

describe('breakevenDueGroups: regroup carries "a TP already filled" (#1474)', () => {
  const G_OLD = 'g-old';
  const G_NEW = 'g-new';

  test('a TP with fills in the group → that group, by that TP (the first with fills)', () => {
    expect(
      breakevenDueGroups({
        pendingSl: [{ groupId: G_NEW, state: null }],
        tpRows: [
          { id: 'tp1', groupId: G_NEW },
          { id: 'tp2', groupId: G_NEW },
        ],
        closedByTp: new Map([
          ['tp1', 0],
          ['tp2', 0.15],
        ]),
      }),
    ).toEqual([{ groupId: G_NEW, by: 'tp2' }]);
  });

  test('no TP fills in the new group, but a stop carries the marker → ratchet now (not at the next TP)', () => {
    expect(
      breakevenDueGroups({
        pendingSl: [
          { groupId: G_NEW, state: { breakevenTpFilled: true } },
          { groupId: G_NEW, state: { breakevenTpFilled: true } },
        ],
        tpRows: [{ id: 'tp2', groupId: G_NEW }],
        closedByTp: new Map([['tp2', 0]]),
      }),
    ).toEqual([{ groupId: G_NEW, by: 'carried' }]);
  });

  test('neither fills nor marker → not due (old rows without the field behave as before)', () => {
    expect(
      breakevenDueGroups({
        pendingSl: [
          { groupId: G_NEW, state: { breakevenApplied: false } },
          { groupId: G_OLD, state: null },
        ],
        tpRows: [{ id: 'tp2', groupId: G_NEW }],
        closedByTp: new Map(),
      }),
    ).toEqual([]);
  });

  test('a group due both ways is applied once', () => {
    expect(
      breakevenDueGroups({
        pendingSl: [{ groupId: G_NEW, state: { breakevenTpFilled: true } }],
        tpRows: [{ id: 'tp2', groupId: G_NEW }],
        closedByTp: new Map([['tp2', 0.1]]),
      }),
    ).toEqual([{ groupId: G_NEW, by: 'tp2' }]);
  });
});
