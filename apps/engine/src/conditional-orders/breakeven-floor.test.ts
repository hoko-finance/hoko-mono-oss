import { describe, expect, test } from 'bun:test';
import {
  breakevenTriggerPrice,
  type ConditionalState,
  legEffectiveTriggerPrice,
} from '@hoko/schemas';
import {
  breakevenFloorOnGrid,
  groupHeldFloor,
  optionBreakevenTrigger,
  ratchetPreviousFloor,
  withHeldFloor,
} from './breakeven';
import { ConditionalOrderMonitor, mergeRuntimeState } from './monitor';

/**
 * #1487: the breakeven floor left `state.effectiveTriggerPrice` for its own
 * engine-owned `state.breakevenFloor`, and a trailing leg's activation price
 * left `trigger.price`. These cases drive engine's own evaluation paths by
 * the new rule (fixed SL = the line that exits earlier of the user's price
 * and the floor). The pre-#1487 row shape is no longer read (#1510).
 */

type Fired = { triggerPrice: number; observed: number };

/** Drive one evaluate* method of a bare monitor over a price path */
function drive(args: {
  method: 'evaluateFixed' | 'evaluateTrailing';
  spec: Record<string, unknown>;
  state?: ConditionalState;
  prices: number[];
}) {
  const t = {
    row: { id: 'leg-1', spec: args.spec },
    state: { ...(args.state ?? {}) } as ConditionalState,
    executing: false,
  };
  const fired: Fired[] = [];
  let price = 0;
  const m = Object.create(ConditionalOrderMonitor.prototype) as Record<
    string,
    unknown
  >;
  m.specTrigger = () => (args.spec as { trigger?: unknown }).trigger;
  m.currentPrice = () => price;
  m.fire = (_t: unknown, _a: unknown, ctx: Fired) => {
    fired.push(ctx);
  };
  m.persistState = async () => {};
  const run = (m[args.method] as (t: unknown, a: unknown) => void).bind(m);
  for (const p of args.prices) {
    price = p;
    run(t, {});
    if (fired.length) break;
  }
  return { fired, state: t.state };
}

const fixedSl = (
  side: 'long' | 'short' | undefined,
  price: string,
): Record<string, unknown> => ({
  kind: 'sl',
  ...(side ? { positionSide: side } : {}),
  trigger: {
    source: side ? 'mark' : 'premium',
    direction: side === 'short' ? 'risesTo' : 'fallsTo',
    price,
  },
  execution: { type: 'market' },
  ratioPct: '100',
  anchorPremium: '100',
  breakevenAfterTp: true,
});

describe('evaluateFixed: fixed SL lines (#1487)', () => {
  test('new shape, long: user price below the floor → the floor holds', () => {
    const r = drive({
      method: 'evaluateFixed',
      spec: fixedSl('long', '90'),
      state: { breakevenApplied: true, breakevenFloor: '100.12' },
      prices: [103, 100.2, 100.1],
    });
    expect(r.fired).toEqual([{ triggerPrice: 100.12, observed: 100.1 }]);
  });

  test('new shape, long: user price above the floor → the user price (tighter wins)', () => {
    const r = drive({
      method: 'evaluateFixed',
      spec: fixedSl('long', '101'),
      state: { breakevenApplied: true, breakevenFloor: '100.12' },
      prices: [103, 101.5, 100.9],
    });
    expect(r.fired).toEqual([{ triggerPrice: 101, observed: 100.9 }]);
  });

  test('new shape, short: the lower line holds', () => {
    const r = drive({
      method: 'evaluateFixed',
      spec: fixedSl('short', '105'),
      state: { breakevenApplied: true, breakevenFloor: '99.88' },
      prices: [97, 99.8, 99.9],
    });
    expect(r.fired).toEqual([{ triggerPrice: 99.88, observed: 99.9 }]);
  });

  test('new shape, option premium axis (no positionSide): the floor above the user line holds', () => {
    const r = drive({
      method: 'evaluateFixed',
      spec: fixedSl(undefined, '0.04'),
      state: { breakevenApplied: true, breakevenFloor: '0.052' },
      prices: [0.06, 0.053, 0.051],
    });
    expect(r.fired).toEqual([{ triggerPrice: 0.052, observed: 0.051 }]);
  });

  test('no breakeven: the user price, as always', () => {
    const r = drive({
      method: 'evaluateFixed',
      spec: fixedSl('long', '95'),
      prices: [100, 95.5, 95],
    });
    expect(r.fired).toEqual([{ triggerPrice: 95, observed: 95 }]);
  });

  test('entry triggers read only their own trigger price (no breakeven fields apply)', () => {
    const r = drive({
      method: 'evaluateFixed',
      spec: {
        kind: 'entry',
        trigger: { source: 'mark', direction: 'risesTo', price: '110' },
      },
      state: { breakevenFloor: '90' },
      prices: [100, 105, 110],
    });
    expect(r.fired).toEqual([{ triggerPrice: 110, observed: 110 }]);
  });
});

describe('evaluateTrailing: activation and floor (#1487)', () => {
  const trailSpec: Record<string, unknown> = {
    kind: 'sl',
    positionSide: 'long',
    trigger: { source: 'mark', direction: 'risesTo' },
    trailing: { activationPrice: '110', callbackPct: '3' },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '100',
  };
  const floorState: ConditionalState = {
    breakevenApplied: true,
    breakevenFloor: '100.12',
  };

  test('not activated: the breakeven floor is guarded', () => {
    const r = drive({
      method: 'evaluateTrailing',
      spec: trailSpec,
      state: floorState,
      prices: [105, 100.5, 100],
    });
    expect(r.fired).toEqual([{ triggerPrice: 100.12, observed: 100 }]);
    expect(r.state.trailingActivated).toBeUndefined();
  });

  test('activates at trailing.activationPrice, then the floor still caps the pullback line', () => {
    // Activates at 110, extreme 111 → pullback line 107.67 is above the
    // floor, so the pullback line triggers
    const r = drive({
      method: 'evaluateTrailing',
      spec: trailSpec,
      state: floorState,
      prices: [109, 110, 111, 107.6],
    });
    expect(r.state.trailingActivated).toBe(true);
    expect(r.fired.length).toBe(1);
    expect(r.fired[0]?.triggerPrice).toBeCloseTo(107.67, 9);
  });
});

/**
 * The ratchet's base (#1487): the previous floor, not the leg's trigger line.
 * Pinned against the pre-#1487 arithmetic: the effective line after a
 * ratchet must equal the old `breakevenTriggerPrice(anchor, effective ??
 * user)` for every shape the old code could see.
 */
describe('ratchetPreviousFloor and the post-ratchet line (#1487)', () => {
  const fixed = (price: string, side: 'long' | 'short' = 'long') => ({
    kind: 'sl',
    positionSide: side,
    trigger: {
      direction: side === 'long' ? ('fallsTo' as const) : ('risesTo' as const),
      price,
    },
  });
  const trail = { kind: 'sl', trigger: {}, trailing: { activationPrice: '1' } };

  test('trailing legs: 0, as before (audit H4)', () => {
    expect(ratchetPreviousFloor(trail, {})).toBe(0);
    expect(ratchetPreviousFloor(trail, { breakevenFloor: '100' })).toBe(0);
  });

  test('new shape: the previous floor (provisional re-ratchet only raises)', () => {
    expect(ratchetPreviousFloor(fixed('95'), { breakevenFloor: '100' })).toBe(
      100,
    );
    expect(ratchetPreviousFloor(fixed('95'), {})).toBe(0);
  });

  const cases: {
    name: string;
    side: 'long' | 'short';
    user: string;
    state: ConditionalState;
  }[] = [
    { name: 'long, no prior', side: 'long', user: '95', state: {} },
    {
      name: 'long, user above breakeven',
      side: 'long',
      user: '101',
      state: {},
    },
    { name: 'short, no prior', side: 'short', user: '105', state: {} },
    {
      name: 'short, user below breakeven',
      side: 'short',
      user: '99',
      state: {},
    },
  ];
  for (const c of cases) {
    test(`perp ${c.name}: the effective line equals the pre-#1487 ratchet`, () => {
      const up = c.side === 'long';
      const anchor = 100;
      const fee = 0.12;
      const oldCurrent = Number(c.user);
      const oldLine = breakevenTriggerPrice(anchor, oldCurrent, fee, up);
      const spec = fixed(c.user, c.side);
      const floor = breakevenTriggerPrice(
        anchor,
        ratchetPreviousFloor(spec, c.state),
        fee,
        up,
      );
      expect(
        Number(
          legEffectiveTriggerPrice(spec, { breakevenFloor: String(floor) }),
        ),
      ).toBeCloseTo(oldLine, 12);
    });
  }

  test('option clamp (#728): crossed → the effective line equals the old max(anchor, current)', () => {
    const spec = {
      kind: 'sl',
      trigger: { direction: 'fallsTo' as const, price: '0.045' },
    };
    const anchor = 0.05;
    // Price below the full breakeven: clamped to the entry price
    const now = optionBreakevenTrigger({
      anchor,
      currentTrigger: ratchetPreviousFloor(spec, {}),
      feePct: 15,
      price: 0.052,
    });
    const old = optionBreakevenTrigger({
      anchor,
      currentTrigger: 0.045,
      feePct: 15,
      price: 0.052,
    });
    expect(now.clamped).toBe(true);
    expect(
      Number(
        legEffectiveTriggerPrice(spec, { breakevenFloor: String(now.price) }),
      ),
    ).toBe(old.price);
  });
});

describe('mergeRuntimeState: the breakeven fields travel as one engine-owned unit (#1487)', () => {
  test('memory holds a new-shape floor: the whole group comes from memory', () => {
    const out = mergeRuntimeState(
      { manualOverrideFields: ['trigger.price'] },
      {
        breakevenApplied: true,
        breakevenFloor: '100.12',
        breakevenProvisional: true,
      },
    );
    expect(out).toEqual({
      manualOverrideFields: ['trigger.price'],
      breakevenApplied: true,
      breakevenFloor: '100.12',
      breakevenProvisional: true,
    });
  });

  test('a finalized floor in memory clears a stale provisional flag', () => {
    const out = mergeRuntimeState(
      { breakevenApplied: true, breakevenProvisional: true },
      { breakevenApplied: true, breakevenFloor: '100.12' },
    );
    expect(out.breakevenProvisional).toBeUndefined();
  });

  test('no floor in memory: the fresh row stands, applied is not resurrected', () => {
    // Fill re-anchoring cleared the trio in the DB; memory still has the old
    // applied flag — overlaying it would leave the leg with no floor that the
    // sweep never re-ratchets
    const out = mergeRuntimeState({}, { breakevenApplied: true });
    expect(out.breakevenApplied).toBeUndefined();
  });

  test('the user-written spec side is never touched (only state merges)', () => {
    const fresh = { manualOverrideFields: ['trigger.price'] };
    const out = mergeRuntimeState(fresh, { breakevenFloor: '1' });
    expect(fresh).toEqual({ manualOverrideFields: ['trigger.price'] });
    expect(out.breakevenFloor).toBe('1');
  });
});

describe('breakevenFloorOnGrid: the stored floor sits on the tick grid (#1542)', () => {
  test('a long stop rounds up, a short stop down — never back past breakeven', () => {
    // The issue's ETHUSDT (tick 0.01): 1832.666564 was stored and notified
    expect(breakevenFloorOnGrid(1832.666564, true, 0.01)).toBe('1832.67');
    expect(breakevenFloorOnGrid(1832.666564, false, 0.01)).toBe('1832.66');
    expect(breakevenFloorOnGrid(1823.65183, true, 0.01)).toBe('1823.66');
    // Coarser ticks, and float noise on a price already on the grid
    expect(breakevenFloorOnGrid(84572.49535600001, true, 0.1)).toBe('84572.5');
    expect(breakevenFloorOnGrid(84572.49535600001, false, 0.1)).toBe('84572.4');
    expect(breakevenFloorOnGrid(100.1, true, 0.01)).toBe('100.1');
    expect(breakevenFloorOnGrid(0.30000000000000004, true, 0.1)).toBe('0.3');
  });

  test('no tick (options, or the perp grid unreadable): stored as computed', () => {
    expect(breakevenFloorOnGrid(0.0110565, true, undefined)).toBe('0.0110565');
    expect(breakevenFloorOnGrid(1832.666564, true, 0)).toBe('1832.666564');
  });
});

describe('a stop joining the group is armed from the line it holds (#1539 re-review B)', () => {
  const sl = (floor?: string, over: Record<string, unknown> = {}) => ({
    spec: { kind: 'sl', positionSide: 'long', ...over },
    state: floor === undefined ? null : { breakevenFloor: floor },
  });
  test('long: the highest fixed stop floor; trailing / other side / unarmed legs ignored', () => {
    expect(
      groupHeldFloor(
        [
          sl('100.1'),
          sl('100.5'),
          sl(),
          sl('101', { trailing: { callbackPct: '1' } }),
          sl('99', { positionSide: 'short' }),
          {
            spec: { kind: 'tp', positionSide: 'long' },
            state: { breakevenFloor: '120' },
          },
        ],
        true,
      ),
    ).toBe(100.5);
    expect(groupHeldFloor([sl()], true)).toBe(0);
  });
  test('short: the lowest', () => {
    const short = { positionSide: 'short' };
    expect(groupHeldFloor([sl('99.9', short), sl('99.5', short)], false)).toBe(
      99.5,
    );
  });
  test('withHeldFloor only moves the favorable way, 0 = unset', () => {
    expect(withHeldFloor(0, 100.5, true)).toBe(100.5);
    expect(withHeldFloor(100.7, 100.5, true)).toBe(100.7);
    expect(withHeldFloor(100.2, 100.5, true)).toBe(100.5);
    expect(withHeldFloor(99.8, 99.5, false)).toBe(99.5);
    expect(withHeldFloor(99.2, 99.5, false)).toBe(99.2);
    expect(withHeldFloor(100.2, 0, true)).toBe(100.2);
  });
});
