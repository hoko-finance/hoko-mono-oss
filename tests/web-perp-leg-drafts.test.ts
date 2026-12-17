/**
 * Pure-computation checks for "amend a leg that's already resting"
 * (apps/web/src/lib/perp-leg-drafts.ts) and the patch checks of the in-flight
 * order dialog (position-tpsl-rules' attachedLegPatch / sameAsSeed).
 *
 * These are all the silent rules from the 4c review — "confirm button stuck
 * disabled / amending the wrong track / a wasted exchange call" (#4 / #5 /
 * #15, round two #11) — previously guarded only by human eyes.
 */
import { describe, expect, test } from 'bun:test';
import type {
  ConditionalOrderView,
  PerpPlanOrder,
  PositionTpslLeg,
} from '@hoko/schemas';
import {
  draftOf,
  exchangeLegPatch,
  hardStopPatch,
  legChanged,
  nativeLimitMissing,
  type PerpLegAmendTarget,
  planLegPatch,
  platformLegPatch,
  platformLegQty,
} from '../apps/web/src/lib/perp-leg-drafts';
import {
  attachedLegPatch,
  conditionalExecutionPatch,
  limitAbsBound,
  limitOffsetValid,
  newRule,
  type PositionCtx,
  type PriceGrid,
  sameAsSeed,
} from '../apps/web/src/lib/position-tpsl-rules';

const LONG: PositionCtx = { entry: 8000, lev: 3, qty: 1.2, long: true };
/** A grid with tick 0.1 */
const GRID: PriceGrid = {
  snapPx: (v) => (v.trim() === '' ? 0 : Math.round(Number(v) * 10) / 10),
  priceDp: 1,
};
const snapQty = (v: string) =>
  v.trim() === '' ? 0 : Math.round(Number(v) * 1000) / 1000;

const exchangeLeg = (extra: Partial<PositionTpslLeg> = {}): PositionTpslLeg =>
  ({
    orderId: 'algo-1',
    leg: 'takeProfit',
    triggerPrice: '8800',
    source: 'mark',
    execution: 'market',
    ...extra,
  }) as PositionTpslLeg;
const platformItem = (
  extra: Partial<ConditionalOrderView> = {},
): ConditionalOrderView =>
  ({
    id: 'c-1',
    status: 'active',
    revision: 3,
    quantity: '100',
    baseQty: '1.2',
    trigger: { source: 'mark', price: '8800' },
    ...extra,
  }) as unknown as ConditionalOrderView;
const planOrder = (extra: Partial<PerpPlanOrder> = {}): PerpPlanOrder =>
  ({
    planOrderId: 'p-1',
    triggerPrice: '7600',
    triggerSource: 'last',
    execution: 'limit',
    price: '7590',
    quantity: '0.5',
    ...extra,
  }) as unknown as PerpPlanOrder;

describe('draftOf: leg → draft', () => {
  test('trailing legs on the absolute-offset track seed cbAbs (a 300 USDT callback must not be blocked by <100)', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'takeProfit',
      item: platformItem({
        trailing: { activationPrice: '8800', callbackAbs: '300' },
      } as Partial<ConditionalOrderView>),
    };
    const d = draftOf(t, LONG);
    expect(d.kind).toBe('trailing');
    expect(d.cbAbs).toBe(true);
    expect(d.cb).toBe('300');
    expect(d.pct).toBe('30');
  });
  test('trailing legs on the percentage track carry no cbAbs', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'takeProfit',
      item: platformItem({
        trailing: { activationPrice: '8800', callbackPct: '5' },
      } as Partial<ConditionalOrderView>),
    };
    expect(draftOf(t, LONG).cbAbs).toBeUndefined();
  });
  test('attached ratio legs (no baseQty): size = source order filled size × ratio%, not the whole position (#1045)', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'takeProfit',
      item: platformItem({
        quantity: '50',
        baseQty: undefined,
        sourceFilledQty: '0.002',
      } as Partial<ConditionalOrderView>),
    };
    expect(draftOf(t, LONG).qty).toBe('0.001');
  });
  test('capped at the current position when exceeding it: after TP1 closes half, a 100% stop-loss seeds from the remainder (#1080)', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'stopLoss',
      item: platformItem({
        quantity: '100',
        baseQty: undefined,
        // Opened 2.4; the position now has only LONG.qty = 1.2 left
        sourceFilledQty: '2.4',
      } as Partial<ConditionalOrderView>),
    };
    expect(Number(draftOf(t, LONG).qty)).toBe(LONG.qty);
    // Same for legs with baseQty (manually reduced after attaching)
    const frozen: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'stopLoss',
      item: platformItem({ quantity: '100', baseQty: '5' }),
    };
    expect(Number(draftOf(frozen, LONG).qty)).toBe(LONG.qty);
  });
  test('no cap when position size is unreadable (not capped to 0)', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'takeProfit',
      item: platformItem({
        quantity: '50',
        baseQty: undefined,
        sourceFilledQty: '0.002',
      } as Partial<ConditionalOrderView>),
    };
    expect(draftOf(t, { ...LONG, qty: Number.NaN }).qty).toBe('0.001');
  });
  test('only when no base is readable (source order not claimed back) estimate as current position × ratio%', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'takeProfit',
      item: platformItem({
        quantity: '50',
        baseQty: undefined,
      } as Partial<ConditionalOrderView>),
    };
    expect(Number(draftOf(t, LONG).qty)).toBeCloseTo(LONG.qty / 2);
  });
  test('platform leg size = baseQty × ratio%', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'stopLoss',
      item: platformItem({ quantity: '50' }),
    };
    expect(draftOf(t, LONG).qty).toBe('0.6');
  });
  test('plan order legs: side copied from the caller, not re-derived from the entry price', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'plan',
      leg: 'stopLoss',
      // SL pushed above the entry price (breakeven ratchet) — still an SL
      order: planOrder({ triggerPrice: '8200' }),
    };
    const d = draftOf(t, LONG);
    expect(d.side).toBe('sl');
    expect(d.src).toBe('last');
    expect(d.exec).toBe('limit');
    expect(d.limit).toBe('7590');
  });
});

describe('platformLegQty: what the group already closed is deducted (#1679)', () => {
  // The Bitget demo shape: source 0.02 filled, TP split 50/50 + SL 100%, all
  // frozen on baseQty 0.02 in one group; TP1 closed 0.01
  const G = '00000000-0000-4000-8000-000000000001';
  const leg = (extra: Partial<ConditionalOrderView>) =>
    ({
      quantity: '100',
      baseQty: '0.02',
      groupId: G,
      ...extra,
    }) as ConditionalOrderView;
  test('after TP1 fills, the 100% SL sizes to the remainder, not the frozen base', () => {
    const sl = leg({ groupClosedQty: '0.01' });
    expect(platformLegQty(sl, 0.01)).toBeCloseTo(0.01, 12);
    // Two groups on one position: the position cap alone (0.03) would let
    // it read 0.02
    expect(platformLegQty(sl, 0.03)).toBeCloseTo(0.01, 12);
    // No position at hand (order lists): still the remainder
    expect(platformLegQty(sl, 0)).toBeCloseTo(0.01, 12);
  });
  test('the other stage keeps its own share, capped at what the group has left', () => {
    const tp2 = leg({ quantity: '50', groupClosedQty: '0.01' });
    expect(platformLegQty(tp2, 0.03)).toBeCloseTo(0.01, 12);
    // Group over 100% (60 + 60, #695): the second stage gets what's left
    const second = leg({ quantity: '60', groupClosedQty: '0.012' });
    expect(platformLegQty(second, 0)).toBeCloseTo(0.008, 12);
  });
  test('a partly filled stage deducts its own fills', () => {
    const tp1 = leg({
      quantity: '50',
      closedQty: '0.004',
      groupClosedQty: '0.004',
    });
    expect(platformLegQty(tp1, 0)).toBeCloseTo(0.006, 12);
  });
  test('nothing closed / no group: the old reading (base × ratio, position cap)', () => {
    expect(platformLegQty(leg({}), 0.02)).toBeCloseTo(0.02, 12);
    expect(platformLegQty(leg({ quantity: '50' }), 0.02)).toBeCloseTo(0.01, 12);
    // groupClosedQty without a group isn't a thing; ignored
    expect(
      platformLegQty(leg({ groupId: undefined, groupClosedQty: '0.01' }), 0),
    ).toBeCloseTo(0.02, 12);
    expect(platformLegQty(leg({}), 0.015)).toBeCloseTo(0.015, 12);
  });
  test('a position-estimated base is not deducted again (the position already shrank)', () => {
    const est = leg({ baseQty: undefined, groupClosedQty: '0.01' });
    expect(platformLegQty(est, 0.01)).toBeCloseTo(0.01, 12);
  });
  test('never negative', () => {
    expect(platformLegQty(leg({ groupClosedQty: '0.03' }), 0)).toBe(0);
  });
  test('editor seeding goes through it: the SL seeds the remainder', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'stopLoss',
      item: platformItem({
        baseQty: '0.02',
        groupId: G,
        groupClosedQty: '0.01',
      } as Partial<ConditionalOrderView>),
    };
    expect(Number(draftOf(t, { ...LONG, qty: 0.03 }).qty)).toBe(0.01);
  });
});

describe('legChanged: compares numbers after tick alignment', () => {
  test("exchange legs: '8800.0' vs '8800' is not a change; one tick off is", () => {
    const t: PerpLegAmendTarget = { carrier: 'exchange', leg: exchangeLeg() };
    const d = draftOf(t, LONG);
    expect(
      legChanged(t, { ...d, trigger: '8800.0' }, { ...GRID, snapQty }),
    ).toBe(false);
    expect(
      legChanged(t, { ...d, trigger: '8800.04' }, { ...GRID, snapQty }),
    ).toBe(false);
    expect(
      legChanged(t, { ...d, trigger: '8800.1' }, { ...GRID, snapQty }),
    ).toBe(true);
  });
  /**
   * Plan order legs are the exception (#404): the trigger price is sent as is,
   * not snapped to the nearest tick — the exchange re-derives the direction
   * from "new trigger price vs current price", and nearest snapping could push
   * an SL hugging the current price to the other side. '7600.0' equal in value
   * to the original still isn't a change; finer-than-tick changes are sent as
   * is, leaving snapping and no_changes to the server.
   */
  test("plan order legs: '7600.0' is not a change; changes finer than the tick are sent as is, not snapped", () => {
    const o = planOrder();
    const t: PerpLegAmendTarget = {
      carrier: 'plan',
      leg: 'stopLoss',
      order: o,
    };
    const d = draftOf(t, LONG);
    const g = { ...GRID, snapQty };
    expect(legChanged(t, { ...d, trigger: '7600.0' }, g)).toBe(false);
    expect(planLegPatch(o, { ...d, trigger: '7600.04' }, g)).toEqual({
      triggerPrice: '7600.04',
    });
    // Nearest snapping would print 7599.9, pushing "falls to" to the other
    // side of the current price (say 7599.95)
    expect(planLegPatch(o, { ...d, trigger: '7599.96' }, g)).toEqual({
      triggerPrice: '7599.96',
    });
  });
  test('platform trailing legs: callback compared numerically', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'takeProfit',
      item: platformItem({
        trailing: { activationPrice: '8800', callbackAbs: '300' },
      } as Partial<ConditionalOrderView>),
    };
    const d = draftOf(t, LONG);
    expect(legChanged(t, { ...d, cb: '300.0' }, { ...GRID, snapQty })).toBe(
      false,
    );
    expect(legChanged(t, { ...d, cb: '350' }, { ...GRID, snapQty })).toBe(true);
    expect(legChanged(t, { ...d, cb: '' }, { ...GRID, snapQty })).toBe(false);
  });
  test('plan order legs: any change in size / order price / trigger price counts', () => {
    const t: PerpLegAmendTarget = {
      carrier: 'plan',
      leg: 'stopLoss',
      order: planOrder(),
    };
    const d = draftOf(t, LONG);
    const g = { ...GRID, snapQty };
    expect(legChanged(t, d, g)).toBe(false);
    expect(legChanged(t, { ...d, qty: '0.4' }, g)).toBe(true);
    expect(legChanged(t, { ...d, limit: '7580' }, g)).toBe(true);
    expect(legChanged(t, { ...d, trigger: '7500' }, g)).toBe(true);
  });
});

describe('platform leg execution (market / limit + concession magnitude)', () => {
  const platformFixed = (execution?: ConditionalOrderView['execution']) =>
    ({
      carrier: 'platform',
      leg: 'takeProfit',
      item: platformItem(
        execution ? ({ execution } as Partial<ConditionalOrderView>) : {},
      ),
    }) as PerpLegAmendTarget;
  const g = { ...GRID, snapQty };

  test('drafts seed execution and concession from the facts on the leg (not always market)', () => {
    const d = draftOf(
      platformFixed({ type: 'limit', limitOffsetPct: '5' }),
      LONG,
    );
    expect(d.exec).toBe('limit');
    expect(d.limit).toBe('5');
  });

  test('concession compared numerically, not as strings: 5 vs 5.0 is not a change', () => {
    const t = platformFixed({ type: 'limit', limitOffsetPct: '5' });
    const d = draftOf(t, LONG);
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetPct: '5' },
        { ...d, limit: '5.0' },
      ),
    ).toBeUndefined();
    expect(legChanged(t, { ...d, limit: '5.0' }, g)).toBe(false);
  });

  test('market → limit is a change, and the patch carries no leftover concession', () => {
    const t = platformFixed({ type: 'market' });
    const d = draftOf(t, LONG);
    expect(legChanged(t, { ...d, exec: 'limit' }, g)).toBe(true);
    expect(
      conditionalExecutionPatch(
        { type: 'market' },
        { exec: 'limit', limit: '' },
      ),
    ).toEqual({ type: 'limit' });
  });

  test('limit → market: concession dropped entirely (the backend replaces rather than merges)', () => {
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetPct: '5' },
        { exec: 'market', limit: '5' },
      ),
    ).toEqual({ type: 'market' });
  });

  test('empty concession = no concession; not a change compared with a leg that already has none', () => {
    expect(
      conditionalExecutionPatch(
        { type: 'limit' },
        { exec: 'limit', limit: '' },
      ),
    ).toBeUndefined();
  });

  /**
   * The absolute offset track (`limitOffsetAbs`, in quote currency) used to
   * be locked entirely, because "that form field is labeled %, putting 300
   * USDT in would show 300%, and the patch replaces rather than merges, so
   * submitting it as is would quietly wipe the offset to none". Now that it's
   * open, these three replace that lock: seed value and track together,
   * compare numbers not strings, pick the field by track. Standalone trailing
   * orders use exactly this track.
   */
  test('abs track: value and track are seeded together (seeding only the value would print 300 USDT as 300%)', () => {
    const t = platformFixed({ type: 'limit', limitOffsetAbs: '300' });
    const d = draftOf(t, LONG);
    expect(d.limit).toBe('300');
    expect(d.limitAbs).toBe(true);
    // Untouched → empty patch (echoing it back would needlessly record
    // execution into manualOverrideFields)
    expect(
      conditionalExecutionPatch({ type: 'limit', limitOffsetAbs: '300' }, d),
    ).toBeUndefined();
    expect(legChanged(t, d, g)).toBe(false);
  });

  test('the abs track also compares numbers, not strings: 300 vs 300.0 is not a change', () => {
    const t = platformFixed({ type: 'limit', limitOffsetAbs: '300' });
    const d = draftOf(t, LONG);
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetAbs: '300' },
        { ...d, limit: '300.0' },
      ),
    ).toBeUndefined();
    expect(legChanged(t, { ...d, limit: '300.0' }, g)).toBe(false);
  });

  test('abs track really changed → patch writes back limitOffsetAbs, never switched to pct', () => {
    const t = platformFixed({ type: 'limit', limitOffsetAbs: '300' });
    const d = draftOf(t, LONG);
    const patch = conditionalExecutionPatch(
      { type: 'limit', limitOffsetAbs: '300' },
      { ...d, limit: '250' },
    );
    expect(patch).toEqual({ type: 'limit', limitOffsetAbs: '250' });
    expect(patch).not.toHaveProperty('limitOffsetPct');
    expect(legChanged(t, { ...d, limit: '250' }, g)).toBe(true);
  });

  test('abs track switched to market: concession dropped entirely (the backend replaces rather than merges)', () => {
    const t = platformFixed({ type: 'limit', limitOffsetAbs: '300' });
    const d = draftOf(t, LONG);
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetAbs: '300' },
        { ...d, exec: 'market' },
      ),
    ).toEqual({ type: 'market' });
    expect(legChanged(t, { ...d, exec: 'market' }, g)).toBe(true);
  });

  /**
   * Second gate: when the caller forgets to seed `limitAbs`, **not a single
   * field is sent**.
   *
   * Before the abs track opened, this blocked "abs legs are never amended";
   * with tracks separated that no longer holds, but the reason is the same —
   * writing from the draft would turn the leg's "offset 5 USDT" into "offset
   * 5%", and `5` is perfectly valid on the percent track (`isValidLimitOffset`
   * only requires < 100), so neither the schema nor the server would make a
   * sound. On BTC that's three orders of magnitude, and **silent**.
   */
  test('track mismatch (caller forgot to seed limitAbs) → no field sent at all', () => {
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetAbs: '5' },
        { exec: 'limit', limit: '5' },
      ),
    ).toBeUndefined();
    // Blocked in the other direction too: the leg is on the percent track but
    // the draft claims abs
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetPct: '5' },
        { exec: 'limit', limit: '5', limitAbs: true },
      ),
    ).toBeUndefined();
  });

  test('with matching tracks what should pass still passes: clearing the concession and switching to market are unaffected by this gate', () => {
    // Clearing = no offset (tracks still match), a valid change
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetAbs: '5' },
        { exec: 'limit', limit: '', limitAbs: true },
      ),
    ).toEqual({ type: 'limit' });
    // Switching to market goes through the type branch; the track gate only
    // covers limit → limit
    expect(
      conditionalExecutionPatch(
        { type: 'limit', limitOffsetAbs: '5' },
        { exec: 'market', limit: '5' },
      ),
    ).toEqual({ type: 'market' });
  });

  test('abs leg switching from market back to limit: the other dimension goes from default to a value and must not be judged unchanged', () => {
    // Only comparing both dimensions catches it: comparing limitOffsetPct
    // alone would judge this change no_changes
    expect(
      conditionalExecutionPatch(
        { type: 'market' },
        { exec: 'limit', limit: '300', limitAbs: true },
      ),
    ).toEqual({ type: 'limit', limitOffsetAbs: '300' });
  });

  test('legacy rows without readable execution: the draft is a placeholder market, not a change when compared', () => {
    const t = platformFixed();
    const d = draftOf(t, LONG);
    expect(d.exec).toBe('market');
    expect(legChanged(t, d, g)).toBe(false);
  });

  test('trigger price untouched, only execution changed → confirm button must light up', () => {
    const t = platformFixed({ type: 'market' });
    const d = draftOf(t, LONG);
    expect(legChanged(t, d, g)).toBe(false);
    expect(legChanged(t, { ...d, exec: 'limit', limit: '3' }, g)).toBe(true);
  });
});

describe('platformLegPatch: sends only fields really changed this time', () => {
  /**
   * The pitfall of always sending the trigger price (observed on OKX demo
   * trading): trigger prices engine computes from percentages carry binary
   * float noise; after tick snapping the string changes but the value
   * doesn't, the server compares strings → trigger.price appears in fields out
   * of nowhere → manualOverrideFields records it → re-anchoring that leg's
   * trigger price on fill progress is blocked forever.
   */
  const noisy = platformItem({
    trigger: { source: 'mark', price: '69797.729999999996' },
    execution: { type: 'market' },
  } as Partial<ConditionalOrderView>);
  const target = {
    carrier: 'platform',
    leg: 'stopLoss',
    item: noisy,
  } as PerpLegAmendTarget;
  /**
   * tick 0.01 (OKX's BTC-USDT-PERP is in this tier): the noisy value snaps to
   * something **numerically equal** to the original, so always sending would
   * record a pointless change. The tick 0.1 grid above can't catch this — it
   * really changes the price.
   */
  const G = {
    snapPx: (v: string) =>
      v.trim() === '' ? 0 : Math.round(Number(v) * 100) / 100,
    priceDp: 2,
  };

  test('only execution changed → no triggerPrice in the patch (jitter not normalized along the way)', () => {
    const d = draftOf(target, LONG);
    expect(
      platformLegPatch(noisy, { ...d, exec: 'limit', limit: '0.2' }, G),
    ).toEqual({ execution: { type: 'limit', limitOffsetPct: '0.2' } });
  });

  test('only trigger price changed → no execution in the patch', () => {
    const d = draftOf(target, LONG);
    expect(platformLegPatch(noisy, { ...d, trigger: '69000' }, G)).toEqual({
      triggerPrice: '69000',
    });
  });

  test('both changed → both present', () => {
    const d = draftOf(target, LONG);
    expect(
      platformLegPatch(
        noisy,
        { ...d, trigger: '69000', exec: 'limit', limit: '0.2' },
        G,
      ),
    ).toEqual({
      triggerPrice: '69000',
      execution: { type: 'limit', limitOffsetPct: '0.2' },
    });
  });

  test('nothing changed → empty patch (submission is blocked by changed; here it is truthfully empty)', () => {
    const d = draftOf(target, LONG);
    expect(platformLegPatch(noisy, d, G)).toEqual({});
  });

  test('trailing legs: trailing not sent when the callback is unchanged, execution still sent', () => {
    const trail = platformItem({
      trailing: { activationPrice: '8800', callbackPct: '5' },
      execution: { type: 'market' },
    } as Partial<ConditionalOrderView>);
    const t = {
      carrier: 'platform',
      leg: 'takeProfit',
      item: trail,
    } as PerpLegAmendTarget;
    const d = draftOf(t, LONG);
    expect(
      platformLegPatch(trail, { ...d, exec: 'limit', limit: '1' }, GRID),
    ).toEqual({ execution: { type: 'limit', limitOffsetPct: '1' } });
    expect(platformLegPatch(trail, { ...d, cb: '7' }, G)).toEqual({
      trailing: { callbackPct: '7' },
    });
  });
});

describe('after switching back to market, the concession out-of-range check must relax too', () => {
  /**
   * That field only renders in the limit state (the card's
   * `rule.exec === 'limit' ? <Field/> : null`), yet the old value stays in the
   * draft. Ignoring exec yields "red text pointing at an invisible field,
   * confirm button stuck disabled", and the user's only way out is to switch
   * back to limit, clear it, and switch to market again (ultrareview
   * 2026-09-16). This pins the check itself; both dialogs' gates are written
   * as `exec === 'limit' && !valid(...)`.
   */
  test('an out-of-range concession stays in the draft but already switched back to market → must not be flagged out of range', () => {
    expect(limitOffsetValid({ limit: '200' })).toBe(false);
    const stillBlocking = (exec: 'market' | 'limit', limit: string) =>
      exec === 'limit' && !limitOffsetValid({ limit });
    expect(stillBlocking('limit', '200')).toBe(true);
    expect(stillBlocking('market', '200')).toBe(false);
  });
  test('empty concession is valid (no concession), 99.99 is valid, 100 and up are not', () => {
    expect(limitOffsetValid({ limit: '' })).toBe(true);
    expect(limitOffsetValid({ limit: '99.99' })).toBe(true);
    expect(limitOffsetValid({ limit: '100' })).toBe(false);
  });
  /**
   * Out-of-range on the abs track likewise **fails silently** rather than
   * erroring: `reference price − offset` is always negative, so at trigger
   * time the executor returns the non-retryable invalid_limit_price and the
   * leg is marked failed exactly when it's needed most. The server's
   * planLegAmend rejects it (absDistanceOk); the frontend blocks it first.
   */
  const long = (reference: number) => ({ reference, lineBelow: true });
  const short = (reference: number) => ({ reference, lineBelow: false });
  test('the upper bound of the abs track is the reference price, not 100 (mixing them wrongly blocks "300 USDT concession")', () => {
    const abs = (limit: string) => ({ limit, limitAbs: true });
    expect(limitOffsetValid(abs('300'), long(8800))).toBe(true);
    // The same value on the percent track is blocked by <100 — the two
    // tracks can't share validation
    expect(limitOffsetValid({ limit: '300' }, long(8800))).toBe(false);
    expect(limitOffsetValid(abs('8800'), long(8800))).toBe(false);
    expect(limitOffsetValid(abs('9000'), long(8800))).toBe(false);
    expect(limitOffsetValid(abs('0'), long(8800))).toBe(false);
    expect(limitOffsetValid(abs(''), long(8800))).toBe(true);
  });
  /**
   * #1476: closing a short buys at `reference + offset`, always positive —
   * the server (create and amend) accepts it, so the form must not block it.
   * A non-positive offset is still invalid on either side.
   */
  test('a short concession has no upper bound, but must stay positive (#1476)', () => {
    const abs = (limit: string) => ({ limit, limitAbs: true });
    expect(limitOffsetValid(abs('8800'), short(8800))).toBe(true);
    expect(limitOffsetValid(abs('20000'), short(8800))).toBe(true);
    expect(limitOffsetValid(abs('0'), short(8800))).toBe(false);
    // The percent track keeps its |v| < 100 on both sides
    expect(limitOffsetValid({ limit: '100' }, short(8800))).toBe(false);
  });
  test('no block when the reference price is unavailable (fail-open, same as the server)', () => {
    expect(limitOffsetValid({ limit: '300', limitAbs: true })).toBe(true);
    expect(limitOffsetValid({ limit: '300', limitAbs: true }, long(0))).toBe(
      true,
    );
  });
  test('upper-bound reference price: trailing uses the activation price, fixed legs use the draft trigger price', () => {
    expect(
      limitAbsBound({ kind: 'trailing', trigger: '' }, true, '8800'),
    ).toEqual(long(8800));
    // A fixed leg follows the draft: if the same submission changes the
    // trigger price, the server checks the cap against the changed value
    expect(limitAbsBound({ kind: 'fixed', trigger: '7600' }, true)).toEqual(
      long(7600),
    );
    expect(limitAbsBound({ kind: 'fixed', trigger: '' }, true)).toEqual(
      long(0),
    );
    expect(limitAbsBound({ kind: 'trailing', trigger: '8800' }, true)).toEqual(
      long(0),
    );
    expect(limitAbsBound({ kind: 'fixed', trigger: '7600' }, false)).toEqual(
      short(7600),
    );
  });
});

describe('the comparison baseline must be the one at the moment the form opened (not the polled one)', () => {
  /**
   * The panel polls every 10s, so props refresh while the dialog is open.
   * Using the refreshed values as the baseline, if elsewhere (mobile, another
   * tab) just changed this leg to limit, it would be judged as "the user
   * changed it back to market" — a submission meant to change only the
   * trigger price would **silently overwrite someone else's change**
   * (ultrareview 2026-09-16).
   */
  const seedExec = { type: 'market' } as const;
  const liveExec = { type: 'limit', limitOffsetPct: '5' } as const;
  const untouchedDraft = { exec: 'market' as const, limit: '' };

  test('user touched nothing → compared against the snapshot, empty patch', () => {
    expect(conditionalExecutionPatch(seedExec, untouchedDraft)).toBeUndefined();
  });
  test('comparing against live would conjure a "change back to market" patch (exactly what must be prevented)', () => {
    expect(conditionalExecutionPatch(liveExec, untouchedDraft)).toEqual({
      type: 'market',
    });
  });
  test('user really changed something → patch as usual', () => {
    expect(
      conditionalExecutionPatch(seedExec, { exec: 'limit', limit: '0.3' }),
    ).toEqual({ type: 'limit', limitOffsetPct: '0.3' });
  });
});

describe('changing the trigger price source', () => {
  const g = { ...GRID, snapQty };

  test('exchange legs: changing the source produces a patch, unchanged source does not', () => {
    const leg = exchangeLeg({ source: 'mark' });
    const t: PerpLegAmendTarget = { carrier: 'exchange', leg };
    const d = draftOf(t, LONG);
    expect(exchangeLegPatch(leg, { ...d, src: 'index' }, g)).toEqual({
      triggerSource: 'index',
    });
    expect(exchangeLegPatch(leg, d, g)).toEqual({});
  });

  test('plan order legs: changing source and changing price are independent', () => {
    const o = planOrder({ triggerSource: 'last' });
    const t: PerpLegAmendTarget = {
      carrier: 'plan',
      leg: 'stopLoss',
      order: o,
    };
    const d = draftOf(t, LONG);
    expect(planLegPatch(o, { ...d, src: 'mark' }, g)).toEqual({
      triggerSource: 'mark',
    });
    expect(planLegPatch(o, { ...d, src: 'mark', trigger: '7000' }, g)).toEqual({
      triggerPrice: '7000',
      triggerSource: 'mark',
    });
  });

  /**
   * All three sources of a platform leg are sent: engine's perp branch really
   * resolves a price for last / mark / index (index price was added later —
   * subscribing index-tickers + the monitor's perpIndexPrice; index used to be
   * silently filtered out here precisely because in the spec it was a dead leg
   * that never triggers). This still pins "send only a source that really
   * changed": always sending would make manualOverrideFields record a field it
   * shouldn't, blocking that leg's re-anchoring on fill progress from then on.
   */
  test('platform legs: all three sources sent, nothing when the source is unchanged', () => {
    const item = platformItem({
      trigger: { source: 'mark', price: '8800' },
      execution: { type: 'market' },
    } as Partial<ConditionalOrderView>);
    const t: PerpLegAmendTarget = {
      carrier: 'platform',
      leg: 'takeProfit',
      item,
    };
    const d = draftOf(t, LONG);
    expect(platformLegPatch(item, { ...d, src: 'index' }, g)).toEqual({
      triggerSource: 'index',
    });
    expect(platformLegPatch(item, { ...d, src: 'last' }, g)).toEqual({
      triggerSource: 'last',
    });
    expect(platformLegPatch(item, { ...d, src: 'mark' }, g)).toEqual({});
  });
});

describe('attachedLegPatch: patch on the open order side', () => {
  const seed = { triggerPrice: '8800', source: 'mark' as const };
  const rule = (init: Partial<ReturnType<typeof newRule>> = {}) =>
    newRule('tp', 'fixed', {
      src: 'mark',
      trigger: '8800',
      qty: '1.2',
      exec: 'market',
      ...init,
    });
  test('same as the snapshot → untouched', () => {
    expect(sameAsSeed(rule(), seed, GRID)).toBe(true);
    expect(attachedLegPatch(rule(), seed, GRID)).toBeUndefined();
    expect(
      attachedLegPatch(rule({ trigger: '8800.0' }), seed, GRID),
    ).toBeUndefined();
  });
  test('registered:false legs are not in the snapshot → resubmitting as is still produces a spec (#4)', () => {
    expect(attachedLegPatch(rule(), undefined, GRID)).toEqual({
      triggerPrice: '8800',
      source: 'mark',
      execution: 'market',
    });
  });
  test('rule deleted while in the snapshot → delete; not in the snapshot → untouched', () => {
    expect(attachedLegPatch(undefined, seed, GRID)).toEqual({ remove: true });
    expect(attachedLegPatch(undefined, undefined, GRID)).toBeUndefined();
  });
  test('incomplete → untouched (red text comes from completeness validation)', () => {
    expect(attachedLegPatch(rule({ trigger: '' }), seed, GRID)).toBeUndefined();
  });
  test('limit with an empty order price = at the trigger price (#1628)', () => {
    expect(
      attachedLegPatch(rule({ exec: 'limit', limit: '' }), seed, GRID),
    ).toEqual({
      triggerPrice: '8800',
      source: 'mark',
      execution: 'limit',
      price: '8800',
    });
  });
  test('changed to limit carries the order price; price stringified on the grid', () => {
    expect(
      attachedLegPatch(rule({ exec: 'limit', limit: '8790.04' }), seed, GRID),
    ).toEqual({
      triggerPrice: '8800',
      source: 'mark',
      execution: 'limit',
      price: '8790',
    });
  });
  test('changing the trigger source counts as a change', () => {
    expect(attachedLegPatch(rule({ src: 'last' }), seed, GRID)).toMatchObject({
      source: 'last',
    });
  });
});

describe('native carrier execution (market ↔ limit + absolute order price)', () => {
  /**
   * For exchange legs and plan order legs the limit field holds an **absolute
   * order price**, not an offset (only platform legs use an offset), so these
   * two carriers go through exchangeLegPatch / planLegPatch rather than
   * conditionalExecutionPatch. This group pins the counterparts of #174's five
   * recurrence checks for them.
   */
  const G = {
    snapPx: (v: string) =>
      v.trim() === '' ? 0 : Math.round(Number(v) * 100) / 100,
    snapQty: (v: string) =>
      v.trim() === '' ? 0 : Math.round(Number(v) * 1000) / 1000,
    priceDp: 2,
    qtyDp: 3,
  };
  /**
   * Noisy value: after tick snapping it's **numerically equal** to the
   * original, so always sending would amend the trigger price for nothing
   */
  const noisyLeg = exchangeLeg({ triggerPrice: '69797.729999999996' });
  const noisyTarget: PerpLegAmendTarget = {
    carrier: 'exchange',
    leg: noisyLeg,
  };

  describe('exchangeLegPatch', () => {
    test('only execution changed (market→limit) → no triggerPrice in the patch, order price always included', () => {
      const d = draftOf(noisyTarget, LONG);
      expect(
        exchangeLegPatch(noisyLeg, { ...d, exec: 'limit', limit: '69700' }, G),
      ).toEqual({ execution: 'limit', orderPrice: '69700' });
    });

    test('limit→market: order price dropped entirely (old draft values must not come along)', () => {
      const leg = exchangeLeg({ execution: 'limit', orderPrice: '8790' });
      const t: PerpLegAmendTarget = { carrier: 'exchange', leg };
      const d = draftOf(t, LONG);
      expect(d.exec).toBe('limit');
      expect(exchangeLegPatch(leg, { ...d, exec: 'market' }, G)).toEqual({
        execution: 'market',
      });
    });

    test('only trigger price changed → no execution and no order price in the patch', () => {
      const leg = exchangeLeg({ execution: 'limit', orderPrice: '8790' });
      const t: PerpLegAmendTarget = { carrier: 'exchange', leg };
      const d = draftOf(t, LONG);
      expect(exchangeLegPatch(leg, { ...d, trigger: '8900' }, G)).toEqual({
        triggerPrice: '8900',
      });
    });

    test('order price compared numerically, not as strings: 8790 vs 8790.0 is not a change', () => {
      const leg = exchangeLeg({ execution: 'limit', orderPrice: '8790' });
      const t: PerpLegAmendTarget = { carrier: 'exchange', leg };
      const d = draftOf(t, LONG);
      expect(exchangeLegPatch(leg, { ...d, limit: '8790.0' }, G)).toEqual({});
      expect(legChanged(t, { ...d, limit: '8790.0' }, G)).toBe(false);
      expect(legChanged(t, { ...d, limit: '8780' }, G)).toBe(true);
    });

    test('switching to limit always sends the order price, even if it happens to equal the leftover value on the leg', () => {
      // A market leg carries a leftover orderPrice (read back from the
      // exchange): switching to limit must send that price, or the server
      // gets a "change to limit without a price" request, bound to be rejected
      const leg = exchangeLeg({ execution: 'market', orderPrice: '8790' });
      const d = draftOf({ carrier: 'exchange', leg }, LONG);
      expect(
        exchangeLegPatch(leg, { ...d, exec: 'limit', limit: '8790' }, G),
      ).toEqual({ execution: 'limit', orderPrice: '8790' });
    });

    test('nothing changed → empty patch, confirm button greyed out', () => {
      const leg = exchangeLeg({ execution: 'limit', orderPrice: '8790' });
      const t: PerpLegAmendTarget = { carrier: 'exchange', leg };
      const d = draftOf(t, LONG);
      expect(exchangeLegPatch(leg, d, G)).toEqual({});
      expect(legChanged(t, d, G)).toBe(false);
    });

    test('only execution changed → confirm button must light up (same as "field editable, check not updated" in #174)', () => {
      const t: PerpLegAmendTarget = { carrier: 'exchange', leg: exchangeLeg() };
      const d = draftOf(t, LONG);
      expect(legChanged(t, d, G)).toBe(false);
      expect(legChanged(t, { ...d, exec: 'limit', limit: '8790' }, G)).toBe(
        true,
      );
    });
  });

  describe('planLegPatch', () => {
    test('limit→market: price not sent, execution sent as market', () => {
      const o = planOrder();
      const d = draftOf({ carrier: 'plan', leg: 'stopLoss', order: o }, LONG);
      expect(planLegPatch(o, { ...d, exec: 'market' }, G)).toEqual({
        execution: 'market',
      });
    });

    test('market→limit: execution and price sent together', () => {
      const o = planOrder({ execution: 'market', price: undefined });
      const d = draftOf({ carrier: 'plan', leg: 'stopLoss', order: o }, LONG);
      expect(
        planLegPatch(o, { ...d, exec: 'limit', limit: '7590' }, G),
      ).toEqual({ execution: 'limit', price: '7590' });
    });

    test('only size changed → the patch has only quantity', () => {
      const o = planOrder();
      const d = draftOf({ carrier: 'plan', leg: 'stopLoss', order: o }, LONG);
      expect(planLegPatch(o, { ...d, qty: '0.4' }, G)).toEqual({
        quantity: '0.4',
      });
    });

    test('market plan orders: leftover order price in the draft is not carried along', () => {
      const o = planOrder({ execution: 'market', price: undefined });
      const d = draftOf({ carrier: 'plan', leg: 'stopLoss', order: o }, LONG);
      // The user switched to limit, entered a price, then back to market: the
      // field is hidden but the value is still in the draft
      expect(planLegPatch(o, { ...d, limit: '7590' }, G)).toEqual({});
    });

    test('only execution changed → confirm button lights up', () => {
      const o = planOrder();
      const t: PerpLegAmendTarget = {
        carrier: 'plan',
        leg: 'stopLoss',
        order: o,
      };
      const d = draftOf(t, LONG);
      expect(legChanged(t, d, G)).toBe(false);
      expect(legChanged(t, { ...d, exec: 'market' }, G)).toBe(true);
    });
  });
});

describe('nativeLimitMissing: the submit gate and patch construction must use the same number (review #2)', () => {
  /**
   * A grid with tick 0.00001 (DOGE's tier). The dialog used `pnum(limit) > 0`
   * to judge "filled in?", while the patch used `snapPx(limit) > 0` — they
   * diverge on prices below half a tick: the confirm button is enabled but the
   * patch has no orderPrice, sending a `{execution:'limit'}` the schema is
   * bound to reject.
   */
  const G = {
    snapPx: (v: string) =>
      v.trim() === '' ? 0 : Math.round(Number(v) * 100000) / 100000,
    snapQty: (v: string) => (v.trim() === '' ? 0 : Number(v)),
    priceDp: 5,
    qtyDp: 0,
  };

  test('price smaller than half a tick: judged "not filled", consistent with no orderPrice in the patch', () => {
    expect(G.snapPx('0.000004')).toBe(0);
    expect(nativeLimitMissing({ exec: 'limit', limit: '0.000004' }, G)).toBe(
      true,
    );
    const leg = exchangeLeg({ triggerPrice: '0.2', execution: 'market' });
    const d = draftOf({ carrier: 'exchange', leg }, LONG);
    // The gate says "not filled in", and the patch indeed has no orderPrice —
    // both sides share one check
    expect(
      exchangeLegPatch(leg, { ...d, exec: 'limit', limit: '0.000004' }, G),
    ).toEqual({ execution: 'limit' });
  });

  test('a price that fits: the gate passes and the patch carries orderPrice', () => {
    expect(nativeLimitMissing({ exec: 'limit', limit: '0.19' }, G)).toBe(false);
    const leg = exchangeLeg({ triggerPrice: '0.2', execution: 'market' });
    const d = draftOf({ carrier: 'exchange', leg }, LONG);
    expect(
      exchangeLegPatch(leg, { ...d, exec: 'limit', limit: '0.19' }, G),
    ).toEqual({ execution: 'limit', orderPrice: '0.19' });
  });

  test('not judged in market mode (that cell is hidden); empty counts as not filled', () => {
    expect(nativeLimitMissing({ exec: 'market', limit: '' }, G)).toBe(false);
    expect(nativeLimitMissing({ exec: 'market', limit: '0.000004' }, G)).toBe(
      false,
    );
    expect(nativeLimitMissing({ exec: 'limit', limit: '' }, G)).toBe(true);
  });
});

/**
 * #225: the hard stop line of a platform trailing leg. Converting ROE ↔ price
 * back and forth rounds, so "that field untouched" must be judged by the
 * seeded string, not the converted-back price — otherwise a submission
 * changing only the callback would "change the hard stop" in passing.
 */
describe('hardStopPatch / amend check (#225)', () => {
  const trailItem = (hardStopPrice?: string) =>
    platformItem({
      trigger: { source: 'mark', direction: 'risesTo', price: '8800' },
      trailing: {
        activationPrice: '8800',
        callbackPct: '3',
        ...(hardStopPrice ? { hardStopPrice } : {}),
      },
    } as Partial<ConditionalOrderView>);
  const target = (item: ConditionalOrderView): PerpLegAmendTarget => ({
    carrier: 'platform',
    leg: 'stopLoss',
    item,
  });
  const G = { ...GRID, ctx: LONG };

  test('seeding: the hard stop price on the leg enters the draft on the ROE basis', () => {
    // Long at 8000, 3x: 7654.3 ≈ -12.96% ROE
    const d = draftOf(target(trailItem('7654.3')), LONG);
    expect(d.kind).toBe('trailing');
    expect(d.hardStopPct).toBe('-12.96');
  });

  test('cell untouched → not a change (even if the converted-back price differs by rounding)', () => {
    const item = trailItem('7654.3');
    const d = draftOf(target(item), LONG);
    expect(hardStopPatch(item, d, G)).toBeUndefined();
    expect(legChanged(target(item), d, { ...G, snapQty })).toBe(false);
    // Callback only: the patch must not carry the hard stop along
    const onlyCb = { ...d, cb: '4' };
    expect(platformLegPatch(item, onlyCb, G)).toEqual({
      trailing: { callbackPct: '4' },
    });
  });

  test('changed → price aligned to the grid; cleared → null; originally absent and still empty → untouched', () => {
    const item = trailItem('7654.3');
    const d = draftOf(target(item), LONG);
    // -15% ROE → 8000 × (1 − 0.15/3) = 7600
    expect(hardStopPatch(item, { ...d, hardStopPct: '-15' }, G)).toEqual({
      hardStopPrice: '7600',
    });
    expect(hardStopPatch(item, { ...d, hardStopPct: '' }, G)).toEqual({
      hardStopPrice: null,
    });
    const bare = trailItem();
    expect(hardStopPatch(bare, draftOf(target(bare), LONG), G)).toBeUndefined();
    expect(
      platformLegPatch(
        bare,
        { ...draftOf(target(bare), LONG), hardStopPct: '-15' },
        G,
      ),
    ).toEqual({ trailing: { hardStopPrice: '7600' } });
  });

  test('average price changes while the dialog is open (added to position): the untouched cell is still not a change', () => {
    const item = trailItem('7654.3');
    const d = draftOf(target(item), LONG);
    const moved: PositionCtx = { ...LONG, entry: 8160 };
    const g = { ...GRID, ctx: moved, seedCtx: LONG };
    expect(hardStopPatch(item, d, g)).toBeUndefined();
    expect(legChanged(target(item), d, { ...g, snapQty })).toBe(false);
    // Callback only: must not move the line to the price converted from the
    // new average price
    expect(platformLegPatch(item, { ...d, cb: '4' }, g)).toEqual({
      trailing: { callbackPct: '4' },
    });
    // That field really changed: convert with the live ctx (same basis as the
    // card preview)
    // 8160 × (1 − 0.15/3) = 7752
    expect(hardStopPatch(item, { ...d, hardStopPct: '-15' }, g)).toEqual({
      hardStopPrice: '7752',
    });
  });

  test('entries without ctx (in-group legs): neither the patch nor the change check touches the hard stop', () => {
    const item = trailItem('7654.3');
    const d = { ...draftOf(target(item), LONG), hardStopPct: '-15' };
    expect(platformLegPatch(item, d, GRID)).toEqual({});
    expect(legChanged(target(item), d, { ...GRID, snapQty })).toBe(false);
  });
});
