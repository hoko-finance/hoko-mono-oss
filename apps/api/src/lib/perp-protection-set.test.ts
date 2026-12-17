import { describe, expect, test } from 'bun:test';
import type {
  PerpProtectionLeg,
  PerpProtectionRemoval,
  PerpProtectionSetRequest,
} from '@hoko/schemas';
import { perpProtectionSetRequest } from '@hoko/schemas';
import {
  attachedSidesLeft,
  migrateUnknownAlert,
  nativeCancelStep,
  planSidesLeft,
  replayFromStored,
  storedReceiptOf,
} from './perp-protection-set';
import {
  breakevenInEffect,
  type CurrentLeg,
  casCheck,
  classifyLegs,
  decideTargetCarrier,
  duplicateLegPrice,
  groupLayout,
  legQtyGridError,
  legQtyViolation,
  nativeAmendStep,
  nativeExclusions,
  newLegSpec,
  type ProtectionOps,
  runProtectionPlan,
  type StepResult,
  validateRequest,
} from './perp-protection-set-plan';

/**
 * Pure functions of the protection set editor (#957): target carrier
 * decision, CAS, orchestration order and failure wrap-up, platform leg
 * encoding. The exchange and database half is covered by smoke tests (#959,
 * demo trading on both exchanges).
 */

const COND = '22222222-2222-4222-8222-222222222222';

const fixedTp = (
  ref: string,
  trigger: string,
  qty: string,
): PerpProtectionLeg => ({
  ref,
  side: 'tp',
  kind: 'fixed',
  trigger,
  qty,
  exec: { type: 'market' },
  src: 'last',
  origin: { type: 'new' },
});

const exchangeSl: PerpProtectionLeg = {
  ref: 'x-sl',
  side: 'sl',
  kind: 'fixed',
  trigger: '60000',
  qty: '1',
  exec: { type: 'market' },
  src: 'mark',
  origin: {
    type: 'existing',
    carrier: 'exchange',
    orderId: 'oco-1',
    seen: { triggerPrice: '60000', quantity: '1', source: 'mark' },
  },
};

const planTp: PerpProtectionLeg = {
  ref: 'p-tp',
  side: 'tp',
  kind: 'fixed',
  trigger: '70000',
  qty: '0.5',
  exec: { type: 'market' },
  src: 'last',
  origin: {
    type: 'existing',
    carrier: 'plan',
    planOrderId: 'plan-1',
    seen: { triggerPrice: '70000', quantity: '0.5', source: 'last' },
  },
};

const platformSl: PerpProtectionLeg = {
  ref: 'f-sl',
  side: 'sl',
  kind: 'fixed',
  trigger: '61000',
  qty: '1',
  exec: { type: 'market' },
  src: 'mark',
  origin: {
    type: 'existing',
    carrier: 'platform',
    conditionalId: COND,
    seen: { revision: 4 },
  },
};

function current(...legs: Partial<CurrentLeg>[]): Map<string, CurrentLeg> {
  return new Map(
    legs.map((l) => [
      l.key as string,
      {
        carrier: 'exchange',
        side: 'sl',
        id: 'x',
        triggerPrice: '0',
        execution: 'market',
        ...l,
      } as CurrentLeg,
    ]),
  );
}

const curExchangeSl = {
  key: 'exchange:oco-1:sl',
  carrier: 'exchange' as const,
  side: 'sl' as const,
  id: 'oco-1',
  triggerPrice: '60000',
  quantity: '1',
  source: 'mark' as const,
};
const curPlanTp = {
  key: 'plan:plan-1',
  carrier: 'plan' as const,
  side: 'tp' as const,
  id: 'plan-1',
  triggerPrice: '70000',
  quantity: '0.5',
  source: 'last' as const,
};
const curPlatformSl = {
  key: `platform:${COND}`,
  carrier: 'platform' as const,
  side: 'sl' as const,
  id: COND,
  triggerPrice: '61000',
  quantity: '1',
  source: 'mark' as const,
  revision: 4,
};

describe('decideTargetCarrier (D2)', () => {
  const base = {
    breakeven: false,
    nativeUnavailable: false,
    backstopLive: false,
  };
  test('all fixed legs, no platform legs → native plan order', () => {
    expect(
      decideTargetCarrier({ ...base, legs: [fixedTp('a', '1', '1'), planTp] }),
    ).toBe('plan');
  });
  test('breakeven checked → platform', () => {
    expect(
      decideTargetCarrier({
        ...base,
        breakeven: true,
        legs: [fixedTp('a', '1', '1')],
      }),
    ).toBe('platform');
  });
  test('any trailing leg → platform', () => {
    expect(
      decideTargetCarrier({
        ...base,
        legs: [
          {
            ...fixedTp('a', '1', '1'),
            kind: 'trailing',
            callback: { type: 'pct', value: '1' },
          },
        ],
      }),
    ).toBe('platform');
  });
  test('account cannot place reduce-only plan orders (#718) → platform', () => {
    expect(
      decideTargetCarrier({
        ...base,
        nativeUnavailable: true,
        legs: [fixedTp('a', '1', '1')],
      }),
    ).toBe('platform');
    // No new legs: native legs kept as is are not migrated because of this
    // (the server doesn't even read this capability flag then)
    expect(
      decideTargetCarrier({ ...base, nativeUnavailable: true, legs: [planTp] }),
    ).toBe('plan');
  });
  test('a live backstop with a job on the position → platform (#1539 re-review A)', () => {
    // Only the backstop is left (the user's legs all filled): the editor
    // sends no leg and breakeven off, so without it a new TP went native and
    // the backstop was cancelled as an orphan right after
    expect(
      decideTargetCarrier({
        ...base,
        backstopLive: true,
        legs: [fixedTp('a', '1', '1')],
      }),
    ).toBe('platform');
  });
  test('retained placed legs include a platform leg → platform (only native → platform is done)', () => {
    expect(
      decideTargetCarrier({
        ...base,
        legs: [fixedTp('a', '1', '1'), platformSl],
      }),
    ).toBe('platform');
  });
});

describe('classification + CAS: compares only the named legs', () => {
  test('native leg unchanged → keep, no value comparison (no 409 even if changed elsewhere)', () => {
    const ops = classifyLegs([planTp], 'plan', current(curPlanTp));
    expect(ops.map((o) => o.op)).toEqual(['keep']);
    const drifted = current({ ...curPlanTp, triggerPrice: '71000' });
    expect(casCheck(ops, [], drifted)).toEqual({ stale: [], gone: [] });
  });

  test('native leg changed → amend; current state differs from seen → protection_stale', () => {
    const changed = { ...planTp, trigger: '72000' };
    const ops = classifyLegs([changed], 'plan', current(curPlanTp));
    expect(ops.map((o) => o.op)).toEqual(['amend']);
    expect(casCheck(ops, [], current(curPlanTp))).toEqual({
      stale: [],
      gone: [],
    });
    expect(
      casCheck(ops, [], current({ ...curPlanTp, triggerPrice: '71000' })),
    ).toEqual({ stale: ['p-tp'], gone: [] });
  });

  test('native leg with a platform target → migrate, compared against seen', () => {
    const ops = classifyLegs([exchangeSl], 'platform', current(curExchangeSl));
    expect(ops.map((o) => o.op)).toEqual(['migrate']);
    expect(
      casCheck(ops, [], current({ ...curExchangeSl, triggerPrice: '59000' })),
    ).toEqual({ stale: ['x-sl'], gone: [] });
  });

  test('platform leg unchanged → regroup(changed=false), no 409 even if the revision drifted', () => {
    const ops = classifyLegs([platformSl], 'platform', current(curPlatformSl));
    expect(ops).toMatchObject([{ op: 'regroup', changed: false }]);
    expect(
      casCheck(ops, [], current({ ...curPlatformSl, revision: 9 })),
    ).toEqual({ stale: [], gone: [] });
  });

  test('platform leg changed → protection_stale on revision mismatch', () => {
    const changed = { ...platformSl, trigger: '62000' };
    const ops = classifyLegs([changed], 'platform', current(curPlatformSl));
    expect(ops).toMatchObject([{ op: 'regroup', changed: true }]);
    expect(casCheck(ops, [], current(curPlatformSl)).stale).toEqual([]);
    expect(
      casCheck(ops, [], current({ ...curPlatformSl, revision: 5 })).stale,
    ).toEqual(['f-sl']);
  });

  test('named leg no longer present → gone; removals are also compared against seen', () => {
    const removal: PerpProtectionRemoval = {
      ref: 'rm',
      side: 'tp',
      origin: planTp.origin as PerpProtectionRemoval['origin'],
    };
    expect(
      casCheck(
        classifyLegs([exchangeSl], 'plan', new Map()),
        [removal],
        new Map(),
      ),
    ).toEqual({ stale: [], gone: ['x-sl', 'rm'] });
    expect(
      casCheck([], [removal], current({ ...curPlanTp, quantity: '0.4' })),
    ).toEqual({ stale: ['rm'], gone: [] });
  });
});

describe('validateRequest', () => {
  const req = (over: Partial<PerpProtectionSetRequestInputLike>) =>
    perpProtectionSetRequest.parse({
      exchange: 'okx',
      accountId: '11111111-1111-4111-8111-111111111111',
      symbol: 'BTC-USDT-PERP',
      breakeven: false,
      idempotencyKey: 'k',
      legs: [],
      ...over,
    });
  test('#1596 removals only (legs empty): breakeven is ignored', () => {
    const removalOnly = req({
      breakeven: true,
      remove: [
        {
          ref: 'sl',
          side: 'sl',
          origin: {
            type: 'existing',
            carrier: 'platform',
            conditionalId: '22222222-2222-4222-8222-222222222222',
            seen: { revision: 1 },
          },
        },
      ],
    });
    expect(breakevenInEffect(removalOnly)).toBe(false);
    expect(
      validateRequest({
        req: removalOnly,
        positionQty: 1,
        exchange: 'okx',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
    // With legs it is read as sent: a TP closing all of it can't carry it
    const withLegs = req({
      breakeven: true,
      legs: [fixedTp('t', '70000', '1')],
    });
    expect(breakevenInEffect(withLegs)).toBe(true);
    expect(
      validateRequest({
        req: withLegs,
        positionQty: 1,
        exchange: 'okx',
        target: 'platform',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBe('breakeven_tp_closes_all');
  });
  test('#2232 ladder: 2 TPs closing all → refused; 3 TPs → ok; after a TP filled one TP left is enough', () => {
    const v = (legs: PerpProtectionLeg[], tpFilled = false) =>
      validateRequest({
        req: req({ breakeven: true, breakevenMode: 'ladder', legs }),
        positionQty: 1,
        exchange: 'okx',
        target: 'platform',
        tpFilled,
        positionSide: 'long',
      });
    expect(
      v([fixedTp('a', '70000', '0.5'), fixedTp('b', '71000', '0.5')]),
    ).toBe('breakeven_ladder_too_few_rungs');
    expect(
      v([
        fixedTp('a', '70000', '0.3'),
        fixedTp('b', '71000', '0.3'),
        fixedTp('c', '72000', '0.4'),
      ]),
    ).toBeUndefined();
    expect(v([fixedTp('b', '71000', '0.5')], true)).toBeUndefined();
    // Plain breakeven on the same two-TP set stays fine
    expect(
      validateRequest({
        req: req({
          breakeven: true,
          legs: [fixedTp('a', '70000', '0.5'), fixedTp('b', '71000', '0.5')],
        }),
        positionQty: 1,
        exchange: 'okx',
        target: 'platform',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
  });
  test('D3 after a TP filled (#1539): a single TP closing all the rest no longer blocks breakeven, stop or not', () => {
    const allTp = fixedTp('t', '70000', '1');
    const args = (legs: PerpProtectionLeg[], tpFilled: boolean) => ({
      req: req({ breakeven: true, legs }),
      positionQty: 1,
      exchange: 'okx',
      target: 'platform' as const,
      tpFilled,
      positionSide: 'long' as const,
    });
    expect(validateRequest(args([exchangeSl, allTp], false))).toBe(
      'breakeven_tp_closes_all',
    );
    expect(validateRequest(args([exchangeSl, allTp], true))).toBeUndefined();
    expect(validateRequest(args([allTp], true))).toBeUndefined();
  });
  /**
   * #2041 (paper, 2026-12-07): four TP tiers of a long, each a sell limit
   * 1.68 above its trigger (37.65 → 39.33), refused only when breakeven
   * migrated them. Every leg in the request is judged, kept ones too
   */
  test('a limit on the hard-to-fill side of its trigger is refused up front, kept legs included', () => {
    const args = (
      legs: PerpProtectionLeg[],
      positionSide: 'long' | 'short',
    ) => ({
      req: req({ legs }),
      positionQty: 1,
      exchange: 'okx',
      target: 'plan' as const,
      tpFilled: false,
      positionSide,
    });
    const tpAt = (price: string) => ({
      ...fixedTp('t', '37.65', '0.5'),
      exec: { type: 'limit' as const, price },
    });
    expect(validateRequest(args([tpAt('39.33')], 'long'))).toBe(
      'limit_price_beyond_trigger',
    );
    expect(validateRequest(args([tpAt('37.65')], 'long'))).toBeUndefined();
    expect(validateRequest(args([tpAt('37.6')], 'long'))).toBeUndefined();
    // A short closes by buying: above the trigger is the easy side
    expect(validateRequest(args([tpAt('37.7')], 'short'))).toBeUndefined();
    expect(validateRequest(args([tpAt('37.6')], 'short'))).toBe(
      'limit_price_beyond_trigger',
    );
    expect(
      validateRequest(
        args([{ ...exchangeSl, exec: tpAt('70000').exec }], 'long'),
      ),
    ).toBe('limit_price_beyond_trigger');
  });

  test('D3: a single 50% TP allows breakeven, with a placed SL or none (#1645); a single 100% TP does not', () => {
    expect(
      validateRequest({
        req: req({
          breakeven: true,
          legs: [exchangeSl, fixedTp('t', '70000', '0.5')],
        }),
        positionQty: 1,
        exchange: 'okx',
        target: 'platform',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
    expect(
      validateRequest({
        req: req({
          breakeven: true,
          legs: [exchangeSl, fixedTp('t', '70000', '1')],
        }),
        positionQty: 1,
        exchange: 'okx',
        target: 'platform',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBe('breakeven_tp_closes_all');
    expect(
      validateRequest({
        req: req({ breakeven: true, legs: [fixedTp('t', '70000', '0.5')] }),
        positionQty: 1,
        exchange: 'okx',
        target: 'platform',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
  });
  /**
   * #993: SL side "fixed + trailing" is allowed (overturning #980's option
   * A). A fixed SL guards the bulk, a trailing SL follows the rise, each
   * closing part; with breakeven it's allowed too (the fixed one moves its
   * line, the trailing one writes a floor; engine handles each leg).
   */
  test('mixing fixed + trailing on the SL side is allowed (with or without breakeven)', () => {
    const trailSl = (ref: string): PerpProtectionLeg => ({
      ref,
      side: 'sl',
      kind: 'trailing',
      callback: { type: 'pct', value: '2' },
      qty: '0.5',
      exec: { type: 'market' },
      src: 'mark',
      origin: { type: 'new' },
    });
    const v = (legs: PerpProtectionLeg[], breakeven = false) =>
      validateRequest({
        req: req({ breakeven, legs }),
        positionQty: 1,
        exchange: 'okx',
        target: 'platform',
        tpFilled: false,
        positionSide: 'long',
      });
    const mixed = [{ ...exchangeSl, qty: '0.5' }, trailSl('tsl')];
    expect(v(mixed)).toBeUndefined();
    expect(v([...mixed, fixedTp('t', '70000', '0.5')], true)).toBeUndefined();
  });

  test('leg coin size exceeds position size → qty_exceeds_position', () => {
    expect(
      validateRequest({
        req: req({ legs: [fixedTp('t', '70000', '1.5')] }),
        positionQty: 1,
        exchange: 'okx',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBe('qty_exceeds_position');
  });
  test('Bitget attached two legs on one order: migrating only one while the other stays native → rejected', () => {
    const tpOfSameOrder: PerpProtectionLeg = {
      ...exchangeSl,
      ref: 'x-tp',
      side: 'tp',
      trigger: '70000',
    };
    expect(
      validateRequest({
        req: req({
          legs: [tpOfSameOrder],
          remove: [
            {
              ref: 'r',
              side: 'sl',
              origin: exchangeSl.origin as PerpProtectionRemoval['origin'],
            },
          ],
        }),
        positionQty: 1,
        exchange: 'bitget',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBe('attached_pair_split_unsupported');
    // OKX can cancel a single leg: the same combination is allowed
    expect(
      validateRequest({
        req: req({
          legs: [tpOfSameOrder],
          remove: [
            {
              ref: 'r',
              side: 'sl',
              origin: exchangeSl.origin as PerpProtectionRemoval['origin'],
            },
          ],
        }),
        positionQty: 1,
        exchange: 'okx',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
  });
  test('both Bitget attached legs in remove (canceled together after UI confirmation, #970) → allowed', () => {
    const removal = (
      ref: string,
      side: 'tp' | 'sl',
    ): PerpProtectionRemoval => ({
      ref,
      side,
      origin: exchangeSl.origin as PerpProtectionRemoval['origin'],
    });
    expect(
      validateRequest({
        req: req({ remove: [removal('r-sl', 'sl'), removal('r-tp', 'tp')] }),
        positionQty: 1,
        exchange: 'bitget',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
  });
});

describe('validateRequest: native legs left at their size are not held to the live position', () => {
  const req = (legs: PerpProtectionLeg[]) =>
    perpProtectionSetRequest.parse({
      exchange: 'okx',
      accountId: '11111111-1111-4111-8111-111111111111',
      symbol: 'BTC-USDT-PERP',
      breakeven: false,
      idempotencyKey: 'k',
      legs,
    });
  // A 0.5 TP left on a 0.25 position after a manual partial close
  const oversizedPlanTp = planTp;
  test('kept as is (cancelling the SL): accepted — every edit used to fail with qty_exceeds_position', () => {
    expect(
      validateRequest({
        req: req([oversizedPlanTp]),
        positionQty: 0.25,
        exchange: 'okx',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
  });
  test('its trigger amended, size unchanged: accepted too', () => {
    expect(
      validateRequest({
        req: req([{ ...oversizedPlanTp, trigger: '71000' }]),
        positionQty: 0.25,
        exchange: 'okx',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
  });
  test('a size change, a new leg, or a migration to the platform is still checked', () => {
    expect(
      validateRequest({
        req: req([{ ...oversizedPlanTp, qty: '0.8' }]),
        positionQty: 0.25,
        exchange: 'okx',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBe('qty_exceeds_position');
    expect(
      validateRequest({
        req: req([fixedTp('n', '70000', '0.8')]),
        positionQty: 0.25,
        exchange: 'okx',
        target: 'plan',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBe('qty_exceeds_position');
    expect(
      validateRequest({
        req: req([oversizedPlanTp]),
        positionQty: 0.25,
        exchange: 'okx',
        target: 'platform',
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBe('qty_exceeds_position');
  });
});

type PerpProtectionSetRequestInputLike = Record<string, unknown>;

/** Fake IO that records call order; injects failures by ref / order id */
function fakeIo(fails: {
  place?: string[];
  cancelNative?: string[];
  /** Native cancel returns order_gone (already triggered / canceled) */
  goneNative?: string[];
  cancelPlatform?: string[];
  platformWrite?: boolean;
  /** Native cancel's outcome unknown (timeout after sending, #1553) */
  unknownNative?: string[];
  /** What reading the native legs back finds (default: still there) */
  readBack?: 'gone' | 'live' | 'unreadable';
  /**
   * The native cancel sent again after an unknown one read back still
   * there (#1569); default: same as the first
   */
  retryNative?: 'ok' | 'gone' | 'refused' | 'unknown';
}): { io: ProtectionOps; calls: string[] } {
  const calls: string[] = [];
  const nativeCalls = new Map<string, number>();
  const res = (ok: boolean, id?: string): StepResult =>
    ok ? { ok, ...(id ? { id } : {}) } : { ok, error: 'boom' };
  const io: ProtectionOps = {
    placeNative: async (leg) => {
      calls.push(`place:${leg.ref}`);
      return res(!fails.place?.includes(leg.ref), `plan-${leg.ref}`);
    },
    writePlatform: async (w) => {
      calls.push(
        `platform:${[...w.places, ...w.replacements].map((l) => l.ref).join('+')}`,
      );
      const out = new Map<string, StepResult>();
      for (const l of [...w.places, ...w.replacements]) {
        out.set(l.ref, res(!fails.platformWrite, `cond-${l.ref}`));
      }
      for (const g of w.regroups) out.set(g.leg.ref, res(!fails.platformWrite));
      return out;
    },
    cancelNative: async (origin, sides) => {
      const id =
        origin.carrier === 'exchange' ? origin.orderId : origin.planOrderId;
      calls.push(`cancelNative:${id}:${sides.join('+')}`);
      const n = (nativeCalls.get(id) ?? 0) + 1;
      nativeCalls.set(id, n);
      if (n > 1 && fails.retryNative) {
        if (fails.retryNative === 'ok') return { ok: true };
        if (fails.retryNative === 'gone') {
          return { ok: false, error: 'order_gone' };
        }
        if (fails.retryNative === 'refused') {
          return { ok: false, error: 'boom' };
        }
        return { ok: false, error: 'timeout', ackUnknown: true };
      }
      if (fails.goneNative?.includes(id)) {
        return { ok: false, error: 'order_gone' };
      }
      if (fails.unknownNative?.includes(id)) {
        return { ok: false, error: 'timeout', ackUnknown: true };
      }
      return res(!fails.cancelNative?.includes(id));
    },
    nativeStillLive: async (origin, sides) => {
      const id =
        origin.carrier === 'exchange' ? origin.orderId : origin.planOrderId;
      calls.push(`readBack:${id}`);
      if (fails.readBack === 'unreadable') return undefined;
      return new Set(fails.readBack === 'gone' ? [] : sides);
    },
    cancelPlatform: async (id) => {
      calls.push(`cancelPlatform:${id}`);
      return res(!fails.cancelPlatform?.includes(id));
    },
    amendNative: async (leg) => {
      calls.push(`amend:${leg.ref}`);
      return res(true);
    },
  };
  return { io, calls };
}

describe('runProtectionPlan: add before remove', () => {
  const removePlan: PerpProtectionRemoval = {
    ref: 'rm-plan',
    side: 'tp',
    origin: {
      type: 'existing',
      carrier: 'plan',
      planOrderId: 'plan-9',
      seen: { triggerPrice: '75000' },
    },
  };

  test('native: place → amend → cancel, fixed order', async () => {
    const { io, calls } = fakeIo({});
    const changed = { ...planTp, trigger: '72000' };
    const ops = classifyLegs(
      [fixedTp('n1', '71000', '0.2'), changed],
      'plan',
      current(curPlanTp),
    );
    const items = await runProtectionPlan({
      target: 'plan',
      ops,
      removals: [removePlan],
      io,
    });
    expect(calls).toEqual(['place:n1', 'amend:p-tp', 'cancelNative:plan-9:tp']);
    expect(items.map((i) => [i.ref, i.action, i.ok])).toEqual([
      ['n1', 'placed', true],
      ['p-tp', 'amended', true],
      ['rm-plan', 'canceled', true],
    ]);
  });

  test('a failed new placement → later cancels are skipped; successful ones are kept', async () => {
    const { io, calls } = fakeIo({ place: ['n2'] });
    const ops = classifyLegs(
      [fixedTp('n1', '71000', '0.2'), fixedTp('n2', '72000', '0.2')],
      'plan',
      new Map(),
    );
    const items = await runProtectionPlan({
      target: 'plan',
      ops,
      removals: [removePlan],
      io,
    });
    expect(calls).toEqual(['place:n1', 'place:n2']);
    expect(items).toMatchObject([
      { ref: 'n1', action: 'placed', ok: true },
      { ref: 'n2', action: 'placed', ok: false },
      {
        ref: 'rm-plan',
        action: 'canceled',
        ok: false,
        error: 'skipped_after_failure',
      },
    ]);
  });

  test('split on a plan-order TP (#1435): the new tier fails to place → shrinking the original is skipped, not half-done (PR #1444 review)', async () => {
    const { io, calls } = fakeIo({ place: ['n1'] });
    const shrunk = { ...planTp, qty: '0.25' };
    const ops = classifyLegs(
      [shrunk, fixedTp('n1', '72000', '0.25')],
      'plan',
      current(curPlanTp),
    );
    const items = await runProtectionPlan({
      target: 'plan',
      ops,
      removals: [],
      io,
    });
    // The original keeps its 0.5: nothing of the position loses its TP
    expect(calls).toEqual(['place:n1']);
    expect(items).toMatchObject([
      {
        ref: 'p-tp',
        action: 'amended',
        ok: false,
        error: 'skipped_after_failure',
      },
      { ref: 'n1', action: 'placed', ok: false },
    ]);
  });

  test('after a failure, amends that do not shrink (trigger moved, size grown) still go through', async () => {
    const { io, calls } = fakeIo({ place: ['n1'] });
    const moved = { ...planTp, trigger: '72000', qty: '0.6' };
    const ops = classifyLegs(
      [moved, fixedTp('n1', '73000', '0.2')],
      'plan',
      current(curPlanTp),
    );
    const items = await runProtectionPlan({
      target: 'plan',
      ops,
      removals: [],
      io,
    });
    expect(calls).toEqual(['place:n1', 'amend:p-tp']);
    expect(items).toMatchObject([
      { ref: 'p-tp', action: 'amended', ok: true },
      { ref: 'n1', action: 'placed', ok: false },
    ]);
  });

  test('migration: the replacement is placed first (same transaction) → then the original leg is canceled', async () => {
    const { io, calls } = fakeIo({});
    const ops = classifyLegs(
      [exchangeSl, fixedTp('n1', '71000', '0.5')],
      'platform',
      current(curExchangeSl),
    );
    const items = await runProtectionPlan({
      target: 'platform',
      ops,
      removals: [],
      io,
    });
    expect(calls).toEqual(['platform:n1+x-sl', 'cancelNative:oco-1:sl']);
    expect(items).toMatchObject([
      {
        ref: 'x-sl',
        action: 'migrated',
        ok: true,
        carrier: 'platform',
        id: 'cond-x-sl',
      },
      { ref: 'n1', action: 'placed', ok: true },
    ]);
  });

  test('migration fails to cancel the original leg → replacement withdrawn, migrate_failed recorded, later cancels skipped', async () => {
    const { io, calls } = fakeIo({ cancelNative: ['oco-1'] });
    const ops = classifyLegs([exchangeSl], 'platform', current(curExchangeSl));
    const items = await runProtectionPlan({
      target: 'platform',
      ops,
      removals: [removePlan],
      io,
    });
    expect(calls).toEqual([
      'platform:x-sl',
      'cancelNative:oco-1:sl',
      'cancelPlatform:cond-x-sl',
    ]);
    expect(items).toMatchObject([
      { ref: 'x-sl', action: 'migrated', ok: false, error: 'migrate_failed' },
      { ref: 'rm-plan', ok: false, error: 'skipped_after_failure' },
    ]);
  });

  describe("the original's cancel comes back unknown (#1553): read it back before touching the stand-in", () => {
    test('read back gone → the stand-in stays, the migration is reported done, later cancels go on', async () => {
      const { io, calls } = fakeIo({
        unknownNative: ['oco-1'],
        readBack: 'gone',
      });
      const ops = classifyLegs(
        [exchangeSl],
        'platform',
        current(curExchangeSl),
      );
      const items = await runProtectionPlan({
        target: 'platform',
        ops,
        removals: [removePlan],
        io,
      });
      expect(calls).toEqual([
        'platform:x-sl',
        'cancelNative:oco-1:sl',
        'readBack:oco-1',
        'cancelNative:plan-9:tp',
      ]);
      expect(items).toMatchObject([
        {
          ref: 'x-sl',
          action: 'migrated',
          ok: true,
          carrier: 'platform',
          id: 'cond-x-sl',
        },
        { ref: 'rm-plan', action: 'canceled', ok: true },
      ]);
    });

    // #1569: "still there" after an unknown cancel may only mean the cancel
    // is still on its way; withdrawing the stand-in then left the leg bare
    for (const [retry, expected] of [
      ['ok', { ok: true, carrier: 'platform', id: 'cond-x-sl' }],
      ['gone', { ok: true, carrier: 'platform', id: 'cond-x-sl' }],
      [
        'refused',
        {
          ok: false,
          error: 'migrate_unknown',
          ackUnknown: true,
          id: 'cond-x-sl',
        },
      ],
      [
        'unknown',
        {
          ok: false,
          error: 'migrate_unknown',
          ackUnknown: true,
          id: 'cond-x-sl',
        },
      ],
    ] as const) {
      test(`read back still there → cancel sent once more (${retry}); the stand-in is never withdrawn`, async () => {
        const { io, calls } = fakeIo({
          unknownNative: ['oco-1'],
          readBack: 'live',
          retryNative: retry,
        });
        const ops = classifyLegs(
          [exchangeSl],
          'platform',
          current(curExchangeSl),
        );
        const items = await runProtectionPlan({
          target: 'platform',
          ops,
          removals: [],
          io,
        });
        expect(calls).toEqual([
          'platform:x-sl',
          'cancelNative:oco-1:sl',
          'readBack:oco-1',
          'cancelNative:oco-1:sl',
        ]);
        expect(calls).not.toContain('cancelPlatform:cond-x-sl');
        expect(items).toMatchObject([
          { ref: 'x-sl', action: 'migrated', ...expected },
        ]);
      });
    }

    test('read back fails too → the stand-in stays (never zero protection), reported migrate_unknown with its id; later cancels skipped', async () => {
      const { io, calls } = fakeIo({
        unknownNative: ['oco-1'],
        readBack: 'unreadable',
      });
      const ops = classifyLegs(
        [exchangeSl],
        'platform',
        current(curExchangeSl),
      );
      const items = await runProtectionPlan({
        target: 'platform',
        ops,
        removals: [removePlan],
        io,
      });
      expect(calls).toEqual([
        'platform:x-sl',
        'cancelNative:oco-1:sl',
        'readBack:oco-1',
      ]);
      expect(items).toMatchObject([
        {
          ref: 'x-sl',
          action: 'migrated',
          ok: false,
          error: 'migrate_unknown',
          ackUnknown: true,
          carrier: 'platform',
          id: 'cond-x-sl',
        },
        { ref: 'rm-plan', ok: false, error: 'skipped_after_failure' },
      ]);
    });
  });

  test('replacement cannot be withdrawn either → migrate_failed_replacement_live (with the replacement id for manual follow-up)', async () => {
    const { io } = fakeIo({
      cancelNative: ['oco-1'],
      cancelPlatform: ['cond-x-sl'],
    });
    const ops = classifyLegs([exchangeSl], 'platform', current(curExchangeSl));
    const items = await runProtectionPlan({
      target: 'platform',
      ops,
      removals: [],
      io,
    });
    expect(items).toMatchObject([
      {
        ref: 'x-sl',
        ok: false,
        error: 'migrate_failed_replacement_live',
        id: 'cond-x-sl',
      },
    ]);
  });

  test('platform transaction fails → none of the original legs are canceled', async () => {
    const { io, calls } = fakeIo({ platformWrite: true });
    const ops = classifyLegs([exchangeSl], 'platform', current(curExchangeSl));
    const items = await runProtectionPlan({
      target: 'platform',
      ops,
      removals: [removePlan],
      io,
    });
    expect(calls).toEqual(['platform:x-sl']);
    expect(items.every((i) => !i.ok)).toBe(true);
  });

  test('both OKX oco legs migrated → the whole order canceled once (both legs named together)', async () => {
    const { io, calls } = fakeIo({});
    const tp: PerpProtectionLeg = {
      ...exchangeSl,
      ref: 'x-tp',
      side: 'tp',
      trigger: '70000',
      origin: {
        type: 'existing',
        carrier: 'exchange',
        orderId: 'oco-1',
        seen: { triggerPrice: '70000', quantity: '1', source: 'mark' },
      },
    };
    const ops = classifyLegs(
      [exchangeSl, tp],
      'platform',
      current(curExchangeSl, {
        ...curExchangeSl,
        key: 'exchange:oco-1:tp',
        side: 'tp',
        triggerPrice: '70000',
      }),
    );
    await runProtectionPlan({ target: 'platform', ops, removals: [], io });
    expect(calls).toEqual(['platform:x-sl+x-tp', 'cancelNative:oco-1:sl+tp']);
  });

  /**
   * #970: Bitget's two attached legs are one order; after UI confirmation
   * both go into remove together. The same order is canceled only once (both
   * legs named together), so it never happens that "the first cancels the
   * whole order, the second cancels again, gets order_gone and reports
   * failure"; that one cancel returning order_gone (just triggered /
   * canceled elsewhere) also counts as success, and both acks are ok.
   */
  describe('both Bitget attached legs canceled together', () => {
    const removal = (
      ref: string,
      side: 'tp' | 'sl',
    ): PerpProtectionRemoval => ({
      ref,
      side,
      origin: exchangeSl.origin as PerpProtectionRemoval['origin'],
    });
    const removals = [removal('rm-sl', 'sl'), removal('rm-tp', 'tp')];

    test('the same order is canceled only once; both receipts are ok', async () => {
      const { io, calls } = fakeIo({});
      const items = await runProtectionPlan({
        target: 'plan',
        ops: [],
        removals,
        io,
      });
      expect(calls).toEqual(['cancelNative:oco-1:sl+tp']);
      expect(items.map((i) => [i.ref, i.action, i.ok])).toEqual([
        ['rm-sl', 'canceled', true],
        ['rm-tp', 'canceled', true],
      ]);
    });

    test('cancel returns order_gone → both receipts ok, no error', async () => {
      const { io } = fakeIo({ goneNative: ['oco-1'] });
      const items = await runProtectionPlan({
        target: 'plan',
        ops: [],
        removals,
        io,
      });
      expect(items).toEqual([
        { ref: 'rm-sl', action: 'canceled', ok: true, carrier: 'exchange' },
        { ref: 'rm-tp', action: 'canceled', ok: true, carrier: 'exchange' },
      ]);
    });
  });
});

describe('platform leg encoding (position level)', () => {
  const pos = {
    side: 'long' as const,
    avgPrice: 65000,
    qty: 1,
    marginMode: 'cross' as const,
    tickSize: 0.1,
  };

  test('a group shares one base; partial legs are tiered by distance from the entry price, full-close legs are whole legs', () => {
    const layout = groupLayout(
      [
        { ref: 'far', side: 'tp', qty: '0.5', trigger: '72000' },
        { ref: 'near', side: 'tp', qty: '0.5', trigger: '68000' },
        { ref: 'sl', side: 'sl', qty: '1', trigger: '60000' },
      ],
      pos,
    );
    expect(layout.get('near')).toEqual({ ratioPct: '50', stageIndex: 0 });
    expect(layout.get('far')).toEqual({ ratioPct: '50', stageIndex: 1 });
    // Full close = whole leg, no tier encoding (the executor subtracts what the
    // group already closed, and a full close reaps sibling legs)
    expect(layout.get('sl')).toEqual({ ratioPct: '100' });
  });

  test('SL side fixed + trailing (#993): one tier each; trailing has no trigger line and sorts last', () => {
    const layout = groupLayout(
      [
        { ref: 'trail', side: 'sl', qty: '0.5' },
        { ref: 'fixed', side: 'sl', qty: '0.5', trigger: '60000' },
      ],
      pos,
    );
    expect(layout.get('fixed')).toEqual({ ratioPct: '50', stageIndex: 0 });
    expect(layout.get('trail')).toEqual({ ratioPct: '50', stageIndex: 1 });
  });

  test('a single 50% TP is still encoded as tier 0 (only the executor caps by the group remainder, #695)', () => {
    const layout = groupLayout(
      [{ ref: 'tp', side: 'tp', qty: '0.5', trigger: '70000' }],
      pos,
    );
    expect(layout.get('tp')).toEqual({ ratioPct: '50', stageIndex: 0 });
  });

  test('fixed legs: trigger price as-is (absolute), limit converted to a concession, base = position size, breakeven only on SL', () => {
    const tp = newLegSpec({
      leg: {
        ...fixedTp('tp', '68000', '0.5'),
        exec: { type: 'limit', price: '67990' },
      },
      pos,
      ratioPct: '50',
      stageIndex: 0,
      breakeven: true,
    });
    expect(tp).toMatchObject({
      ok: true,
      spec: {
        kind: 'tp',
        trigger: { price: '68000', direction: 'risesTo', absolute: true },
        execution: { type: 'limit', limitOffsetAbs: '10' },
        ratioPct: '50',
        stageIndex: 0,
        baseQty: '1',
        anchorPremium: '65000',
        positionSide: 'long',
      },
    });
    expect(tp.ok && 'breakevenAfterTp' in tp.spec).toBe(false);
    const sl = newLegSpec({
      leg: { ...exchangeSl, origin: { type: 'new' } },
      pos,
      ratioPct: '100',
      breakeven: true,
    });
    expect(sl).toMatchObject({
      ok: true,
      spec: {
        kind: 'sl',
        trigger: { price: '60000', direction: 'fallsTo' },
        breakevenAfterTp: true,
      },
    });
    expect(sl.ok && 'baseLotId' in sl.spec).toBe(false);
  });

  test('order price on the other side of the trigger (long TP sell price above the trigger) → limit_price_beyond_trigger', () => {
    expect(
      newLegSpec({
        leg: {
          ...fixedTp('tp', '68000', '0.5'),
          exec: { type: 'limit', price: '68100' },
        },
        pos,
        ratioPct: '50',
        breakeven: false,
      }),
    ).toEqual({ ok: false, error: 'limit_price_beyond_trigger' });
  });

  /**
   * 2026-11-26: switching breakeven on migrated a short's four native limit
   * legs (order price = trigger) to Hoko monitoring, and three were refused
   * limit_price_beyond_trigger — tick alignment computed 60492.7 as
   * 60492.700000000004, so "order price − trigger" came out −3.6e-12
   */
  test('limit at exactly the trigger is accepted for every price (no float tail from tick alignment)', () => {
    const short = { ...pos, side: 'short' as const, avgPrice: 61000 };
    const legs = [
      { side: 'tp', price: '59890.5' },
      { side: 'sl', price: '60492.7' },
      { side: 'tp', price: '58918.1' },
      { side: 'tp', price: '59655.7' },
    ] as const;
    for (const l of legs) {
      const r = newLegSpec({
        leg: {
          ...fixedTp(l.price, l.price, '1'),
          side: l.side,
          exec: { type: 'limit', price: l.price },
        },
        pos: short,
        ratioPct: '100',
        breakeven: true,
      });
      expect(r).toMatchObject({
        ok: true,
        spec: { trigger: { price: l.price } },
      });
      // Zero concession: no offset at all, not a '0.0' one
      expect((r as { spec?: { execution?: unknown } }).spec?.execution).toEqual(
        { type: 'limit' },
      );
    }
  });

  /**
   * #2041: grid rounding moves an SL toward its order price (a long's SL
   * floors), so a limit exactly at an off-grid trigger used to read as past
   * it. Judged on the pair as sent; rests at the rounded trigger
   */
  test('SL limit at exactly an off-grid trigger is accepted and rests at the rounded trigger', () => {
    const r = newLegSpec({
      leg: {
        ...exchangeSl,
        trigger: '60000.05',
        exec: { type: 'limit', price: '60000.05' },
        origin: { type: 'new' },
      },
      pos,
      ratioPct: '100',
      breakeven: false,
    });
    expect(r).toMatchObject({
      ok: true,
      spec: { trigger: { price: '60000' }, execution: { type: 'limit' } },
    });
  });

  test('trailing stop tracks from entry: activation price = entry price, hard stop = entry price − pullback', () => {
    const r = newLegSpec({
      leg: {
        ref: 'tsl',
        side: 'sl',
        kind: 'trailing',
        callback: { type: 'pct', value: '2' },
        qty: '1',
        exec: { type: 'market' },
        src: 'mark',
        origin: { type: 'new' },
      },
      pos,
      ratioPct: '100',
      breakeven: false,
    });
    expect(r).toMatchObject({
      ok: true,
      spec: {
        trailing: {
          activationPrice: '65000',
          callbackPct: '2',
          hardStopPrice: '63700',
        },
      },
    });
    // #1487: the activation price is stored once; the trigger object keeps
    // source / direction only
    const trigger = r.ok
      ? (r.spec as { trigger?: Record<string, unknown> }).trigger
      : undefined;
    expect(trigger).toMatchObject({ source: 'mark', direction: 'risesTo' });
    expect(trigger && 'price' in trigger).toBe(false);
  });
});

/**
 * #1486: the hard stop now goes through the shared
 * alignTriggerAwayFromAnchor. The old local copy only rounded directionally,
 * so a pullback under a tick away from an off-grid average price rounded onto
 * the (aligned) entry price itself; the shared rule pushes it one more tick to
 * the adverse side, same as the order path's planner.
 */
describe('trailing-from-entry hard stop: aligned == anchor → pushed one tick away (#1486)', () => {
  const trailFromEntry: PerpProtectionLeg = {
    ref: 'tsl',
    side: 'sl',
    kind: 'trailing',
    callback: { type: 'abs', value: '0.02' },
    qty: '1',
    exec: { type: 'market' },
    src: 'mark',
    origin: { type: 'new' },
  };
  const build = (side: 'long' | 'short', avgPrice: number) =>
    newLegSpec({
      leg: trailFromEntry,
      pos: { side, avgPrice, qty: 1, marginMode: 'cross', tickSize: 0.1 },
      ratioPct: '100',
      breakeven: false,
    });

  test('long: 100.04 − 0.02 floors to 100.0 = aligned entry → 99.9', () => {
    expect(build('long', 100.04)).toMatchObject({
      ok: true,
      spec: { trailing: { hardStopPrice: '99.9' } },
    });
  });
  test('short: 99.96 + 0.02 ceils to 100.0 = aligned entry → 100.1', () => {
    expect(build('short', 99.96)).toMatchObject({
      ok: true,
      spec: { trailing: { hardStopPrice: '100.1' } },
    });
  });
  test('already past the aligned entry: no extra tick', () => {
    // 100.04 − 0.2 = 99.84 floors to 99.8, already below 100.0
    const r = newLegSpec({
      leg: { ...trailFromEntry, callback: { type: 'abs', value: '0.2' } },
      pos: {
        side: 'long',
        avgPrice: 100.04,
        qty: 1,
        marginMode: 'cross',
        tickSize: 0.1,
      },
      ratioPct: '100',
      breakeven: false,
    });
    expect(r).toMatchObject({
      ok: true,
      spec: { trailing: { hardStopPrice: '99.8' } },
    });
  });
});

describe('upper bound for absolute concessions on trailing legs (#975)', () => {
  const pos = {
    side: 'long' as const,
    avgPrice: 3000,
    qty: 1,
    marginMode: 'cross' as const,
    tickSize: 0.01,
  };
  const trail = (offsetAbs: string, trigger?: string): PerpProtectionLeg => ({
    ref: 'tsl',
    side: trigger ? 'tp' : 'sl',
    kind: 'trailing',
    ...(trigger ? { trigger } : {}),
    callback: { type: 'pct', value: '2' },
    qty: '1',
    exec: { type: 'limit_offset', offsetAbs },
    src: 'mark',
    origin: { type: 'new' },
  });
  const build = (leg: PerpProtectionLeg) =>
    newLegSpec({ leg, pos, ratioPct: '100', breakeven: false });

  test('ETH long trailing stop with concession 5000 (≥ activation price 3000) → rejects limit_offset_beyond_zero', () => {
    expect(build(trail('5000'))).toEqual({
      ok: false,
      error: 'limit_offset_beyond_zero',
    });
  });
  test('exactly equal to the activation price is rejected too (an order price of 0 cannot be placed)', () => {
    expect(build(trail('3000'))).toEqual({
      ok: false,
      error: 'limit_offset_beyond_zero',
    });
  });
  test('trailing TP: the upper bound is the user-supplied activation price', () => {
    expect(build(trail('3200', '3300')).ok).toBe(true);
    expect(build(trail('3300', '3300'))).toEqual({
      ok: false,
      error: 'limit_offset_beyond_zero',
    });
  });
  test('within bounds it is written into the spec as usual', () => {
    expect(build(trail('5'))).toMatchObject({
      ok: true,
      spec: { execution: { type: 'limit', limitOffsetAbs: '5' } },
    });
  });
  /**
   * #1476: a short closes by buying at trigger + concession — never ≤ 0. This
   * used to be rejected on both sides to match amend's both-sides copy; now
   * both create and amend share the direction-aware bound.
   */
  test('short: concession ≥ activation price is accepted (closing buys at trigger + concession)', () => {
    const short = { ...pos, side: 'short' as const };
    const r = newLegSpec({
      leg: trail('5000'),
      pos: short,
      ratioPct: '100',
      breakeven: false,
    });
    expect(r).toMatchObject({
      ok: true,
      spec: { execution: { type: 'limit', limitOffsetAbs: '5000' } },
    });
  });
});

describe('upper bound for absolute callbacks on trailing legs (#928, #1476)', () => {
  const leg = (abs: string, trigger?: string): PerpProtectionLeg => ({
    ref: 't',
    side: trigger ? 'tp' : 'sl',
    kind: 'trailing',
    ...(trigger ? { trigger } : {}),
    callback: { type: 'abs', value: abs },
    qty: '1',
    exec: { type: 'market' },
    src: 'mark',
    origin: { type: 'new' },
  });
  const build = (l: PerpProtectionLeg, side: 'long' | 'short') =>
    newLegSpec({
      leg: l,
      pos: {
        side,
        avgPrice: 3000,
        qty: 1,
        marginMode: 'cross' as const,
        tickSize: 0.01,
      },
      ratioPct: '100',
      breakeven: false,
    });

  test('long: callback ≥ activation price → callback_beyond_zero', () => {
    expect(build(leg('3300', '3300'), 'long')).toEqual({
      ok: false,
      error: 'callback_beyond_zero',
    });
  });
  test('short: the same distance is accepted (extreme + distance stays positive)', () => {
    expect(build(leg('3300', '2700'), 'short')).toMatchObject({
      ok: true,
      spec: { trailing: { callbackAbs: '3300' } },
    });
  });
});

describe('gate exclusion set', () => {
  test('only one OKX oco leg migrated → that order is not excluded (the other leg is still on the exchange); excluded only when both move', () => {
    const legsByOrder = new Map<string, ('tp' | 'sl')[]>([
      ['oco-1', ['tp', 'sl']],
    ]);
    const one = classifyLegs([exchangeSl], 'platform', current(curExchangeSl));
    expect(nativeExclusions(one, [], legsByOrder)).toEqual(new Set());
    const both = nativeExclusions(
      one,
      [
        {
          ref: 'r',
          side: 'tp',
          origin: exchangeSl.origin as PerpProtectionRemoval['origin'],
        },
      ],
      legsByOrder,
    );
    expect(both).toEqual(new Set(['oco-1']));
  });
  test('plan orders are excluded by planOrderId', () => {
    const ops = classifyLegs([planTp], 'platform', current(curPlanTp));
    expect(nativeExclusions(ops, [], new Map())).toEqual(new Set(['plan-1']));
  });
});

describe('idempotent receipts', () => {
  const req: PerpProtectionSetRequest = perpProtectionSetRequest.parse({
    exchange: 'okx',
    accountId: '11111111-1111-4111-8111-111111111111',
    symbol: 'BTC-USDT-PERP',
    breakeven: false,
    idempotencyKey: 'k1',
    legs: [fixedTp('n1', '70000', '0.5')],
  });
  const receipt = {
    ok: true,
    targetCarrier: 'plan' as const,
    items: [{ ref: 'n1', action: 'placed' as const, ok: true, id: 'plan-n1' }],
  };
  test('replay with the same key and content → returns the previous receipt as-is (no re-orchestration)', () => {
    expect(replayFromStored(storedReceiptOf(req, receipt), req)).toEqual({
      ok: true,
      receipt,
    });
  });
  test('same key with different content → 409 idempotency_conflict', () => {
    const other = { ...req, legs: [fixedTp('n1', '71000', '0.5')] };
    expect(
      replayFromStored(storedReceiptOf(req, receipt), other),
    ).toMatchObject({
      ok: false,
      status: 409,
      error: 'idempotency_conflict',
    });
  });
  test('nothing stored → goes through orchestration', () => {
    expect(replayFromStored(null, req)).toBeUndefined();
  });
});

describe('leg size vs the contract grid (#1427)', () => {
  // OKX ETH-like grid: lot 0.001, min 0.001; a wider min to tell them apart
  const meta = { lotSize: 0.001, minTradeSize: 0.002 };

  test('legQtyGridError: on grid / off grid / below min / unknown meta', () => {
    expect(legQtyGridError(0.002, meta)).toBeUndefined();
    expect(legQtyGridError(0.123, meta)).toBeUndefined();
    // Float noise from decimal strings is not "off grid"
    expect(legQtyGridError(Number('0.30000000000000004'), meta)).toBe(
      undefined,
    );
    expect(legQtyGridError(0.0025, meta)).toBe('qty_off_grid');
    expect(legQtyGridError(0.001, meta)).toBe('qty_below_min_size');
    // Half a lot is both: below-min wins (snapping can't fix it)
    expect(legQtyGridError(0.0005, meta)).toBe('qty_below_min_size');
    expect(
      legQtyGridError(0.0005, { lotSize: 0, minTradeSize: 0 }),
    ).toBeUndefined();
  });

  test('new legs are checked on both target carriers', () => {
    for (const target of ['plan', 'platform'] as const) {
      const ops = classifyLegs(
        [fixedTp('n', '70000', '0.0025')],
        target,
        current(),
      );
      expect(legQtyViolation(ops, current(), meta)).toBe('qty_off_grid');
      const small = classifyLegs(
        [fixedTp('n', '70000', '0.001')],
        target,
        current(),
      );
      expect(legQtyViolation(small, current(), meta)).toBe(
        'qty_below_min_size',
      );
      const ok = classifyLegs(
        [fixedTp('n', '70000', '0.004')],
        target,
        current(),
      );
      expect(legQtyViolation(ok, current(), meta)).toBeUndefined();
    }
  });

  test('resting legs left at their size are not checked, even off grid', () => {
    // A platform leg stored as a ratio reads back at an off-grid base size;
    // a plan leg whose trigger moves keeps its (off-grid) size
    const offPlatform = { ...platformSl, qty: '0.3333' };
    const offPlan: PerpProtectionLeg = {
      ...planTp,
      trigger: '71000',
      qty: '0.0005',
      origin: {
        type: 'existing',
        carrier: 'plan',
        planOrderId: 'plan-1',
        seen: { triggerPrice: '70000', quantity: '0.0005', source: 'last' },
      },
    };
    const cur = current(
      { ...curPlatformSl, quantity: '0.3333' },
      { ...curPlanTp, quantity: '0.0005' },
    );
    for (const target of ['plan', 'platform'] as const) {
      const ops = classifyLegs([offPlatform, offPlan], target, cur);
      expect(legQtyViolation(ops, cur, meta)).toBeUndefined();
    }
  });

  test('a whole-position native leg migrating to the platform: the stated size must be on the grid, the minimum is not enforced (PR #1444 review)', () => {
    // Bitget attached preset: no readable size, the request's qty becomes
    // the platform leg's base
    const whole = (qty: string): PerpProtectionLeg => ({
      ...exchangeSl,
      qty,
      origin: {
        type: 'existing',
        carrier: 'exchange',
        orderId: 'oco-1',
        seen: { triggerPrice: '60000', source: 'mark' },
      },
    });
    const cur = current({ ...curExchangeSl, quantity: undefined });
    const ops = (qty: string) => classifyLegs([whole(qty)], 'platform', cur);
    expect(ops('0.0005').map((o) => o.op)).toEqual(['migrate']);
    expect(legQtyViolation(ops('0.0005'), cur, meta)).toBe('qty_off_grid');
    // On the grid but under the minimum (a position partly closed below
    // it): still the user's existing protection, not refused
    expect(legQtyViolation(ops('0.001'), cur, meta)).toBeUndefined();
    expect(legQtyViolation(ops('0.004'), cur, meta)).toBeUndefined();
  });

  test('resting legs whose size the request changes are checked', () => {
    const cur = current(curPlatformSl, curPlanTp);
    const platformResized = { ...platformSl, qty: '0.0005' };
    expect(
      legQtyViolation(
        classifyLegs([platformResized], 'platform', cur),
        cur,
        meta,
      ),
    ).toBe('qty_below_min_size');
    const planResized = { ...planTp, qty: '0.2505' };
    for (const target of ['plan', 'platform'] as const) {
      expect(
        legQtyViolation(classifyLegs([planResized], target, cur), cur, meta),
      ).toBe('qty_off_grid');
    }
  });
});

/**
 * Two legs on one side at one price (2026-11-13, live: two 100% stop-losses
 * on a QQQ position): a request may not set a price that another same-side
 * fixed leg already has; pairs it leaves as they are don't block it
 */
describe('duplicateLegPrice', () => {
  const OTHER = '33333333-3333-4333-8333-333333333333';
  const newSl = (trigger: string): PerpProtectionLeg => ({
    ...platformSl,
    ref: `n-sl-${trigger}`,
    trigger,
    origin: { type: 'new' },
  });
  const otherPlatformSl = (trigger: string): CurrentLeg => ({
    key: `platform:${OTHER}`,
    carrier: 'platform',
    side: 'sl',
    id: OTHER,
    triggerPrice: trigger,
    execution: 'market',
    revision: 1,
  });
  const check = (
    legs: PerpProtectionLeg[],
    opts: {
      cur?: Map<string, CurrentLeg>;
      others?: CurrentLeg[];
      removals?: PerpProtectionRemoval[];
    } = {},
  ) => {
    const cur = opts.cur ?? current(curPlatformSl);
    return duplicateLegPrice({
      ops: classifyLegs(legs, 'platform', cur),
      removals: opts.removals ?? [],
      current: cur,
      others: opts.others ?? [],
    });
  };

  test('a new SL at the price of the existing one is refused; TP likewise', () => {
    expect(check([platformSl, newSl('61000')])).toEqual({
      side: 'sl',
      price: '61000',
    });
    expect(
      check([fixedTp('a', '70000', '0.5'), fixedTp('b', '70000.0', '0.5')]),
    ).toEqual({ side: 'tp', price: '70000' });
  });

  test('a new SL next to one the request does not name (read from the position) is refused', () => {
    expect(
      check([newSl('61000')], {
        cur: current(),
        others: [otherPlatformSl('61000')],
      }),
    ).toEqual({ side: 'sl', price: '61000' });
  });

  test("amending one leg onto another same-side leg's price is refused", () => {
    const moved = { ...platformSl, trigger: '62000' };
    expect(check([moved], { others: [otherPlatformSl('62000')] })).toEqual({
      side: 'sl',
      price: '62000',
    });
  });

  test('an existing pair left as it is does not block: delete one, or edit a TP', () => {
    const dupCur = current(curPlatformSl, otherPlatformSl('61000'));
    // Delete the other copy, keep this one
    expect(
      check([platformSl], {
        cur: dupCur,
        removals: [
          {
            ref: 'o',
            side: 'sl',
            origin: {
              type: 'existing',
              carrier: 'platform',
              conditionalId: OTHER,
              seen: { revision: 1 },
            },
          },
        ],
      }),
    ).toBeUndefined();
    // Both copies kept, a TP added elsewhere
    expect(
      check([platformSl, fixedTp('t', '70000', '1')], {
        cur: dupCur,
        others: [otherPlatformSl('61000')],
      }),
    ).toBeUndefined();
  });

  test('different sides, different prices, and trailing legs are fine', () => {
    expect(
      check([platformSl, fixedTp('t', '61000', '1'), newSl('60500')]),
    ).toBeUndefined();
    expect(
      check([newSl('61000')], {
        cur: current(),
        others: [{ ...otherPlatformSl('61000'), trailing: true }],
      }),
    ).toBeUndefined();
  });

  test('a leg named in the request is not counted again from `others`', () => {
    const moved = { ...platformSl, trigger: '61500' };
    expect(
      check([moved], {
        others: [
          { ...curPlatformSl, triggerPrice: '61000', execution: 'market' },
        ],
      }),
    ).toBeUndefined();
  });
});

/**
 * The order tab's row amend (#1489) sends a request naming **only that
 * row's changed native legs**, breakeven off. Walks the same pure steps
 * `setPerpPositionProtection` runs, in its order, over a position that also
 * has a sibling plan TP on the same side, an exchange SL and a platform SL
 * the request doesn't name: the named leg is amended in place on its own
 * carrier, nothing else is placed, migrated, regrouped or cancelled.
 */
describe('row-only request: a native leg amended in place, siblings untouched (#1489)', () => {
  const sibling = {
    key: 'plan:plan-2',
    carrier: 'plan' as const,
    side: 'tp' as const,
    id: 'plan-2',
    triggerPrice: '73000',
    quantity: '0.5',
    source: 'last' as const,
    execution: 'market' as const,
  };
  const live = current(curPlanTp, sibling, curExchangeSl, curPlatformSl);
  const rowReq = (
    legs: PerpProtectionLeg[],
    breakeven = false,
  ): PerpProtectionSetRequest =>
    perpProtectionSetRequest.parse({
      exchange: 'okx',
      accountId: '11111111-1111-4111-8111-111111111111',
      symbol: 'BTC-USDT-PERP',
      positionSide: 'long',
      legs,
      breakeven,
      idempotencyKey: 'ps-row',
    });
  const moved = { ...planTp, trigger: '71000' };

  test('plan TP row: target stays native, one amend, no other step', async () => {
    const req = rowReq([moved]);
    const target = decideTargetCarrier({
      legs: req.legs,
      breakeven: req.breakeven,
      backstopLive: false,
      nativeUnavailable: false,
    });
    expect(target).toBe('plan');
    expect(
      validateRequest({
        req,
        positionQty: 1,
        exchange: 'okx',
        target,
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
    const ops = classifyLegs(req.legs, target, live);
    expect(ops.map((o) => o.op)).toEqual(['amend']);
    // Only the named leg is compared; the sibling, the exchange SL and the
    // platform SL aren't even looked at
    expect(casCheck(ops, req.remove, live)).toEqual({ stale: [], gone: [] });
    expect(
      duplicateLegPrice({
        ops,
        removals: req.remove,
        current: live,
        others: [
          { ...curExchangeSl, execution: 'market' },
          { ...curPlatformSl, execution: 'market' },
        ],
      }),
    ).toBeUndefined();
    // Nothing leaves a native carrier and nothing new is written: the
    // carrier gate (runs only for writes) has nothing to judge
    expect(nativeExclusions(ops, req.remove, new Map())).toEqual(new Set());
    expect(ops.some((o) => o.op === 'place' || o.op === 'migrate')).toBe(false);
    const { io, calls } = fakeIo({});
    const items = await runProtectionPlan({
      target,
      ops,
      removals: req.remove,
      io,
    });
    expect(calls).toEqual(['amend:p-tp']);
    expect(items).toEqual([
      {
        ref: 'p-tp',
        action: 'amended',
        ok: true,
        carrier: 'plan',
      },
    ]);
  });

  test('OKX oco row, both legs changed: two in-place amends on the same order, no cancel', async () => {
    const tp: PerpProtectionLeg = {
      ...exchangeSl,
      ref: 'x-tp',
      side: 'tp',
      trigger: '71000',
      origin: {
        type: 'existing',
        carrier: 'exchange',
        orderId: 'oco-1',
        seen: { triggerPrice: '70000', quantity: '1', source: 'mark' },
      },
    };
    const sl = { ...exchangeSl, trigger: '59000' };
    const cur = current(
      {
        ...curExchangeSl,
        key: 'exchange:oco-1:tp',
        side: 'tp',
        triggerPrice: '70000',
      },
      curExchangeSl,
      sibling,
    );
    const req = rowReq([tp, sl]);
    const ops = classifyLegs(req.legs, 'plan', cur);
    expect(ops.map((o) => o.op)).toEqual(['amend', 'amend']);
    expect(casCheck(ops, req.remove, cur)).toEqual({ stale: [], gone: [] });
    const { io, calls } = fakeIo({});
    await runProtectionPlan({ target: 'plan', ops, removals: [], io });
    expect(calls).toEqual(['amend:x-tp', 'amend:x-sl']);
  });

  test('the same row with breakeven on would migrate the leg — why the row never sends it', () => {
    const req = rowReq([moved, exchangeSl], true);
    const target = decideTargetCarrier({
      legs: req.legs,
      breakeven: true,
      backstopLive: false,
      nativeUnavailable: false,
    });
    expect(target).toBe('platform');
    expect(classifyLegs(req.legs, target, live).map((o) => o.op)).toEqual([
      'migrate',
      'migrate',
    ]);
    // A TP-only row is accepted since #1645 — and would get a breakeven
    // backstop it never asked for
    expect(
      validateRequest({
        req: rowReq([moved], true),
        positionQty: 1,
        exchange: 'okx',
        target,
        tpFilled: false,
        positionSide: 'long',
      }),
    ).toBeUndefined();
  });

  test('an amend that timed out at the exchange comes back ackUnknown, not a plain failure', async () => {
    const { io } = fakeIo({});
    let amends = 0;
    const items = await runProtectionPlan({
      target: 'plan',
      ops: classifyLegs([moved], 'plan', live),
      removals: [],
      io: {
        ...io,
        amendNative: async () => {
          amends += 1;
          return nativeAmendStep({
            ok: false,
            error: 'exchange upstream error',
            ackUnknown: true,
          });
        },
      },
    });
    // Sent once: an unknown outcome is never retried
    expect(amends).toBe(1);
    expect(items).toEqual([
      {
        ref: 'p-tp',
        action: 'amended',
        ok: false,
        carrier: 'plan',
        error: 'exchange upstream error',
        ackUnknown: true,
      },
    ]);
  });

  test('nativeAmendStep keeps ackUnknown and only that', () => {
    expect(nativeAmendStep({ ok: true })).toEqual({ ok: true });
    expect(nativeAmendStep({ ok: false, error: 'order_gone' })).toEqual({
      ok: false,
      error: 'order_gone',
    });
    expect(
      nativeAmendStep({ ok: false, error: 'x', ackUnknown: true }),
    ).toEqual({ ok: false, error: 'x', ackUnknown: true });
  });
});

/**
 * #1553: the perp editor's half of an unknown migration cancel — which
 * cancel results count as unknown, and how the read-back finds the original
 */
describe('native cancel outcome and read-back (#1553)', () => {
  test('a 5xx cancel is unknown; 4xx are definite; success is success', () => {
    expect(nativeCancelStep({ ok: true })).toEqual({ ok: true });
    expect(
      nativeCancelStep({ ok: false, status: 502, error: 'timeout' }),
    ).toEqual({ ok: false, error: 'timeout', ackUnknown: true });
    expect(
      nativeCancelStep({ ok: false, status: 422, error: 'order_gone' }),
    ).toEqual({ ok: false, error: 'order_gone' });
    expect(
      nativeCancelStep({
        ok: false,
        status: 422,
        error: 'cancel_not_supported',
      }),
    ).toEqual({ ok: false, error: 'cancel_not_supported' });
  });

  test('attached order: only its own legs on this position count; a side it lost is gone', () => {
    const groups = [
      {
        symbol: 'BTC-USDT-PERP',
        positionSide: 'long' as const,
        legs: [
          {
            leg: 'stopLoss' as const,
            orderId: 'oco-1',
            triggerPrice: '70000',
            source: 'mark' as const,
            execution: 'market' as const,
          },
          {
            leg: 'takeProfit' as const,
            orderId: 'oco-2',
            triggerPrice: '90000',
            source: 'mark' as const,
            execution: 'market' as const,
          },
        ],
      },
      {
        symbol: 'BTC-USDT-PERP',
        positionSide: 'short' as const,
        legs: [
          {
            leg: 'takeProfit' as const,
            orderId: 'oco-1',
            triggerPrice: '60000',
            source: 'mark' as const,
            execution: 'market' as const,
          },
        ],
      },
    ];
    const left = (sides: ('tp' | 'sl')[]) => [
      ...attachedSidesLeft({
        groups,
        symbol: 'BTC-USDT-PERP',
        positionSide: 'long',
        orderId: 'oco-1',
        sides,
      }),
    ];
    expect(left(['sl'])).toEqual(['sl']);
    // Its TP is gone on this position (the short's leg with the same id is
    // another position)
    expect(left(['tp', 'sl'])).toEqual(['sl']);
    expect(
      attachedSidesLeft({
        groups: [],
        symbol: 'BTC-USDT-PERP',
        positionSide: 'long',
        orderId: 'oco-1',
        sides: ['tp', 'sl'],
      }).size,
    ).toBe(0);
  });

  test('plan order: still active → its sides; triggered or not listed → gone', () => {
    const plans = (status: string) => [
      { conditionalOrderId: 'plan-9', status },
    ];
    expect([
      ...planSidesLeft({
        plans: plans('active'),
        planOrderId: 'plan-9',
        sides: ['sl'],
      }),
    ]).toEqual(['sl']);
    expect(
      planSidesLeft({
        plans: plans('triggered'),
        planOrderId: 'plan-9',
        sides: ['sl'],
      }).size,
    ).toBe(0);
    expect(
      planSidesLeft({ plans: [], planOrderId: 'plan-9', sides: ['sl'] }).size,
    ).toBe(0);
  });
});

describe('migrateUnknownAlert (#1589)', () => {
  const leg = (ref: string, origin: unknown) =>
    ({
      ref,
      side: 'tp',
      kind: 'fixed',
      trigger: '2000',
      qty: '0.01',
      exec: { type: 'market' },
      src: 'mark',
      origin,
    }) as never;
  test('names each pair, native and platform side; nothing to say without migrate_unknown', () => {
    const legs = [
      leg('a', {
        type: 'existing',
        carrier: 'plan',
        planOrderId: 'p1',
        seen: { triggerPrice: '2000' },
      }),
      leg('b', { type: 'new' }),
    ];
    const msg = migrateUnknownAlert({
      account: 'acc',
      symbol: 'ETH-USDT-PERP',
      legs,
      items: [
        { ref: 'a', error: 'migrate_unknown', id: 'c1' },
        { ref: 'b', id: 'c2' },
      ],
    });
    expect(msg?.startsWith('[ALERT][perp-protection] migrate_unknown')).toBe(
      true,
    );
    expect(msg).toContain('a(tp qty=0.01) native=plan:p1 platform=c1');
    expect(msg).not.toContain('c2');
    expect(
      migrateUnknownAlert({
        account: 'acc',
        symbol: 'ETH-USDT-PERP',
        legs,
        items: [{ ref: 'b', id: 'c2' }],
      }),
    ).toBeUndefined();
  });
});
