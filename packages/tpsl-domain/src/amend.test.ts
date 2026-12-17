import { describe, expect, test } from 'bun:test';
import {
  type ConditionalAmendRequest,
  type ConditionalSpec,
  type ConditionalState,
  legActivationPrice,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
} from '@hoko/schemas';
import { planLegAmend, trailingHardStopCrossed } from './amend';

const tpSpec = (over: Partial<Record<string, unknown>> = {}): ConditionalSpec =>
  ({
    kind: 'tp',
    trigger: {
      source: 'premium',
      direction: 'risesTo',
      price: '100',
    },
    execution: { type: 'limit', limitOffsetPct: '0' },
    ratioPct: '100',
    anchorPremium: '50',
    ...over,
  }) as ConditionalSpec;

const plan = (
  patch: Record<string, unknown>,
  opts: {
    spec?: ConditionalSpec;
    state?: ConditionalState;
    laddered?: boolean;
    grouped?: boolean;
    actor?: 'user' | 'system';
    refPrice?: number;
    nowMs?: number;
    expiresAtMs?: number;
    marketType?: 'option' | 'perp';
  } = {},
) =>
  planLegAmend({
    spec: opts.spec ?? tpSpec(),
    state: opts.state ?? {},
    patch: {
      expectedRevision: 0,
      ...patch,
    } as ConditionalAmendRequest,
    laddered: opts.laddered ?? false,
    ...(opts.grouped !== undefined ? { grouped: opts.grouped } : {}),
    actor: opts.actor ?? 'user',
    ...(opts.refPrice !== undefined ? { refPrice: opts.refPrice } : {}),
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    ...(opts.expiresAtMs !== undefined
      ? { expiresAtMs: opts.expiresAtMs }
      : {}),
    ...(opts.marketType !== undefined ? { marketType: opts.marketType } : {}),
  });

describe('changing the trigger price source (#177)', () => {
  const perpLeg = (extra: Record<string, unknown> = {}) =>
    ({
      kind: 'tp',
      trigger: { source: 'mark', direction: 'risesTo', price: '9000' },
      execution: { type: 'market' },
      ratioPct: '100',
      ...extra,
    }) as unknown as ConditionalSpec;

  test('perp leg source change: lands in the spec and is recorded in fields', () => {
    const r = planLegAmend({
      spec: perpLeg(),
      state: {},
      patch: { expectedRevision: 0, triggerSource: 'last' },
      laddered: false,
      actor: 'user',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.fields).toContain('trigger.source');
    expect(
      (r.planned.nextSpec as { trigger?: { source?: string } }).trigger?.source,
    ).toBe('last');
  });

  test('same as the current value → no_changes (no wasted manualOverrideFields entry)', () => {
    const r = planLegAmend({
      spec: perpLeg(),
      state: {},
      patch: { expectedRevision: 0, triggerSource: 'mark' },
      laddered: false,
      actor: 'user',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('no_changes');
  });

  /**
   * Option leg sources aren't prices of the same instrument (a 0.05
   * premium vs BTC spot at 90k); switching source must also change the price
   * = a different leg, so use rebind.
   */
  test('option leg (premium source) rejects a source change', () => {
    const r = planLegAmend({
      spec: perpLeg({
        trigger: { source: 'premium', direction: 'risesTo', price: '0.05' },
      }),
      state: {},
      patch: { expectedRevision: 0, triggerSource: 'last' },
      laddered: false,
      actor: 'user',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('field_not_amendable');
  });

  /**
   * Activated trailing: the extreme is a fact collected on the **old
   * source**; after switching, the callback would compute "old source's
   * extreme" minus "new source's current price", silently shifting the
   * trigger while the parameters look normal.
   */
  test('activated trailing leg rejects a source change', () => {
    const r = planLegAmend({
      spec: perpLeg({
        trailing: { activationPrice: '9000', callbackPct: '1' },
      }),
      state: { trailingActivated: true, trailingExtreme: '9500' },
      patch: { expectedRevision: 0, triggerSource: 'last' },
      laddered: false,
      actor: 'user',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('trailing_activated');
  });

  test('unactivated trailing leg can change source', () => {
    const r = planLegAmend({
      spec: perpLeg({
        trailing: { activationPrice: '9000', callbackPct: '1' },
      }),
      state: {},
      patch: { expectedRevision: 0, triggerSource: 'last' },
      laddered: false,
      actor: 'user',
    });
    expect(r.ok).toBe(true);
  });
});

describe('planLegAmend: what may be amended', () => {
  test('amending the trigger price: records the field path and adds it to manualOverrideFields', () => {
    const r = plan({ triggerPrice: '120' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.fields).toContain('trigger.price');
    expect(r.planned.nextState.manualOverrideFields).toContain('trigger.price');
  });

  test('system re-anchoring does not write manualOverrideFields (that marks user edits)', () => {
    const r = plan({ triggerPrice: '120' }, { actor: 'system' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.nextState.manualOverrideFields).toBeUndefined();
  });

  test('legs in a staged group cannot amend ratioPct (a single-row CAS cannot keep a cross-row invariant)', () => {
    const r = plan({ ratioPct: '50' }, { laddered: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('field_not_amendable');
  });

  test('a single leg can amend ratioPct', () => {
    expect(plan({ ratioPct: '50' }).ok).toBe(true);
  });

  test('amending the activation price of an activated trailing leg → rejected', () => {
    const spec = tpSpec({
      trailing: { activationPrice: '100', callbackPct: '5' },
    });
    const r = plan(
      { trailing: { activationPrice: '110' } },
      { spec, state: { trailingActivated: true, trailingExtreme: '130' } },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('trailing_activated');
  });

  test('an activated trailing leg can still amend the callback pct, and the extreme is kept (a market fact)', () => {
    const spec = tpSpec({
      trailing: { activationPrice: '100', callbackPct: '5' },
    });
    const r = plan(
      { trailing: { callbackPct: '8' } },
      { spec, state: { trailingActivated: true, trailingExtreme: '130' } },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.nextState.trailingExtreme).toBe('130');
  });

  /**
   * #1487, the behaviour change: the floor is engine-owned and survives the
   * amend. A long SL moved **below** its breakeven floor keeps exiting at the
   * floor (pre-#1487 the user's price overwrote the ratcheted one); moved
   * above it, the user's tighter line wins.
   */
  test('new-shape breakeven SL: a user price edit writes only spec.trigger.price; the floor stays and wins on its side', () => {
    const slLong = tpSpec({
      kind: 'sl',
      positionSide: 'long',
      trigger: { source: 'mark', direction: 'fallsTo', price: '95' },
    });
    const state = { breakevenApplied: true, breakevenFloor: '100.12' };
    const below = plan({ triggerPrice: '90' }, { spec: slLong, state });
    expect(below.ok).toBe(true);
    if (!below.ok) return;
    expect(below.planned.nextState.breakevenFloor).toBe('100.12');
    expect(below.planned.nextState.breakevenApplied).toBe(true);
    expect(below.planned.fields).toEqual(['trigger.price']);
    expect(
      (below.planned.nextSpec as { trigger?: { price?: string } }).trigger
        ?.price,
    ).toBe('90');
    expect(
      legEffectiveTriggerPrice(below.planned.nextSpec, below.planned.nextState),
    ).toBe('100.12');
    const above = plan({ triggerPrice: '101' }, { spec: slLong, state });
    expect(above.ok).toBe(true);
    if (!above.ok) return;
    expect(
      legEffectiveTriggerPrice(above.planned.nextSpec, above.planned.nextState),
    ).toBe('101');
  });

  test('new-shape breakeven SL on a short: the floor is the lower line, a user price above it is held at the floor', () => {
    const slShort = tpSpec({
      kind: 'sl',
      positionSide: 'short',
      trigger: { source: 'mark', direction: 'risesTo', price: '105' },
    });
    const state = { breakevenApplied: true, breakevenFloor: '99.88' };
    const r = plan({ triggerPrice: '108' }, { spec: slShort, state });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.nextState.breakevenFloor).toBe('99.88');
    expect(
      legEffectiveTriggerPrice(r.planned.nextSpec, r.planned.nextState),
    ).toBe('99.88');
  });

  test('nothing changed → no_changes (no empty history entry)', () => {
    expect(plan({ triggerPrice: '100' }).ok).toBe(false);
  });

  test('timed_close accepts only triggerAt', () => {
    const spec = { kind: 'timed_close' } as ConditionalSpec;
    const ok = plan({ triggerAt: 2_000 }, { spec, nowMs: 1_000 });
    expect(ok.ok).toBe(true);
    expect(plan({ triggerPrice: '1' }, { spec, nowMs: 1_000 }).ok).toBe(false);
    // Another kind's field next to a valid triggerAt is refused, not ignored
    const mixed = plan(
      { triggerAt: 2_000, order: { quantity: '2' } },
      { spec, nowMs: 1_000 },
    );
    expect(mixed.ok ? 'ok' : mixed.error).toBe('field_not_amendable');
  });

  test('tp/sl legs cannot amend triggerAt (a timed-close field)', () => {
    expect(plan({ triggerAt: 1 }).ok).toBe(false);
  });

  test('tp/sl legs cannot amend entry order fields', () => {
    const r = plan({ order: { quantity: '2' } });
    expect(r.ok ? 'ok' : r.error).toBe('field_not_amendable');
  });
});

/**
 * #1454: timed close time must stay in (now, contract expiry] — the same
 * window creation enforces. A past time fires on the next sweep; one after
 * expiry never fires.
 */
describe('timed_close amend window (#1454)', () => {
  const spec = { kind: 'timed_close' } as ConditionalSpec;
  const err = (r: ReturnType<typeof plan>) => (r.ok ? 'ok' : r.error);

  test('past or present → close_at_in_past', () => {
    expect(err(plan({ triggerAt: 999 }, { spec, nowMs: 1_000 }))).toBe(
      'close_at_in_past',
    );
    expect(err(plan({ triggerAt: 1_000 }, { spec, nowMs: 1_000 }))).toBe(
      'close_at_in_past',
    );
  });

  test('after expiry → close_at_after_expiry; exactly at expiry is allowed', () => {
    const opts = { spec, nowMs: 1_000, expiresAtMs: 5_000 };
    expect(err(plan({ triggerAt: 5_001 }, opts))).toBe('close_at_after_expiry');
    const atExpiry = plan({ triggerAt: 5_000 }, opts);
    expect(atExpiry.ok).toBe(true);
    if (!atExpiry.ok) return;
    expect(atExpiry.planned.triggerAt?.getTime()).toBe(5_000);
  });

  test('no expiry known → only the past bound applies', () => {
    expect(err(plan({ triggerAt: 9e12 }, { spec, nowMs: 1_000 }))).toBe('ok');
  });
});

/**
 * #1454: entry triggers become amendable (trigger price / order price /
 * quantity). The direction is re-derived from the current reference price,
 * like creation; no reference price means no amend.
 */
describe('entry trigger amend (#1454)', () => {
  const entrySpec = (
    order: Record<string, unknown> = {},
    trigger: Record<string, unknown> = {},
  ) =>
    ({
      kind: 'entry',
      trigger: {
        source: 'spot',
        direction: 'risesTo',
        price: '100000',
        refPrice: '95000',
        ...trigger,
      },
      order: {
        underlying: 'BTC',
        settle: 'USDT',
        expiryTs: 1_900_000_000_000,
        symbol: 'BTC-USD-261225-100000-C',
        priceOption: 'ask',
        quantity: '1',
        execution: 'limit',
        ...order,
      },
    }) as unknown as ConditionalSpec;
  const err = (r: ReturnType<typeof plan>) => (r.ok ? 'ok' : r.error);
  const entryOf = (r: ReturnType<typeof plan>) => {
    if (!r.ok) throw new Error(r.error);
    const n = r.planned.nextSpec;
    if (n.kind !== 'entry') throw new Error('bad kind');
    return { spec: n, fields: r.planned.fields };
  };

  test('raising the breakout level keeps risesTo and records the new reference', () => {
    const { spec, fields } = entryOf(
      plan({ triggerPrice: '102000' }, { spec: entrySpec(), refPrice: 96000 }),
    );
    expect(spec.trigger).toEqual({
      source: 'spot',
      direction: 'risesTo',
      price: '102000',
      refPrice: '96000',
    });
    expect(fields).toEqual(['trigger.price']);
  });

  test('moving the level below the market turns it into a pullback (fallsTo)', () => {
    // Keeping risesTo here would fire on the next sweep (96000 >= 90000)
    const { spec, fields } = entryOf(
      plan({ triggerPrice: '90000' }, { spec: entrySpec(), refPrice: 96000 }),
    );
    expect(spec.trigger.direction).toBe('fallsTo');
    expect(fields).toEqual(['trigger.price', 'trigger.direction']);
  });

  test('no reference price → trigger_reference_unavailable (never guess the side)', () => {
    expect(err(plan({ triggerPrice: '90000' }, { spec: entrySpec() }))).toBe(
      'trigger_reference_unavailable',
    );
  });

  test('same trigger price needs no reference and is no_changes', () => {
    expect(err(plan({ triggerPrice: '100000.0' }, { spec: entrySpec() }))).toBe(
      'no_changes',
    );
  });

  test('quantity and price mode change; the trigger is untouched', () => {
    const { spec, fields } = entryOf(
      plan(
        { order: { quantity: '3', priceOption: 'mark' } },
        { spec: entrySpec() },
      ),
    );
    expect(spec.order.quantity).toBe('3');
    expect(spec.order.priceOption).toBe('mark');
    expect(spec.trigger.price).toBe('100000');
    expect(fields).toEqual(['order.priceOption', 'order.quantity']);
  });

  test('switching to custom needs a price; with one it is stored', () => {
    expect(
      err(plan({ order: { priceOption: 'custom' } }, { spec: entrySpec() })),
    ).toBe('custom_price_required');
    const { spec } = entryOf(
      plan(
        { order: { priceOption: 'custom', customPrice: '0.05' } },
        { spec: entrySpec() },
      ),
    );
    expect(spec.order.priceOption).toBe('custom');
    expect(spec.order.customPrice).toBe('0.05');
  });

  test('leaving custom drops the stale custom price', () => {
    const { spec, fields } = entryOf(
      plan(
        { order: { priceOption: 'bid' } },
        {
          spec: entrySpec({ priceOption: 'custom', customPrice: '0.05' }),
        },
      ),
    );
    expect(spec.order.priceOption).toBe('bid');
    expect('customPrice' in spec.order).toBe(false);
    expect(fields).toEqual(['order.priceOption', 'order.customPrice']);
  });

  test('a custom price on a non-custom mode is refused (the executor would ignore it)', () => {
    expect(
      err(plan({ order: { customPrice: '0.05' } }, { spec: entrySpec() })),
    ).toBe('field_not_amendable');
  });

  test('market-execution snapshots have no price to change', () => {
    const spec = entrySpec({
      execution: 'taker_limit',
      priceOption: undefined,
    });
    expect(err(plan({ order: { priceOption: 'bid' } }, { spec }))).toBe(
      'field_not_amendable',
    );
    // Quantity is still fine there
    expect(err(plan({ order: { quantity: '2' } }, { spec }))).toBe('ok');
  });

  test('source / direction / execution / ratio / triggerAt are not entry fields', () => {
    for (const patch of [
      { triggerSource: 'mark' },
      { direction: 'fallsTo' },
      { execution: { type: 'market' } },
      { ratioPct: '50' },
      { triggerAt: 9e12 },
    ]) {
      expect(err(plan(patch, { spec: entrySpec(), refPrice: 96000 }))).toBe(
        'field_not_amendable',
      );
    }
  });

  test('does not mark manualOverrideFields (entries are never re-anchored)', () => {
    const r = plan({ order: { quantity: '2' } }, { spec: entrySpec() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.nextState.manualOverrideFields).toBeUndefined();
  });
});

/**
 * Audit R14: limitOffsetAbs must take part in the execution-change check +
 * amend tightens callback magnitudes
 */
describe('planLegAmend: limitOffsetAbs and callback pct (audit R14)', () => {
  test('amending only limitOffsetAbs is a valid change, no longer misreported as no_changes', () => {
    const r = plan(
      { execution: { type: 'limit', limitOffsetAbs: '5' } },
      { spec: tpSpec({ execution: { type: 'limit', limitOffsetAbs: '3' } }) },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.fields).toContain('execution');
    const next = r.planned.nextSpec;
    if (next.kind !== 'tp' && next.kind !== 'sl') throw new Error('bad kind');
    expect(next.execution.limitOffsetAbs).toBe('5');
  });

  test('abs equal to the current value is still no_changes (no wasted manualOverrideFields entry)', () => {
    const r = plan(
      { execution: { type: 'limit', limitOffsetAbs: '3' } },
      { spec: tpSpec({ execution: { type: 'limit', limitOffsetAbs: '3' } }) },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('no_changes');
  });

  test('amend callbackPct ≥100 rejected (invalid_callback): creation clamps it, amend must not be a backdoor', () => {
    const r = plan(
      { trailing: { callbackPct: '150' } },
      {
        spec: tpSpec({
          trailing: { activationPrice: '120', callbackPct: '3' },
        }),
      },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('invalid_callback');
  });
});

/**
 * #1515: an absolute limit concession is perp-only. The engine's option close
 * prices by percent and ignores `limitOffsetAbs`, so the single-leg PATCH
 * (whose `conditionalExecution` is shared with perps) must not store one on
 * an option leg — it would show on the panel and do nothing at trigger.
 */
describe('planLegAmend: limitOffsetAbs is refused on option legs (#1515)', () => {
  test('option leg: an abs concession → field_not_amendable, whatever else the patch carries', () => {
    for (const patch of [
      { execution: { type: 'limit', limitOffsetAbs: '0.001' } },
      {
        triggerPrice: '120',
        execution: { type: 'limit', limitOffsetAbs: '0.001' },
      },
    ]) {
      const r = plan(patch, { marketType: 'option' });
      expect(r.ok === false && r.error).toBe('field_not_amendable');
    }
  });

  test('option leg: the percent track still amends', () => {
    const r = plan(
      { execution: { type: 'limit', limitOffsetPct: '2' } },
      { marketType: 'option' },
    );
    expect(r.ok).toBe(true);
    expect(r.ok && r.planned.fields).toEqual(['execution']);
  });

  test('perp leg: the abs track is unaffected', () => {
    const r = plan(
      { execution: { type: 'limit', limitOffsetAbs: '5' } },
      {
        marketType: 'perp',
        spec: tpSpec({
          kind: 'sl',
          positionSide: 'long',
          trigger: { source: 'mark', direction: 'fallsTo', price: '95' },
          execution: { type: 'limit', limitOffsetAbs: '3' },
        }),
      },
    );
    expect(r.ok).toBe(true);
    expect(r.ok && r.planned.fields).toEqual(['execution']);
  });
});

/**
 * Audit H2/M3 (2026-09-02): conditional-order PATCH previously neither
 * checked the trigger price's position relative to the current price nor
 * prevented freely changing the trigger direction. Both turn "just change
 * the price" into "close immediately" or "the stop only fires on rebounds
 * from now on", while the response is always 200.
 */
describe('planLegAmend: trigger price direction (audit H2/M3)', () => {
  const slSpec = (over: Record<string, unknown> = {}): ConditionalSpec =>
    ({
      kind: 'sl',
      positionSide: 'long',
      trigger: { source: 'mark', direction: 'fallsTo', price: '95' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '100',
      ...over,
    }) as ConditionalSpec;

  test('long SL moved above the current price → trigger_price_crossed (once persisted it would close on the next pass)', () => {
    const r = plan({ triggerPrice: '105' }, { spec: slSpec(), refPrice: 100 });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('trigger_price_crossed');
  });

  test('moved below the current price passes as usual', () => {
    const r = plan({ triggerPrice: '90' }, { spec: slSpec(), refPrice: 100 });
    expect(r.ok).toBe(true);
  });

  test('no current price given, no check (unreadable market data must not also close the price-edit entry point)', () => {
    expect(plan({ triggerPrice: '105' }, { spec: slSpec() }).ok).toBe(true);
  });

  test('trailing legs are not checked: their trigger is the activation price, crossing it only starts tracking', () => {
    const r = plan(
      { triggerPrice: '105' },
      {
        spec: slSpec({
          trailing: { callbackPct: '1', activationPrice: '104' },
        }),
        refPrice: 100,
      },
    );
    expect(r.ok).toBe(true);
  });

  test('system re-anchoring is not blocked by the current price (recomputed from the new fill price, the line sits near the current price anyway)', () => {
    const r = plan(
      { triggerPrice: '105' },
      { spec: slSpec(), refPrice: 100, actor: 'system' },
    );
    expect(r.ok).toBe(true);
  });

  test('perp legs cannot change trigger direction: it is fully determined by (positionSide, kind)', () => {
    const r = plan({ direction: 'risesTo' }, { spec: slSpec() });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('field_not_amendable');
  });

  test('option legs (no positionSide) cannot flip direction either: flipped, the leg would trigger as soon as placed', () => {
    const r = plan({ direction: 'fallsTo' });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('field_not_amendable');
  });

  test('option legs sending back the current direction is not a change (the frontend echoes the whole trigger)', () => {
    const r = plan({ direction: 'risesTo', triggerPrice: '0.06' });
    expect(r.ok).toBe(true);
    expect(r.ok && r.planned.fields).toEqual(['trigger.price']);
  });
});

/**
 * Audit M1/M3/M4 (2026-09-02): no upper bound on absolute magnitudes +
 * activation price out of sync with trigger.price.
 */
describe('planLegAmend: absolute distance upper bound tracks the activation price (audit M1/M3)', () => {
  const trailSpec = (over: Record<string, unknown> = {}): ConditionalSpec =>
    ({
      kind: 'sl',
      positionSide: 'long',
      trigger: { source: 'mark', direction: 'risesTo' },
      trailing: { activationPrice: '0.2', callbackPct: '2' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '0.2',
      ...over,
    }) as ConditionalSpec;

  test('callbackAbs ≥ activation price → invalid_callback (1.00 entered on DOGE at 0.2)', () => {
    const r = plan(
      { trailing: { callbackAbs: '1.00' } },
      { spec: trailSpec({ trailing: { activationPrice: '0.2' } }) },
    );
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('invalid_callback');
  });

  /**
   * #1476: a short's retrace line is extreme + distance — never ≤ 0. Create
   * accepts such a leg, so amend must too; the old both-sides bound left a
   * short leg created with a large callback un-amendable forever.
   */
  test('short leg: callbackAbs ≥ activation price is accepted (same verdict as create)', () => {
    const r = plan(
      { trailing: { callbackAbs: '1.00' } },
      {
        spec: trailSpec({
          positionSide: 'short',
          trigger: { source: 'mark', direction: 'fallsTo', price: '0.2' },
          trailing: { activationPrice: '0.2' },
        }),
      },
    );
    expect(r.ok).toBe(true);
    expect(r.ok && r.planned.fields).toContain('trailing.callbackAbs');
  });

  test('short leg: limitOffsetAbs ≥ reference price is accepted (closing buys at trigger + offset)', () => {
    const r = plan(
      { execution: { type: 'limit', limitOffsetAbs: '1.00' } },
      {
        spec: trailSpec({
          positionSide: 'short',
          trigger: { source: 'mark', direction: 'fallsTo', price: '0.2' },
        }),
      },
    );
    expect(r.ok).toBe(true);
  });

  test('option leg (no positionSide): limitOffsetAbs ≥ reference price is still rejected (an option exit always sells)', () => {
    const r = plan(
      { execution: { type: 'limit', limitOffsetAbs: '1.00' } },
      {
        spec: trailSpec({
          positionSide: undefined,
          trigger: { source: 'premium', direction: 'fallsTo', price: '0.2' },
        }),
      },
    );
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('invalid_callback');
  });

  test('callbackAbs below the activation price passes as usual', () => {
    const r = plan(
      { trailing: { callbackAbs: '0.01' } },
      { spec: trailSpec({ trailing: { activationPrice: '0.2' } }) },
    );
    expect(r.ok).toBe(true);
  });

  test('limitOffsetAbs ≥ reference price is rejected too (otherwise the order price goes negative → leg written failed)', () => {
    const r = plan(
      { execution: { type: 'limit', limitOffsetAbs: '1.00' } },
      { spec: trailSpec() },
    );
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('invalid_callback');
  });

  /**
   * #1487 overturns audit M3's "write both places": the activation price is
   * stored once, in trailing.activationPrice.
   */
  test('amending the activation price writes only trailing.activationPrice, never a trigger.price copy', () => {
    const r = plan(
      { trailing: { activationPrice: '0.3' } },
      { spec: trailSpec() },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const next = r.planned.nextSpec as {
      trigger?: { price?: string; source?: string; direction?: string };
      trailing?: { activationPrice?: string };
    };
    expect(next.trailing?.activationPrice).toBe('0.3');
    expect(next.trigger?.price).toBeUndefined();
    // source / direction stay: the trigger object still carries them
    expect(next.trigger?.source).toBe('mark');
    expect(next.trigger?.direction).toBe('risesTo');
    expect(r.planned.fields).toEqual(['trailing.activationPrice']);
  });

  test('new-shape trailing leg (no trigger.price): activation amend and callback amend both work', () => {
    const spec = trailSpec({
      trigger: { source: 'mark', direction: 'risesTo' },
    });
    const act = plan({ triggerPrice: '0.25' }, { spec });
    expect(act.ok).toBe(true);
    if (!act.ok) return;
    expect(legActivationPrice(act.planned.nextSpec as never)).toBe('0.25');
    expect(
      (act.planned.nextSpec as { trigger?: { price?: string } }).trigger?.price,
    ).toBeUndefined();
    // Same activation price = nothing to change
    expect(plan({ triggerPrice: '0.2' }, { spec }).ok).toBe(false);
    const cb = plan({ trailing: { callbackPct: '3' } }, { spec });
    expect(cb.ok).toBe(true);
  });

  /**
   * The upper bound must be checked against the reference price **after**
   * the patch lands: the execution block used to precede the trailing block,
   * so in one PATCH that changes activation and sets abs, abs was checked
   * against the old activation price.
   */
  test('same PATCH lowers the activation price + sets limitOffsetAbs: bound checked against the new activation price (what the old one allowed is rejected)', () => {
    const r = plan(
      {
        trailing: { activationPrice: '0.1' },
        execution: { type: 'limit', limitOffsetAbs: '0.15' },
      },
      // Old activation 0.2: 0.15 < 0.2 used to pass; persisted, 0.1 − 0.15 < 0
      { spec: trailSpec() },
    );
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('invalid_callback');
  });

  test('same PATCH raises the activation price + sets limitOffsetAbs: allowed against the new activation price (the old one would wrongly reject)', () => {
    const r = plan(
      {
        trailing: { activationPrice: '0.5' },
        execution: { type: 'limit', limitOffsetAbs: '0.3' },
      },
      { spec: trailSpec() },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.fields).toEqual(
      expect.arrayContaining(['trailing.activationPrice', 'execution']),
    );
    const next = r.planned.nextSpec as {
      execution: { limitOffsetAbs?: string };
    };
    expect(next.execution.limitOffsetAbs).toBe('0.3');
  });
});

/**
 * Switching trigger price source (enabled by #177, index added by #182).
 *
 * This group pins **the criterion using the source family** itself: source
 * switching applies only to perp legs, and hard-coding "which are perp
 * sources" here would rot along with the source set — when #182 enabled
 * index price, the hard-coded `!== 'last' && !== 'mark'` meant a leg
 * switched to index could never switch back (the frontend dropdown still
 * offered three options, saving always returned field_not_amendable), and
 * legs built from index templates couldn't change at all.
 */
describe('planLegAmend: changing the trigger price source', () => {
  const perpSpec = (source: string): ConditionalSpec =>
    ({
      kind: 'sl',
      positionSide: 'long',
      trigger: { source, direction: 'fallsTo', price: '95' },
      execution: { type: 'market' },
      ratioPct: '100',
    }) as ConditionalSpec;

  test.each([
    ['last', 'mark'],
    ['mark', 'index'],
    ['index', 'mark'],
    ['index', 'last'],
  ])('switching among the three perp sources: %s → %s', (from, to) => {
    const r = plan({ triggerSource: to }, { spec: perpSpec(from) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.fields).toContain('trigger.source');
    expect(
      (r.planned.nextSpec as { trigger?: { source?: string } }).trigger?.source,
    ).toBe(to);
  });

  /**
   * Equal to the current value isn't a change: a patch with no field change
   * at all → `no_changes` (rather than "accepted but nothing changed"). The
   * frontend's platformLegPatch is the first line (doesn't send if
   * unchanged), this is the second — only with both is there no empty
   * submission that bumps revision and records in `manualOverrideFields` a
   * field the user never touched.
   */
  test('switching to the same source → no_changes (no revision bump, manualOverrideFields untouched)', () => {
    const r = plan({ triggerSource: 'index' }, { spec: perpSpec('index') });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('no_changes');
  });

  /**
   * Option leg sources aren't prices of the same instrument (a 0.05 premium
   * vs BTC spot at 90k); switching source must also change the price = a
   * different leg, so use rebind. The same goes for perp legs with a
   * cross-contract source (`perp`).
   */
  test.each(['premium', 'underlying', 'spot', 'perp'])(
    'legs on non-perp sources cannot change source: %s',
    (source) => {
      const r = plan({ triggerSource: 'mark' }, { spec: perpSpec(source) });
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.error).toBe('field_not_amendable');
    },
  );
});

describe('2026-09-25 review item 3: trailing leg price edits and option leg absolute', () => {
  test('new-shape trailing leg amends triggerPrice: breakevenFloor untouched', () => {
    const r = plan(
      { triggerPrice: '110' },
      {
        spec: tpSpec({
          kind: 'sl',
          positionSide: 'long',
          trigger: { source: 'mark', direction: 'risesTo' },
          trailing: { activationPrice: '100', callbackPct: '5' },
        }),
        state: { breakevenFloor: '95', breakevenApplied: true },
      },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.planned.nextState.breakevenFloor).toBe('95');
    expect(r.planned.fields).toEqual(['trailing.activationPrice']);
    const next = r.planned.nextSpec as {
      trigger?: { price?: string };
      trailing?: { activationPrice: string };
    };
    // #1487: stored once, never copied into trigger.price
    expect(next.trigger?.price).toBeUndefined();
    expect(next.trailing?.activationPrice).toBe('110');
    expect(legBreakevenFloor(r.planned.nextState)).toBe('95');
  });

  test('activated trailing leg amends triggerPrice → trailing_activated', () => {
    const r = plan(
      { triggerPrice: '110' },
      {
        spec: tpSpec({
          trailing: { activationPrice: '100', callbackPct: '5' },
        }),
        state: { trailingActivated: true, trailingExtreme: '120' },
      },
    );
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toBe('trailing_activated');
  });

  test('user price edits on option legs mark absolute; perp legs do not', () => {
    const opt = plan({ triggerPrice: '0.06' });
    expect(opt.ok).toBe(true);
    expect(
      opt.ok &&
        (opt.planned.nextSpec as { trigger?: { absolute?: true } }).trigger
          ?.absolute,
    ).toBe(true);
    const perp = plan(
      { triggerPrice: '105' },
      {
        spec: tpSpec({
          kind: 'sl',
          positionSide: 'long',
          trigger: { source: 'mark', direction: 'fallsTo', price: '95' },
        }),
      },
    );
    expect(perp.ok).toBe(true);
    expect(
      perp.ok &&
        (perp.planned.nextSpec as { trigger?: { absolute?: true } }).trigger
          ?.absolute,
    ).toBeUndefined();
  });
});

/**
 * #225: hard-stop line on trailing legs. Only for standalone perp trailing
 * legs; editable even when activated; null = remove; user edits are
 * re-checked against the current price for crossing (it's in effect both
 * before and after activation, so the wrong side means an immediate close).
 */
describe('planLegAmend: hard stop line (#225)', () => {
  const trailLeg = (
    positionSide: 'long' | 'short' = 'long',
    trailing: Record<string, string> = {},
  ) =>
    tpSpec({
      kind: 'sl',
      positionSide,
      trigger: {
        source: 'mark',
        direction: positionSide === 'long' ? 'risesTo' : 'fallsTo',
        price: positionSide === 'long' ? '110' : '90',
      },
      trailing: {
        activationPrice: positionSide === 'long' ? '110' : '90',
        callbackPct: '3',
        ...trailing,
      },
    });
  const nextTrailing = (r: ReturnType<typeof plan>) =>
    r.ok
      ? (r.planned.nextSpec as { trailing?: Record<string, string> }).trailing
      : undefined;

  test('setting it: written into spec.trailing, recorded in fields and manualOverrideFields, breakeven floor untouched', () => {
    const r = plan(
      { trailing: { hardStopPrice: '95' } },
      {
        spec: trailLeg(),
        state: { breakevenFloor: '101', breakevenApplied: true },
        refPrice: 100,
      },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(nextTrailing(r)?.hardStopPrice).toBe('95');
    expect(nextTrailing(r)?.activationPrice).toBe('110');
    expect(r.planned.fields).toEqual(['trailing.hardStopPrice']);
    expect(r.planned.nextState.manualOverrideFields).toContain(
      'trailing.hardStopPrice',
    );
    expect(r.planned.nextState.breakevenFloor).toBe('101');
  });

  test('null = remove; no_changes when there was none', () => {
    const r = plan(
      { trailing: { hardStopPrice: null } },
      { spec: trailLeg('long', { hardStopPrice: '95' }) },
    );
    expect(r.ok).toBe(true);
    expect(r.ok && 'hardStopPrice' in (nextTrailing(r) ?? {})).toBe(false);
    const none = plan(
      { trailing: { hardStopPrice: null } },
      { spec: trailLeg() },
    );
    expect(none.ok === false && none.error).toBe('no_changes');
  });

  test('amendable even when activated (unlike the activation price, it does not take part in extreme tracking)', () => {
    const r = plan(
      { trailing: { hardStopPrice: '95' } },
      {
        spec: trailLeg(),
        state: { trailingActivated: true, trailingExtreme: '120' },
        refPrice: 118,
      },
    );
    expect(r.ok).toBe(true);
    expect(nextTrailing(r)?.hardStopPrice).toBe('95');
  });

  test('moved to the wrong side of the current price → hard_stop_crossed (long ≥ current, short ≤ current)', () => {
    const long = plan(
      { trailing: { hardStopPrice: '100' } },
      { spec: trailLeg(), refPrice: 100 },
    );
    expect(long.ok === false && long.error).toBe('hard_stop_crossed');
    const short = plan(
      { trailing: { hardStopPrice: '99' } },
      { spec: trailLeg('short'), refPrice: 100 },
    );
    expect(short.ok === false && short.error).toBe('hard_stop_crossed');
    const shortOk = plan(
      { trailing: { hardStopPrice: '105' } },
      { spec: trailLeg('short'), refPrice: 100 },
    );
    expect(shortOk.ok).toBe(true);
  });

  test('source changed only, line unchanged: already crossed under the new source → hard_stop_crossed', () => {
    // Still above the line on last; switched to mark, mark(99.5) ≤ line
    // (99.8): closes as soon as it's persisted
    const r = plan(
      { triggerSource: 'last' },
      { spec: trailLeg('long', { hardStopPrice: '99.8' }), refPrice: 99.5 },
    );
    expect(r.ok === false && r.error).toBe('hard_stop_crossed');
    const ok = plan(
      { triggerSource: 'last' },
      { spec: trailLeg('long', { hardStopPrice: '99.8' }), refPrice: 100.2 },
    );
    expect(ok.ok).toBe(true);
  });

  test('current price unavailable, not blocked (same failure direction as trigger-price crossing)', () => {
    const r = plan(
      { trailing: { hardStopPrice: '100' } },
      { spec: trailLeg() },
    );
    expect(r.ok).toBe(true);
  });

  test('group legs (template / with order / attached) → field_not_amendable: template propagation replaces the whole spec', () => {
    const r = plan(
      { trailing: { hardStopPrice: '95' } },
      { spec: trailLeg(), grouped: true, refPrice: 100 },
    );
    expect(r.ok === false && r.error).toBe('field_not_amendable');
  });

  test('option leg (no positionSide) → field_not_amendable', () => {
    const r = plan(
      { trailing: { hardStopPrice: '0.01' } },
      {
        spec: tpSpec({
          trailing: { activationPrice: '100', callbackPct: '5' },
        }),
      },
    );
    expect(r.ok === false && r.error).toBe('field_not_amendable');
  });

  test('fixed leg (no trailing) → field_not_amendable', () => {
    const r = plan(
      { trailing: { hardStopPrice: '95' } },
      {
        spec: tpSpec({
          kind: 'sl',
          positionSide: 'long',
          trigger: { source: 'mark', direction: 'fallsTo', price: '95' },
        }),
      },
    );
    expect(r.ok === false && r.error).toBe('field_not_amendable');
  });
});

/**
 * #698: trailing stop tracked from entry (template derived: grouped +
 * stop-loss + has a hard-stop line). Hard-stop line = anchor ×(1 ∓
 * callback%), so changing the callback must recompute it — otherwise a
 * loosened callback has no effect until price passes the entry.
 */
describe('planLegAmend: derived hard stop line recomputed with the callback (#698)', () => {
  const derivedLeg = (positionSide: 'long' | 'short' = 'long') =>
    tpSpec({
      kind: 'sl',
      positionSide,
      anchorPremium: '100000',
      trigger: {
        source: 'mark',
        direction: positionSide === 'long' ? 'risesTo' : 'fallsTo',
        price: '100000',
      },
      execution: { type: 'market' },
      trailing: {
        activationPrice: '100000',
        callbackPct: '1',
        hardStopPrice: positionSide === 'long' ? '99000' : '101000',
      },
    });
  const trailingOf = (r: ReturnType<typeof plan>) =>
    r.ok
      ? (r.planned.nextSpec as { trailing?: Record<string, string> }).trailing
      : undefined;

  test('long widens callback 1% → 3%: hard stop line 99000 → 97000, not recorded as a user edit', () => {
    const r = plan(
      { trailing: { callbackPct: '3' } },
      { spec: derivedLeg(), grouped: true, refPrice: 100500 },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(trailingOf(r)?.hardStopPrice).toBe('97000');
    expect(r.planned.fields).toEqual([
      'trailing.callbackPct',
      'trailing.hardStopPrice',
    ]);
    // Fill-driven re-anchoring must still be able to change it: only the
    // callback was edited by the user
    expect(r.planned.nextState.manualOverrideFields).toEqual([
      'trailing.callbackPct',
    ]);
  });

  test('short: hard stop line above, tightened 1% → 0.5% → 100500', () => {
    const r = plan(
      { trailing: { callbackPct: '0.5' } },
      { spec: derivedLeg('short'), grouped: true, refPrice: 99800 },
    );
    expect(trailingOf(r)?.hardStopPrice).toBe('100500');
  });

  test('recomputed line already crossed by the current price → hard_stop_crossed (tightened, it would close once persisted)', () => {
    // Price 99600: with callback tightened to 0.3% the line = 99700 ≥ price
    const r = plan(
      { trailing: { callbackPct: '0.3' } },
      { spec: derivedLeg(), grouped: true, refPrice: 99600 },
    );
    expect(r.ok === false && r.error).toBe('hard_stop_crossed');
  });

  test('a user-set line on a standalone trailing leg (not in a group) does not move', () => {
    const r = plan(
      { trailing: { callbackPct: '3' } },
      { spec: derivedLeg(), grouped: false, refPrice: 100500 },
    );
    expect(trailingOf(r)?.hardStopPrice).toBe('99000');
    expect(r.ok && r.planned.fields).toEqual(['trailing.callbackPct']);
  });

  test('price-distance callback (#928): distance 1000 → 2500, hard stop line = anchor − distance', () => {
    const abs = (positionSide: 'long' | 'short') => {
      const spec = derivedLeg(positionSide);
      if (spec.kind !== 'sl' || !spec.trailing) throw new Error('unreachable');
      const { callbackPct: _pct, ...t } = spec.trailing;
      return { ...spec, trailing: { ...t, callbackAbs: '1000' } };
    };
    const long = plan(
      { trailing: { callbackAbs: '2500' } },
      { spec: abs('long'), grouped: true, refPrice: 100500 },
    );
    expect(trailingOf(long)?.hardStopPrice).toBe('97500');
    expect(long.ok && long.planned.fields).toEqual([
      'trailing.callbackAbs',
      'trailing.hardStopPrice',
    ]);
    const short = plan(
      { trailing: { callbackAbs: '2500' } },
      { spec: abs('short'), grouped: true, refPrice: 99800 },
    );
    expect(trailingOf(short)?.hardStopPrice).toBe('102500');
  });
});

/**
 * #734: option trailing stops tracked from entry, hard-stop line derived by
 * the planner. Option specs have no positionSide, so direction comes from
 * trigger.direction (favorable direction), and the anchor depends on the
 * axis: anchorPremium on the premium axis, trigger.refPrice for
 * cross-contract sources (anchorPremium is a premium; computing an
 * underlying line from it gives the wrong line).
 */
describe('planLegAmend: option derived hard stop line recomputed with the callback (#734)', () => {
  const optLeg = (over: Record<string, unknown>) =>
    tpSpec({ kind: 'sl', execution: { type: 'market' }, ...over });
  const trailingOf = (r: ReturnType<typeof plan>) =>
    r.ok
      ? (r.planned.nextSpec as { trailing?: Record<string, string> }).trailing
      : undefined;
  const premium = optLeg({
    anchorPremium: '0.02',
    trigger: {
      source: 'premium',
      direction: 'risesTo',
      price: '0.02',
      refPrice: '0.02',
    },
    trailing: {
      activationPrice: '0.02',
      callbackPct: '10',
      hardStopPrice: '0.018',
    },
  });

  test('premium axis: callback 10% → 20%, line 0.018 → 0.016 (by anchorPremium)', () => {
    const r = plan(
      { trailing: { callbackPct: '20' } },
      { spec: premium, grouped: true, refPrice: 0.021 },
    );
    expect(trailingOf(r)?.hardStopPrice).toBe('0.016');
    expect(r.ok && r.planned.fields).toEqual([
      'trailing.callbackPct',
      'trailing.hardStopPrice',
    ]);
  });

  test('underlying-source put: favorable direction is down, line above; computed from trigger.refPrice, not the premium', () => {
    const put = optLeg({
      anchorPremium: '0.02',
      trigger: {
        source: 'underlying',
        direction: 'fallsTo',
        price: '100000',
        refPrice: '100000',
      },
      trailing: {
        activationPrice: '100000',
        callbackPct: '2',
        hardStopPrice: '102000',
      },
    });
    const r = plan(
      { trailing: { callbackPct: '3' } },
      { spec: put, grouped: true, refPrice: 99000 },
    );
    expect(trailingOf(r)?.hardStopPrice).toBe('103000');
  });

  test('tightened line crosses the current price → hard_stop_crossed (options judge by trigger.direction)', () => {
    // Callback tightened to 5%: line = 0.019, price 0.0185 already below it
    const r = plan(
      { trailing: { callbackPct: '5' } },
      { spec: premium, grouped: true, refPrice: 0.0185 },
    );
    expect(r.ok === false && r.error).toBe('hard_stop_crossed');
  });

  test('standalone legs (not in a group) are not recomputed: a user-set line must not be overwritten by the derived value', () => {
    const r = plan(
      { trailing: { callbackPct: '20' } },
      { spec: premium, grouped: false, refPrice: 0.021 },
    );
    expect(trailingOf(r)?.hardStopPrice).toBe('0.018');
  });
});

describe('trailingHardStopCrossed (#734: crossing check for attach / propagation)', () => {
  const spec = (direction: 'risesTo' | 'fallsTo', hardStopPrice?: string) =>
    tpSpec({
      kind: 'sl',
      trigger: { source: 'premium', direction, price: '1' },
      trailing: {
        activationPrice: '1',
        callbackPct: '10',
        ...(hardStopPrice ? { hardStopPrice } : {}),
      },
    });
  test('favorable up: current price ≤ line means crossed (equal counts)', () => {
    expect(trailingHardStopCrossed(spec('risesTo', '0.9'), 0.89)).toBe(true);
    expect(trailingHardStopCrossed(spec('risesTo', '0.9'), 0.9)).toBe(true);
    expect(trailingHardStopCrossed(spec('risesTo', '0.9'), 0.91)).toBe(false);
  });
  test('favorable down: current price ≥ line means crossed', () => {
    expect(trailingHardStopCrossed(spec('fallsTo', '1.1'), 1.1)).toBe(true);
    expect(trailingHardStopCrossed(spec('fallsTo', '1.1'), 1.09)).toBe(false);
  });
  test('no hard stop line (trailing TP / old semantics) is always false', () => {
    expect(trailingHardStopCrossed(spec('risesTo'), 0.1)).toBe(false);
  });
});

describe('breakeven backstop (#1488): nothing on it is user-amendable', () => {
  const backstop = {
    kind: 'sl',
    role: 'breakevenBackstop',
    trigger: { source: 'mark', direction: 'fallsTo' },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '100',
    positionSide: 'long',
    breakevenAfterTp: true,
  } as ConditionalSpec;

  test.each<[string, ConditionalAmendRequest]>([
    // A price would arm it before the first TP fills
    ['trigger price', { expectedRevision: 0, triggerPrice: '95' }],
    ['ratio', { expectedRevision: 0, ratioPct: '50' }],
    ['execution', { expectedRevision: 0, execution: { type: 'limit' } }],
    ['source', { expectedRevision: 0, triggerSource: 'last' }],
  ])('%s → field_not_amendable', (_name, patch) => {
    const r = planLegAmend({
      spec: backstop,
      state: { breakevenFloor: '100.1', breakevenApplied: true },
      patch,
      laddered: false,
      grouped: true,
      actor: 'user',
    });
    expect(r).toEqual({ ok: false, error: 'field_not_amendable' });
  });
});
