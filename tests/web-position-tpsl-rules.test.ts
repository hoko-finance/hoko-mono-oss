/**
 * Locks down the pure computations of "修改止盈止损" (Edit TP/SL, 4c)
 * (apps/web/src/lib/position-tpsl-rules.ts).
 *
 * The design doc's §5 conversions and edge cases: trigger price ↔ ROE / price
 * change / PnL in both directions, switching basis preserves the trigger
 * price, an empty string isn't 0, limit out of range, sort keys converting
 * trailing rules to prices. These numbers become trigger prices placed on the
 * exchange directly; flipping long/short or treating "not filled in" as 0 are
 * errors that never raise anything and just quietly place wrong orders. Lives
 * in the repo-root tests/: web has no test setup (same as web-perp-bbo).
 */
import { describe, expect, test } from 'bun:test';
import {
  basisQty,
  callbackValid,
  hardStopCrossed,
  hardStopPriceOf,
  limitBound,
  limitFollowingTrigger,
  limitSideProblem,
  nativeRuleId,
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
  patchRuleDraft,
  pctFromTrigger,
  priceKey,
  reBasis,
  ruleComplete,
  rulePnl,
  ruleQty,
  ruleRefPrice,
  sortByTriggerOrder,
  sourceOptions,
  switchQtyMode,
  triggerFromPct,
  triggerSideError,
  usedQty,
} from '../apps/web/src/lib/position-tpsl-rules';

const LONG: PositionCtx = { entry: 8000, lev: 3, qty: 1.2, long: true };
const SHORT: PositionCtx = { ...LONG, long: false };

describe('trigger price ↔ basis value', () => {
  test('long: 8855.1 → ROE / price change / PnL', () => {
    expect(pctFromTrigger(LONG, 'change', '8800')).toBe('10');
    expect(pctFromTrigger(LONG, 'roi', '8800')).toBe('30');
    expect(pctFromTrigger(LONG, 'pnl', '8800')).toBe('960');
  });
  test('converts back to the same price (roi → price = entry × (1 + roi / (100 × lev)))', () => {
    expect(triggerFromPct(LONG, 'roi', '30', 1)).toBe('8800');
    expect(triggerFromPct(LONG, 'change', '10', 1)).toBe('8800');
    expect(triggerFromPct(LONG, 'pnl', '960', 1)).toBe('8800');
  });
  test('short flips direction: the same +10% ROE is a price drop', () => {
    expect(triggerFromPct(SHORT, 'roi', '30', 1)).toBe('7200');
    expect(pctFromTrigger(SHORT, 'roi', '7200')).toBe('30');
    expect(pctFromTrigger(SHORT, 'roi', '8800')).toBe('-30');
  });
  test('an empty string is not 0: both sides return an empty string', () => {
    expect(pctFromTrigger(LONG, 'roi', '')).toBe('');
    expect(triggerFromPct(LONG, 'roi', '', 1)).toBe('');
    expect(triggerFromPct(LONG, 'roi', '  ', 1)).toBe('');
  });
  test('trigger price backfilled by priceDp, not by magnitude', () => {
    expect(triggerFromPct({ ...LONG, entry: 0.12345 }, 'change', '10', 5)).toBe(
      '0.1358',
    );
    expect(triggerFromPct(LONG, 'change', '0.001', 1)).toBe('8000.1');
  });
  test('switching basis keeps the trigger price and only recomputes the displayed value', () => {
    const r = reBasis(LONG, { trigger: '8800' }, 'pnl');
    expect(r).toEqual({ basis: 'pnl', pct: '960' });
    expect(reBasis(LONG, { trigger: '' }, 'roi').pct).toBe('');
  });
});

describe('sort key and carrier', () => {
  test('trailing rules convert activation ROE to a price, so 60 < 8855 does not sort them first', () => {
    const fixed = newRule('tp', 'fixed', { id: 'f', trigger: '8480' }); // +18% roi
    const trail = newRule('tp', 'trailing', { id: 't', pct: '60' }); // → 9600
    expect(priceKey(LONG, trail)).toBe(9600);
    expect(sortByTriggerOrder(LONG, [trail, fixed]).map((r) => r.id)).toEqual([
      'f',
      't',
    ]);
  });
  test('incomplete ones sink to the bottom; on both sides "triggers first goes on top"', () => {
    const a = newRule('tp', 'fixed', { id: 'a', trigger: '9000' });
    const b = newRule('tp', 'fixed', { id: 'b', trigger: '8500' });
    const empty = newRule('tp', 'fixed', { id: 'e' });
    expect(sortByTriggerOrder(LONG, [empty, a, b]).map((r) => r.id)).toEqual([
      'b',
      'a',
      'e',
    ]);
    const s1 = newRule('sl', 'fixed', { id: 's1', trigger: '7000' });
    const s2 = newRule('sl', 'fixed', { id: 's2', trigger: '7600' });
    expect(sortByTriggerOrder(LONG, [s1, s2]).map((r) => r.id)).toEqual([
      's2',
      's1',
    ]);
    // A short's TP is below: the one closer to the entry price triggers first
    const p1 = newRule('tp', 'fixed', { id: 'p1', trigger: '7000' });
    const p2 = newRule('tp', 'fixed', { id: 'p2', trigger: '7600' });
    expect(sortByTriggerOrder(SHORT, [p1, p2]).map((r) => r.id)).toEqual([
      'p2',
      'p1',
    ]);
  });
  test('what the exchange holds is the first fixed rule with a price; trailing rules cannot be placed there', () => {
    const trail = newRule('tp', 'trailing', { id: 't', pct: '5' });
    const far = newRule('tp', 'fixed', { id: 'far', trigger: '9000' });
    const near = newRule('tp', 'fixed', { id: 'near', trigger: '8500' });
    expect(nativeRuleId(LONG, [trail, far, near])).toBe('near');
    expect(nativeRuleId(LONG, [trail])).toBeUndefined();
    expect(nativeRuleId(LONG, [newRule('tp', 'fixed')])).toBeUndefined();
  });
});

describe('size, profit and limit out of range', () => {
  test('allocated counts unfilled as 0', () => {
    expect(
      usedQty(
        [
          newRule('tp', 'fixed', { qty: '0.5' }),
          newRule('tp', 'fixed', { qty: '' }),
          newRule('tp', 'fixed', { qty: '0.7' }),
        ],
        LONG,
      ),
    ).toBe(1.2);
  });
  /**
   * The percent track for close size (`qtyPct`). The base is the **position
   * size** (LONG is 1.2 BTC); conversion happens only on read, and the draft
   * still stores the number the user entered.
   *
   * The check targets "coin amounts and percentages mixed in one group": adding
   * the two tracks without converting, 50% plus 0.3 BTC gives 50.3 — the
   * progress bar overflows and "超出持仓" (exceeds position) wrongly blocks on
   * the spot, while the two rules together actually take only 0.9 BTC.
   */
  test('percentage track: converted to coin size by position size, summed together with the coin size track', () => {
    const pct = newRule('tp', 'fixed', { qty: '50', qtyPct: true });
    expect(ruleQty(LONG, pct)).toBeCloseTo(0.6, 9);
    expect(ruleQty(LONG, newRule('tp', 'fixed', { qty: '0.3' }))).toBe(0.3);
    // Not filled in is still NaN (not 0): "not filled in yet" and "filled in
    // 0" are two different things
    expect(
      Number.isNaN(ruleQty(LONG, newRule('tp', 'fixed', { qtyPct: true }))),
    ).toBe(true);
    expect(
      usedQty([pct, newRule('tp', 'fixed', { qty: '0.3' })], LONG),
    ).toBeCloseTo(0.9, 9);
  });
  test('expected profit and the "PnL" basis on the percentage track both use the converted coin size', () => {
    const pct = newRule('tp', 'fixed', {
      trigger: '8800',
      qty: '50',
      qtyPct: true,
    });
    // 0.6 BTC × 800 = 480 (computing as 50 coins would give 40,000)
    expect(rulePnl(LONG, pct)?.pnl).toBeCloseTo(480, 6);
    expect(basisQty(LONG, { qty: '50', qtyPct: true })).toBeCloseTo(0.6, 9);
  });
  /**
   * Switching tracks preserves the fact of "how many coins to close" and only
   * changes the expression (same as reBasis does for bases)
   */
  test('switching track: 0.6 BTC ↔ 50%; when unfilled only the track switches, no number invented', () => {
    expect(switchQtyMode(LONG, { qty: '0.6' }, true)).toEqual({
      qtyPct: true,
      qty: '50',
    });
    expect(switchQtyMode(LONG, { qty: '50', qtyPct: true }, false)).toEqual({
      qtyPct: false,
      qty: '0.6',
    });
    expect(switchQtyMode(LONG, { qty: '' }, true)).toEqual({
      qtyPct: true,
      qty: '',
    });
    // No position size to use as the base: only switch the track; don't reset
    // the user's number to 0
    expect(switchQtyMode({ ...LONG, qty: 0 }, { qty: '0.6' }, true)).toEqual({
      qtyPct: true,
      qty: '0.6',
    });
  });
  test('expected profit uses the exit price: order price for limit, trigger price for market', () => {
    const market = newRule('tp', 'fixed', { trigger: '8800', qty: '0.5' });
    expect(rulePnl(LONG, market)?.pnl).toBe(400);
    expect(rulePnl(LONG, market)?.roi).toBeCloseTo(30, 9);
    const limit = newRule('tp', 'fixed', {
      trigger: '8800',
      qty: '0.5',
      exec: 'limit',
      limit: '8790',
    });
    expect(rulePnl(LONG, limit)?.pnl).toBeCloseTo(395, 6);
    // Short: a falling price is profit
    expect(rulePnl(SHORT, market)?.pnl).toBe(-400);
    // Incomplete → undefined, not NaN
    expect(
      rulePnl(LONG, newRule('tp', 'fixed', { trigger: '8800' })),
    ).toBeUndefined();
    expect(
      rulePnl(LONG, newRule('tp', 'trailing', { qty: '1' })),
    ).toBeUndefined();
  });
  /**
   * The two offset tracks compute the exit price differently, **but their
   * direction semantics must be identical**: the offset always points to the
   * easy-to-fill side (down when selling to close a long, up when buying to
   * close a short), same source as engine executor's
   * `price += closeSide === 'sell' ? -offsetAbs : offsetAbs`.
   *
   * rulePnl currently reaches this only for "a fixed leg on the abs track",
   * while the product's only abs entry point (standalone trailing orders)
   * always places trailing legs — i.e. it's unreachable today.
   * It's still pinned because **the unreachable alternative isn't "no branch"
   * but "falling into the percent track"**: that would compute "offset 300
   * USDT" as 300%, turning the card's expected return into a fake number.
   */
  test('absolute offset track for concession: exit price = trigger price ∓ offset, direction as on the percentage track', () => {
    const abs = (long: boolean) =>
      rulePnl(
        long ? LONG : SHORT,
        newRule('tp', 'fixed', {
          trigger: '8800',
          qty: '0.5',
          exec: 'limit',
          limit: '10',
          limitAbs: true,
        }),
        'offsetAbs',
      )?.pnl;
    // Closing a long sells: offset down → exit 8790, (8790−8000)×0.5
    expect(abs(true)).toBeCloseTo(395, 6);
    // Closing a short buys: offset up → exit 8810, −(8810−8000)×0.5
    expect(abs(false)).toBeCloseTo(-405, 6);
    // The same 10 on the percent track means "offset 10%"; the two tracks
    // must never share one algorithm
    expect(
      rulePnl(
        LONG,
        newRule('tp', 'fixed', {
          trigger: '8800',
          qty: '0.5',
          exec: 'limit',
          limit: '10',
        }),
        'offsetPct',
      )?.pnl,
    ).toBeCloseTo((8800 * 0.9 - 8000) * 0.5, 6);
  });
  test('limit out of range: a close-long sell must not be more than 5% below the trigger price, a close-short buy not more than 5% above', () => {
    const r = { trigger: '8800', exec: 'limit' as const, limit: '8000' };
    expect(limitBound(LONG, r)).toEqual({
      bound: 8360,
      bad: true,
      wrongSide: false,
    });
    expect(limitBound(LONG, { ...r, limit: '8400' })?.bad).toBe(false);
    expect(limitBound(SHORT, { ...r, limit: '9300' })).toEqual({
      bound: 9240,
      bad: true,
      wrongSide: false,
    });
    expect(limitBound(LONG, { ...r, exec: 'market' })).toBeUndefined();
    expect(limitBound(LONG, { ...r, limit: '' })?.bad).toBe(false);
  });
  test('limit on the hard-to-fill side of its trigger (#2041): close-long above, close-short below → wrongSide, named by limitSideProblem', () => {
    const tp = newRule('tp', 'fixed', {
      trigger: '37.65',
      exec: 'limit',
      limit: '39.33',
    });
    expect(limitBound(LONG, tp)).toMatchObject({ bad: true, wrongSide: true });
    expect(limitBound(LONG, { ...tp, limit: '37.65' })?.bad).toBe(false);
    expect(limitBound(SHORT, { ...tp, limit: '37.6' })?.wrongSide).toBe(true);
    expect(limitBound(SHORT, { ...tp, limit: '37.7' })?.bad).toBe(false);
    const msg = limitSideProblem(LONG, tp);
    expect(msg).toBeString();
    expect(msg).toContain('37.65');
    expect(msg).toContain('39.33');
    expect(limitSideProblem(LONG, { ...tp, limit: '37.6' })).toBeUndefined();
    // An offset-track cell is no order price
    expect(limitSideProblem(LONG, { ...tp, limitAbs: true })).toBeUndefined();
    expect(limitSideProblem(LONG, { ...tp, exec: 'market' })).toBeUndefined();
  });
  test('limitFollowingTrigger keeps the distance across keystrokes and a cleared cell (#2041)', () => {
    const r = newRule('tp', 'fixed', {
      trigger: '39.33',
      exec: 'limit',
      limit: '39.33',
    });
    // Typing 37.65 over an emptied cell: '' then '3', '37', '37.6', '37.65'
    let d: PositionRuleDraft = r;
    for (const trig of ['', '3', '37', '37.6', '37.65']) {
      d = { ...d, trigger: trig, ...limitFollowingTrigger(d, trig, 2) };
    }
    expect(d.limit).toBe('37.65');
    const off = newRule('tp', 'fixed', {
      trigger: '100',
      exec: 'limit',
      limit: '99.5',
    });
    expect(limitFollowingTrigger(off, '110', 2)).toEqual({
      limit: '109.5',
      limitLink: -0.5,
    });
    // Empty limit = rest at the trigger: nothing to move
    expect(
      limitFollowingTrigger({ ...off, limit: '' }, '110', 2),
    ).toBeUndefined();
    expect(
      limitFollowingTrigger({ ...off, exec: 'market' }, '110', 2),
    ).toBeUndefined();
  });
  test('switching execution forgets the remembered distance: the limit follows what the cells show (#2041)', () => {
    const edit = (d: PositionRuleDraft, trigger: string) =>
      patchRuleDraft(d, {
        trigger,
        ...limitFollowingTrigger(d, trigger, 2),
      });
    let d = newRule('sl', 'fixed', {
      trigger: '100',
      exec: 'limit',
      limit: '99',
    });
    d = edit(d, '110');
    expect([d.limit, d.limitLink]).toEqual(['109', -1]);
    // On market the trigger moves alone; the limit cell keeps 109
    d = patchRuleDraft(d, { exec: 'market' });
    expect(d.limitLink).toBeUndefined();
    d = edit(d, '120');
    d = patchRuleDraft(d, { exec: 'limit' });
    expect([d.trigger, d.limit]).toEqual(['120', '109']);
    // 11 below is what the card shows now, so 11 below is what is kept —
    // with the stale link it snapped to 129
    d = edit(d, '130');
    expect(d.limit).toBe('119');
    // The same exec again (a re-click) is no switch: the link survives
    const kept = patchRuleDraft(d, { exec: 'limit' });
    expect(kept.limitLink).toBe(-11);
  });
  test('completeness check: fixed needs trigger price + size (a typed limit order price must be > 0); trailing needs activation + callback + size', () => {
    expect(
      ruleComplete(newRule('tp', 'fixed', { trigger: '8800', qty: '1' })),
    ).toBe(true);
    // An empty order price = at the trigger price (#1628); a typed one must
    // be positive
    expect(
      ruleComplete(
        newRule('tp', 'fixed', { trigger: '8800', qty: '1', exec: 'limit' }),
      ),
    ).toBe(true);
    expect(
      ruleComplete(
        newRule('tp', 'fixed', {
          trigger: '8800',
          qty: '1',
          exec: 'limit',
          limit: '0',
        }),
      ),
    ).toBe(false);
    expect(
      ruleComplete(newRule('tp', 'trailing', { pct: '0', cb: '5', qty: '1' })),
    ).toBe(true);
    expect(
      ruleComplete(
        newRule('tp', 'trailing', { pct: '10', cb: '100', qty: '1' }),
      ),
    ).toBe(false);
  });
  /**
   * What the limit field holds is decided by `limitMode`, and **the
   * completeness check must split by track along with it**: platform-monitored
   * legs hold an offset (empty = no offset, placed at the reference price at
   * trigger time; the percent track even allows negatives), so judging them by
   * the order-price rule "> 0" would mark a limit leg the user never touched as
   * "not filled in yet" — the option amend dialog once couldn't add legs at
   * all because of this (adding goes through rebind, where every leg must pass
   * this check).
   */
  test('limit completeness per track: concession may be empty or negative; an order price may be empty (= trigger) but a typed one needs > 0', () => {
    const lim = (init: Partial<PositionRuleDraft> = {}) =>
      newRule('tp', 'fixed', {
        trigger: '8800',
        qty: '1',
        exec: 'limit',
        ...init,
      });
    expect(ruleComplete(lim(), 'offsetPct')).toBe(true);
    expect(ruleComplete(lim({ limit: '-2' }), 'offsetPct')).toBe(true);
    // A full 100% offset zeroes the order price, and the whole leg fails at
    // trigger time
    expect(ruleComplete(lim({ limit: '100' }), 'offsetPct')).toBe(false);
    // The default track (exchange legs / plan order legs): an empty order
    // price = at the trigger price (#1628, `limitOrderPrice`); a typed one
    // must be > 0
    expect(ruleComplete(lim())).toBe(true);
    expect(ruleComplete(lim({ limit: '0' }))).toBe(false);
    expect(ruleComplete(lim({ limit: '-1' }))).toBe(false);
    // The abs track's cap is the leg's trigger price: offsetting past it makes
    // the order price negative and fails silently
    expect(
      ruleComplete(lim({ limit: '300', limitAbs: true }), 'offsetAbs'),
    ).toBe(true);
    expect(
      ruleComplete(lim({ limit: '9000', limitAbs: true }), 'offsetAbs'),
    ).toBe(false);
  });
  /**
   * 4c review #5: `cb < 100` is the **percent track's** check. Judged by it,
   * the absolute price-gap track (platform conditional orders' callbackAbs,
   * "pull back 300 USDT") would be marked incomplete, and that leg's amend
   * dialog would get stuck on a disabled button.
   */
  test('callback: the percentage track needs < 100, the absolute offset track only needs to be positive', () => {
    const pct = { pct: '10', qty: '1' };
    expect(ruleComplete(newRule('tp', 'trailing', { ...pct, cb: '300' }))).toBe(
      false,
    );
    expect(
      ruleComplete(
        newRule('tp', 'trailing', { ...pct, cb: '300', cbAbs: true }),
      ),
    ).toBe(true);
    expect(callbackValid({ cb: '300', cbAbs: true })).toBe(true);
    expect(callbackValid({ cb: '0', cbAbs: true })).toBe(false);
    expect(callbackValid({ cb: '', cbAbs: true })).toBe(false);
    expect(callbackValid({ cb: '99' })).toBe(true);
  });
  /**
   * 4c review #11: the "PnL" basis converts by **this rule's close size**,
   * same source as the card's expected return (rulePnl, also by rule size).
   * Converting by the whole position would make the two numbers differ by 2x
   * on a half-position rule.
   */
  test('the PnL basis converts by rule size, falling back to the whole position only when unfilled', () => {
    // Whole position 1.2 BTC: a half-position rule with +500 USDT → 8000 +
    // 500/0.6
    expect(triggerFromPct(LONG, 'pnl', '500', 2, 0.6)).toBe('8833.33');
    expect(pctFromTrigger(LONG, 'pnl', '8833.33', 0.6)).toBe('500');
    // Consistent with the card's expected return
    const r = newRule('tp', 'fixed', { trigger: '8833.33', qty: '0.6' });
    expect(rulePnl(LONG, r)?.pnl).toBeCloseTo(500, 2);
    // No size filled in → falls back to the whole position (1.2)
    expect(basisQty(LONG, { qty: '' })).toBe(1.2);
    expect(basisQty(LONG, { qty: '0.6' })).toBe(0.6);
    expect(triggerFromPct(LONG, 'pnl', '500', 2)).toBe(
      triggerFromPct(LONG, 'pnl', '500', 2, 1.2),
    );
    // The other two bases don't depend on size
    expect(triggerFromPct(LONG, 'roi', '30', 1, 0.6)).toBe('8800');
  });
  test('trigger price direction: long take-profit must be above the current price and stop-loss below; reversed for short', () => {
    const tp = { side: 'tp' as const, kind: 'fixed' as const, trigger: '7900' };
    expect(triggerSideError(LONG, tp, 8000)).toBe('tp');
    expect(triggerSideError(SHORT, tp, 8000)).toBeUndefined();
    const sl = { side: 'sl' as const, kind: 'fixed' as const, trigger: '8100' };
    expect(triggerSideError(LONG, sl, 8000)).toBe('sl');
    expect(triggerSideError(LONG, sl, undefined)).toBeUndefined();
    expect(
      triggerSideError(LONG, { ...sl, kind: 'trailing' }, 8000),
    ).toBeUndefined();
  });
});

describe('source dropdown options: retired sources must remain visible', () => {
  const TPSL_SOURCES = [
    'premium_last',
    'premium',
    'underlying',
    'perp',
  ] as const;

  test('returned as is when already in the list (the perp entry is an identity transform, no extra array)', () => {
    const perp = ['last', 'mark', 'index'] as const;
    expect(sourceOptions(perp, 'mark')).toBe(perp);
    expect(sourceOptions(TPSL_SOURCES, 'underlying')).toBe(TPSL_SOURCES);
  });

  test('retired legacy sources are appended at the end — without that the dropdown is blank and the user cannot tell what the leg triggers on', () => {
    expect(sourceOptions(TPSL_SOURCES, 'perp_mark')).toEqual([
      ...TPSL_SOURCES,
      'perp_mark',
    ]);
  });

  test('appended only once, no duplicates (the same value is never both in the list and appended)', () => {
    const out = sourceOptions(
      sourceOptions(TPSL_SOURCES, 'perp_mark'),
      'perp_mark',
    );
    expect(out.filter((s) => s === 'perp_mark')).toHaveLength(1);
  });
});

/**
 * #225: the hard stop converts to a price on the same basis as the activation
 * value (ROE); the already-crossed check shares its source with the server's
 * `resolveTrailHardStop` (long ≥ current price, short ≤ current price =
 * closes the moment it's placed).
 */
describe('hardStopPriceOf / hardStopCrossed (#225)', () => {
  const SHORT: PositionCtx = { ...LONG, long: false };
  const trail = (hardStopPct?: string) =>
    newRule('sl', 'trailing', {
      pct: '30',
      cb: '3',
      ...(hardStopPct !== undefined ? { hardStopPct } : {}),
    });

  test('ROE → price: long -15% ROE (3x) = 8000 × 0.95; reversed for short', () => {
    expect(hardStopPriceOf(LONG, trail('-15'), 1)).toBe('7600');
    expect(hardStopPriceOf(SHORT, trail('-15'), 1)).toBe('8400');
  });

  test('unfilled / fixed rule: empty string (not set)', () => {
    expect(hardStopPriceOf(LONG, trail(), 1)).toBe('');
    expect(hardStopPriceOf(LONG, trail(''), 1)).toBe('');
    expect(
      hardStopPriceOf(LONG, newRule('sl', 'fixed', { hardStopPct: '-15' }), 1),
    ).toBe('');
  });

  test('crossing: long hard stop ≥ current price, short ≤ current price; not judged without a current price', () => {
    expect(hardStopCrossed(LONG, trail('-15'), 7700)).toBe(false);
    expect(hardStopCrossed(LONG, trail('-15'), 7600)).toBe(true);
    expect(hardStopCrossed(LONG, trail('-15'), 7500)).toBe(true);
    expect(hardStopCrossed(SHORT, trail('-15'), 8300)).toBe(false);
    expect(hardStopCrossed(SHORT, trail('-15'), 8400)).toBe(true);
    expect(hardStopCrossed(LONG, trail('-15'), undefined)).toBe(false);
    expect(hardStopCrossed(LONG, trail(), 7500)).toBe(false);
  });

  test('ruleRefPrice: trailing rules use the mark price only with a mark price source; fixed rules always do', () => {
    const at = (src: 'last' | 'mark' | 'index') =>
      newRule('sl', 'trailing', { src, pct: '30', cb: '3' });
    expect(ruleRefPrice(at('mark'), 8000)).toBe(8000);
    expect(ruleRefPrice(at('last'), 8000)).toBeUndefined();
    expect(ruleRefPrice(at('index'), 8000)).toBeUndefined();
    expect(ruleRefPrice(newRule('sl', 'fixed', { src: 'last' }), 8000)).toBe(
      8000,
    );
    expect(ruleRefPrice(at('mark'), 0)).toBeUndefined();
    expect(ruleRefPrice(at('mark'), undefined)).toBeUndefined();
  });
});
