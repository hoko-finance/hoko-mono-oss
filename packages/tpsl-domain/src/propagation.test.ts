import { describe, expect, test } from 'bun:test';
import { schema } from '@hoko/db';
import type { ConditionalSpec, OptionTpslRule, TpslRule } from '@hoko/schemas';
import {
  applyPropagationItem,
  effectiveKeepExisting,
  inheritBaseQty,
  isSameShape,
  legsMatchSpecs,
  nextRunStatus,
  specHashOf,
} from './propagation';

const rule = (over: Partial<TpslRule> = {}): TpslRule =>
  ({
    triggerType: 'market_trigger',
    triggerPriceSource: 'premium',
    value: '30',
    execution: 'limit',
    ...over,
  }) as TpslRule;

/**
 * Stored strategies are rule lists (#1491); isSameShape compares their
 * lowered single-leg views
 */
const fixed = (
  side: 'tp' | 'sl',
  over: Partial<Extract<OptionTpslRule, { kind: 'fixed' }>> = {},
): OptionTpslRule => ({
  kind: 'fixed',
  side,
  basis: 'change',
  value: '30',
  ratio: '100',
  exec: 'limit',
  source: 'premium',
  ...over,
});
const strat = (...optionRules: OptionTpslRule[]) => ({
  breakevenAfterTp: false,
  optionRules,
});

describe('isSameShape: same shape amends per leg, any shape change rebinds', () => {
  test('changing only the trigger pct = same shape', () => {
    expect(
      isSameShape(
        strat(fixed('tp', { value: '30' })),
        strat(fixed('tp', { value: '50' })),
      ),
    ).toBe(true);
  });

  test('changing only the limit offset = same shape', () => {
    expect(
      isSameShape(
        strat(fixed('sl', { offsetPct: '1' })),
        strat(fixed('sl', { offsetPct: '2' })),
      ),
    ).toBe(true);
  });

  test('execution mode changed = shape change', () => {
    expect(
      isSameShape(
        strat(fixed('tp', { exec: 'limit' })),
        strat(fixed('tp', { exec: 'market' })),
      ),
    ).toBe(false);
  });

  test('adding / removing a leg = shape change', () => {
    expect(
      isSameShape(strat(fixed('tp')), strat(fixed('tp'), fixed('sl'))),
    ).toBe(false);
  });

  test('breakeven toggle changed = shape change (group linkage a single-leg amend cannot express)', () => {
    const base = [
      fixed('tp', { ratio: '50', exec: 'market' }),
      fixed('tp', { value: '60', ratio: '50', exec: 'market' }),
      fixed('sl', { exec: 'market' }),
    ];
    expect(isSameShape(strat(...base), strat(...base))).toBe(true);
    expect(
      isSameShape(
        strat(...base),
        strat(...base, { kind: 'breakeven', side: 'sl' }),
      ),
    ).toBe(false);
  });

  test('staged stage count or stage ratios changed = shape change (cross-row invariant)', () => {
    const staged = (ratios: string[]) =>
      strat(
        ...ratios.map((ratio, i) =>
          fixed('tp', { value: String(20 * (i + 1)), ratio, exec: 'market' }),
        ),
      );
    expect(isSameShape(staged(['50', '50']), staged(['50', '50']))).toBe(true);
    expect(isSameShape(staged(['50', '50']), staged(['30', '70']))).toBe(false);
    expect(isSameShape(staged(['50', '50']), staged(['30', '30', '40']))).toBe(
      false,
    );
  });

  test('trigger source changed = shape change (changing source means replacing the leg)', () => {
    expect(
      isSameShape(
        strat(fixed('sl', { source: 'premium' })),
        strat(fixed('sl', { source: 'spot' })),
      ),
    ).toBe(false);
  });

  test('a run still in the retired single-leg format reads as empty (#1491 phase ④)', () => {
    // Both sides empty compare equal; against a real list it is a reshape
    expect(
      isSameShape(
        { takeProfit: rule(), breakevenAfterTp: false },
        strat(fixed('tp')),
      ),
    ).toBe(false);
  });
});

describe('specHashOf: counts only user changes, not engine runtime progress (#503)', () => {
  const legs = [
    {
      id: 'a',
      spec: {
        kind: 'tp',
        ratioPct: '100',
        anchorPremium: '0.02',
        trigger: { source: 'premium', direction: 'risesTo', price: '0.03' },
      },
      revision: 3,
      specHistory: [{ actor: 'system' }],
    },
    { id: 'b', spec: { kind: 'sl', ratioPct: '100' }, revision: 1 },
  ];
  test('order-independent', () => {
    expect(specHashOf(legs)).toBe(specHashOf([...legs].reverse()));
  });
  test('revision changed (state progress / trailing extreme / ratchet) → fingerprint unchanged', () => {
    expect(specHashOf(legs)).toBe(
      specHashOf([
        { ...legs[0], revision: 9 } as (typeof legs)[0],
        legs[1] as (typeof legs)[0],
      ]),
    );
  });
  test('fill-driven re-anchoring changed anchor and trigger price → fingerprint unchanged', () => {
    expect(specHashOf(legs)).toBe(
      specHashOf([
        {
          ...legs[0],
          spec: {
            ...legs[0]!.spec,
            anchorPremium: '0.018',
            trigger: { ...legs[0]!.spec.trigger, price: '0.027' },
          },
        } as (typeof legs)[0],
        legs[1] as (typeof legs)[0],
      ]),
    );
  });
  test('user amend (one more specHistory entry with actor=user) → fingerprint changes', () => {
    expect(specHashOf(legs)).not.toBe(
      specHashOf([
        {
          ...legs[0],
          specHistory: [{ actor: 'system' }, { actor: 'user' }],
        } as (typeof legs)[0],
        legs[1] as (typeof legs)[0],
      ]),
    );
  });
  test('user-amendable fields (ratio / execution mode) changed → fingerprint changes', () => {
    expect(specHashOf(legs)).not.toBe(
      specHashOf([
        {
          ...legs[0],
          spec: { ...legs[0]!.spec, ratioPct: '50' },
        } as (typeof legs)[0],
        legs[1] as (typeof legs)[0],
      ]),
    );
  });
});

describe('run terminal-state computation (slot-holding set = retryable set)', () => {
  test('no pending and no failed → done', () => {
    expect(nextRunStatus({ pending: 0, failed: 0 })).toBe('done');
  });
  test('an all-skipped run must also converge to done (otherwise it holds the slot forever)', () => {
    expect(nextRunStatus({ pending: 0, failed: 0 })).toBe('done');
  });
  test('still pending (left by the circuit breaker) or failed → partial (retryable)', () => {
    expect(nextRunStatus({ pending: 20, failed: 0 })).toBe('partial');
    expect(nextRunStatus({ pending: 0, failed: 3 })).toBe('partial');
  });
});

/**
 * **Terminal states must be persisted** (blocker-level regression).
 *
 * The consequence of skipped not writing the item row isn't "one audit
 * entry fewer": the item stays pending forever → `nextRunStatus` always
 * yields partial → the template's propagation slot
 * (`template_propagations_active_uq`) is held permanently, the user can't
 * create a new run, and retry just skips the same orders again.
 *
 * Two kinds of check, both must be asserted:
 * - `source_changed`, only detected inside the locked transaction:
 *   persisted **in the same transaction** (`persisted: true`);
 * - Rejected by pre-checks (exchange-side attached / legs already in
 *   flight): never entered a transaction, so `persisted` must be falsy and
 *   the worker writes it with the fencing condition — conflating the two
 *   would miss one of them.
 */
describe('applyPropagationItem: every terminal state must be persisted', () => {
  const ORDER = {
    id: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    exchangeAccountId: '33333333-3333-4333-8333-333333333333',
    exchange: 'okx',
    symbol: 'BTC-USD-260101-100000-C',
    filledQuantity: '1',
    avgFillPrice: '0.02',
    price: '0.02',
    templateId: null,
    templateVersion: 1,
    tpsl: null as unknown,
  };

  /**
   * Minimal drizzle stand-in: covers only the four entry points this
   * execution body actually calls
   */
  function stubDb(
    order: Record<string, unknown>,
    legs: Record<string, unknown>[],
    opts?: { triggering?: boolean },
  ) {
    const itemUpdates: Record<string, unknown>[] = [];
    const legUpdates: Record<string, unknown>[] = [];
    let txExecuteCalls = 0;
    const tx = {
      execute: async () => {
        txExecuteCalls += 1;
        // Raw SQL inside the transaction, in order: ① fence liveness check
        // (for share) → one row; ② live legs FOR UPDATE → the leg set;
        // ③ triggered-leg probe → none by default; ④ attribution write-back to
        // orders (return value unused)
        if (txExecuteCalls === 1) return [{ ok: 1 }];
        if (txExecuteCalls === 2) return legs;
        if (txExecuteCalls === 3) return opts?.triggering ? [{ ok: 1 }] : [];
        return [];
      },
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            // Only collect item-row writes (leg amend/cancel goes through
            // the same update chain)
            if (table === schema.templatePropagationItems) {
              itemUpdates.push(values);
            }
            if (table === schema.conditionalOrders) legUpdates.push(values);
            const rows = [{ id: 'row-1' }];
            return Object.assign(Promise.resolve(rows), {
              returning: async () => rows,
            });
          },
        }),
      }),
      insert: () => ({ values: async () => [] }),
    };
    const db = {
      query: { orders: { findFirst: async () => order } },
      // hasInFlightChildOrders: no placed child orders in flight
      execute: async () => [],
      transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
    };
    return { db, itemUpdates, legUpdates };
  }

  const deps = {
    withLocks: async (
      _a: unknown,
      fn: () => Promise<unknown>,
    ): Promise<{ acquired: boolean; value?: unknown }> => ({
      acquired: true,
      value: await fn(),
    }),
    planLegs: async () => ({
      specs: [
        {
          kind: 'tp',
          trigger: { source: 'premium', direction: 'risesTo', price: '0.03' },
          execution: { type: 'market' },
          ratioPct: '100',
          anchorPremium: '0.02',
        },
      ],
    }),
    newClientOrderId: () => 'hktest01',
  };

  test('source_changed: persists skipped in the same transaction as the leg change (persisted)', async () => {
    const legs = [
      {
        id: 'leg-1',
        spec: { kind: 'tp' },
        revision: 7,
        status: 'active',
        kind: 'tp',
      },
    ];
    const { db, itemUpdates } = stubDb(ORDER, legs);
    const outcome = await applyPropagationItem(db as never, deps as never, {
      runId: '44444444-4444-4444-8444-444444444444',
      localOrderId: ORDER.id,
      itemId: '55555555-5555-4555-8555-555555555555',
      toVersion: 4,
      targetRules: { breakevenAfterTp: false },
      frozenMode: 'amend',
      // Frozen fingerprint doesn't match the current legs = the user changed
      // this order after the run was created
      sourceSpecHash: 'stale-hash',
      fence: { leaseToken: 'tok', epoch: 3 },
    });
    expect(outcome.status).toBe('skipped');
    expect(outcome.error).toBe('source_changed');
    expect(outcome.persisted).toBe(true);
    expect(itemUpdates).toEqual([
      {
        status: 'skipped',
        error: 'source_changed',
        updatedAt: expect.any(Date),
      },
    ]);
  });

  test('pre-skipped (exchange-side attached): never entered the transaction, persisted is false → the worker writes it later', async () => {
    const { db, itemUpdates } = stubDb(
      {
        ...ORDER,
        tpsl: { attached: [{ leg: 'takeProfit', triggerPrice: '1' }] },
      },
      [],
    );
    const outcome = await applyPropagationItem(db as never, deps as never, {
      runId: '44444444-4444-4444-8444-444444444444',
      localOrderId: ORDER.id,
      itemId: '55555555-5555-4555-8555-555555555555',
      toVersion: 4,
      targetRules: { breakevenAfterTp: false },
      frozenMode: 'amend',
    });
    expect(outcome.status).toBe('skipped');
    expect(outcome.error).toBe('exchange_attached_tpsl');
    expect(outcome.persisted).toBeFalsy();
    expect(itemUpdates).toEqual([]);
  });

  test('succeeded: persists succeeded in the same transaction (persisted)', async () => {
    const legs = [
      {
        id: 'leg-1',
        spec: { kind: 'tp' },
        revision: 7,
        status: 'active',
        kind: 'tp',
      },
    ];
    const { db, itemUpdates } = stubDb(ORDER, legs);
    const outcome = await applyPropagationItem(db as never, deps as never, {
      runId: '44444444-4444-4444-8444-444444444444',
      localOrderId: ORDER.id,
      itemId: '55555555-5555-4555-8555-555555555555',
      toVersion: 4,
      targetRules: { breakevenAfterTp: false },
      frozenMode: 'amend',
      fence: { leaseToken: 'tok', epoch: 3 },
    });
    expect(outcome.status).toBe('succeeded');
    expect(outcome.persisted).toBe(true);
    expect(itemUpdates.some((u) => u.status === 'succeeded')).toBe(true);
  });

  /**
   * `triggered` legs: the executor has already CASed the status and is
   * blocked on the `lock:close` held by the propagation worker, with its
   * child order not yet persisted. The under-lock `FOR UPDATE` only covers
   * pending/active and misses it — amending/rebinding as usual would make the
   * old and new protection sets each close once.
   * Recorded as failed (retryable), not skipped (terminal).
   */
  test('leg currently triggering: leg untouched, records failed for retry', async () => {
    const legs = [
      {
        id: 'leg-1',
        spec: { kind: 'tp' },
        revision: 7,
        status: 'active',
        kind: 'tp',
      },
    ];
    const { db, itemUpdates } = stubDb(ORDER, legs, { triggering: true });
    const outcome = await applyPropagationItem(db as never, deps as never, {
      runId: '44444444-4444-4444-8444-444444444444',
      localOrderId: ORDER.id,
      itemId: '55555555-5555-4555-8555-555555555555',
      toVersion: 4,
      targetRules: { breakevenAfterTp: false },
      frozenMode: 'amend',
      fence: { leaseToken: 'tok', epoch: 3 },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toBe('tpsl_legs_triggering');
    // Nothing written in the transaction (the worker writes the terminal
    // state with fencing)
    expect(itemUpdates).toEqual([]);
  });

  /**
   * #1487: the breakeven floor is engine-owned (`state.breakevenFloor`) and
   * template propagation no longer clears it — engine combines it with the
   * new trigger price on read. Propagation never writes the state column.
   */
  describe('breakeven state across a template edit (#1487)', () => {
    const slPlanDeps = (price: string, trailing = false) => ({
      ...deps,
      planLegs: async () => ({
        specs: [
          {
            kind: 'sl',
            trigger: {
              source: 'premium',
              direction: trailing ? 'risesTo' : 'fallsTo',
              ...(trailing ? {} : { price }),
            },
            execution: { type: 'market' },
            ratioPct: '100',
            ...(trailing
              ? { trailing: { activationPrice: price, callbackPct: '10' } }
              : {}),
            anchorPremium: '0.02',
            breakevenAfterTp: true,
          },
        ],
      }),
    });
    const slLeg = (state: Record<string, unknown>, trailing = false) => ({
      id: 'leg-sl',
      spec: {
        kind: 'sl',
        trigger: { source: 'premium', direction: 'fallsTo', price: '0.015' },
        ...(trailing
          ? { trailing: { activationPrice: '0.015', callbackPct: '10' } }
          : {}),
        breakevenAfterTp: true,
      },
      revision: 4,
      status: 'active',
      kind: 'sl',
      state,
    });
    const run = async (
      leg: Record<string, unknown>,
      planDeps: unknown,
    ): Promise<Record<string, unknown>[]> => {
      const { db, legUpdates } = stubDb(ORDER, [leg]);
      const outcome = await applyPropagationItem(
        db as never,
        planDeps as never,
        {
          runId: '44444444-4444-4444-8444-444444444444',
          localOrderId: ORDER.id,
          itemId: '55555555-5555-4555-8555-555555555555',
          toVersion: 4,
          targetRules: { breakevenAfterTp: true },
          frozenMode: 'amend',
          fence: { leaseToken: 'tok', epoch: 3 },
        },
      );
      expect(outcome.status).toBe('succeeded');
      return legUpdates.filter((u) => 'spec' in u);
    };

    test('new-shape fixed SL: spec replaced, state not written (floor and applied survive)', async () => {
      const writes = await run(
        slLeg({ breakevenApplied: true, breakevenFloor: '0.0201' }),
        slPlanDeps('0.012'),
      );
      expect(writes).toHaveLength(1);
      expect('state' in (writes[0] ?? {})).toBe(false);
    });

    test('trailing SL: its floor is untouched by a new activation price', async () => {
      const writes = await run(
        slLeg({ breakevenApplied: true, breakevenFloor: '0.0201' }, true),
        slPlanDeps('0.025', true),
      );
      expect(writes).toHaveLength(1);
      expect('state' in (writes[0] ?? {})).toBe(false);
      // The planned trailing spec carries no activation copy in trigger
      const spec = writes[0]?.spec as { trigger?: { price?: string } };
      expect(spec.trigger?.price).toBeUndefined();
    });
  });

  /**
   * #734: after legacy option trailing stops are recomputed as tracked from
   * entry, the new hard-stop line is already crossed by the current price
   * (engine's planLegs flags it in keepExisting) — this leg **keeps its
   * original spec unswitched** (the user decided: no immediate close) while
   * the other legs are changed; rebind is all or nothing, so any such leg
   * leaves the whole order untouched.
   */
  describe('keepExisting: legs whose new hard stop line is already crossed stay as they are (#734)', () => {
    const trailLeg = {
      id: 'leg-sl',
      spec: {
        kind: 'sl',
        trigger: { source: 'premium', direction: 'risesTo', price: '0.024' },
        trailing: { activationPrice: '0.024', callbackPct: '10' },
      },
      revision: 3,
      status: 'active',
      kind: 'sl',
      state: {},
    };
    const tpLeg = {
      id: 'leg-tp',
      spec: { kind: 'tp' },
      revision: 5,
      status: 'active',
      kind: 'tp',
    };
    const keepDeps = {
      ...deps,
      planLegs: async () => ({
        specs: [
          {
            kind: 'tp',
            trigger: { source: 'premium', direction: 'risesTo', price: '0.03' },
            execution: { type: 'market' },
            ratioPct: '100',
            anchorPremium: '0.02',
          },
          {
            kind: 'sl',
            trigger: { source: 'premium', direction: 'risesTo', price: '0.02' },
            execution: { type: 'market' },
            ratioPct: '100',
            trailing: {
              activationPrice: '0.02',
              callbackPct: '10',
              hardStopPrice: '0.018',
            },
            anchorPremium: '0.02',
          },
        ],
        keepExisting: [{ kind: 'sl', reason: 'hard_stop_crossed' }],
      }),
    };
    const args = {
      runId: '44444444-4444-4444-8444-444444444444',
      localOrderId: ORDER.id,
      itemId: '55555555-5555-4555-8555-555555555555',
      toVersion: 4,
      targetRules: { breakevenAfterTp: false },
      fence: { leaseToken: 'tok', epoch: 3 },
    };

    test('amend: TP amended as usual, not one byte written to the SL leg, the item keeps the skip reason', async () => {
      const { db, legUpdates } = stubDb(ORDER, [tpLeg, trailLeg]);
      const outcome = await applyPropagationItem(
        db as never,
        keepDeps as never,
        { ...args, frozenMode: 'amend' },
      );
      expect(outcome.status).toBe('succeeded');
      // Only the TP leg was changed (update carrying spec)
      const specWrites = legUpdates.filter((u) => 'spec' in u);
      expect(specWrites).toHaveLength(1);
      expect((specWrites[0]?.spec as { kind?: string } | undefined)?.kind).toBe(
        'tp',
      );
      expect(JSON.stringify(outcome)).toContain('hard_stop_crossed');
    });

    test('rebind (frozen): whole order failed, old legs left as they are', async () => {
      const { db, legUpdates } = stubDb(ORDER, [tpLeg, trailLeg]);
      const outcome = await applyPropagationItem(
        db as never,
        keepDeps as never,
        { ...args, frozenMode: 'rebind' },
      );
      expect(outcome.status).toBe('failed');
      expect(outcome.error).toBe('keep_existing:hard_stop_crossed');
      expect(legUpdates).toEqual([]);
    });

    /**
     * #744: when the live leg already carries the same hard-stop line
     * (already tracked from entry, stop untouched this time), a
     * hard_stop_unverified flagged because market data was unavailable must
     * not block this order — this propagation doesn't move that line at all.
     */
    const sameLineLeg = {
      ...trailLeg,
      spec: {
        ...trailLeg.spec,
        trailing: {
          activationPrice: '0.02',
          callbackPct: '10',
          hardStopPrice: '0.0180',
        },
      },
    };
    const unverifiedDeps = {
      ...keepDeps,
      planLegs: async () => ({
        ...(await keepDeps.planLegs()),
        keepExisting: [{ kind: 'sl', reason: 'hard_stop_unverified' }],
      }),
    };

    test('amend: an SL leg on the same line is amended as usual, no skip reason left (#744)', async () => {
      const { db, legUpdates } = stubDb(ORDER, [tpLeg, sameLineLeg]);
      const outcome = await applyPropagationItem(
        db as never,
        unverifiedDeps as never,
        { ...args, frozenMode: 'amend' },
      );
      expect(outcome.status).toBe('succeeded');
      expect(legUpdates.filter((u) => 'spec' in u)).toHaveLength(2);
      expect(JSON.stringify(outcome)).not.toContain('hard_stop_unverified');
    });

    test('rebind: an SL leg on the same line no longer turns the whole order into keep_existing (#744)', async () => {
      const { db } = stubDb(ORDER, [tpLeg, sameLineLeg]);
      const outcome = await applyPropagationItem(
        db as never,
        unverifiedDeps as never,
        { ...args, frozenMode: 'rebind' },
      );
      expect(outcome.error ?? '').not.toContain('keep_existing');
    });

    test('rebind: still fails the whole order when the managed leg uses old semantics (no line)', async () => {
      const { db, legUpdates } = stubDb(ORDER, [tpLeg, trailLeg]);
      const outcome = await applyPropagationItem(
        db as never,
        unverifiedDeps as never,
        { ...args, frozenMode: 'rebind' },
      );
      expect(outcome.status).toBe('failed');
      expect(outcome.error).toBe('keep_existing:hard_stop_unverified');
      expect(legUpdates).toEqual([]);
    });
  });
});

describe('effectiveKeepExisting: keeps only legs that would really change their line (#744)', () => {
  const sl = (hardStopPrice?: string, stageIndex?: number) =>
    ({
      kind: 'sl',
      trigger: { source: 'premium', direction: 'risesTo', price: '0.02' },
      execution: { type: 'market' },
      ratioPct: '100',
      trailing: {
        activationPrice: '0.02',
        callbackPct: '10',
        ...(hardStopPrice !== undefined ? { hardStopPrice } : {}),
      },
      ...(stageIndex !== undefined ? { stageIndex } : {}),
    }) as ConditionalSpec;
  const keep = [{ kind: 'sl' as const, reason: 'hard_stop_unverified' }];

  test('managed leg on the same line (equal value suffices) → removed', () => {
    expect(
      effectiveKeepExisting(
        keep,
        [{ kind: 'sl', spec: sl('0.0180') }],
        [sl('0.018')],
      ),
    ).toEqual([]);
  });

  test('managed leg without a line (old semantics switching) / different line / no matching managed leg → kept', () => {
    expect(
      effectiveKeepExisting(keep, [{ kind: 'sl', spec: sl() }], [sl('0.018')]),
    ).toEqual(keep);
    expect(
      effectiveKeepExisting(
        keep,
        [{ kind: 'sl', spec: sl('0.019') }],
        [sl('0.018')],
      ),
    ).toEqual(keep);
    expect(effectiveKeepExisting(keep, [], [sl('0.018')])).toEqual(keep);
  });

  test('legs matched by kind + stageIndex: the same line on another stage does not count', () => {
    expect(
      effectiveKeepExisting(
        [{ kind: 'sl', stageIndex: 1, reason: 'hard_stop_crossed' }],
        [{ kind: 'sl', spec: sl('0.018', 0) }],
        [sl('0.018', 1)],
      ),
    ).toHaveLength(1);
  });
});

describe('legsMatchSpecs: decides amend vs rebind by the actual shape of the managed legs (#501)', () => {
  const spec = (
    kind: 'tp' | 'sl',
    over: Record<string, unknown> = {},
  ): ConditionalSpec =>
    ({
      kind,
      trigger: { source: 'premium', direction: 'risesTo', price: '0.03' },
      execution: { type: 'market' },
      ratioPct: '100',
      anchorPremium: '0.02',
      ...over,
    }) as unknown as ConditionalSpec;
  const leg = (kind: 'tp' | 'sl', over: Record<string, unknown> = {}) => ({
    kind,
    spec: spec(kind, over),
  });

  test('same shape, only trigger price changed: amend', () => {
    expect(
      legsMatchSpecs(
        [leg('tp'), leg('sl')],
        [spec('tp', { trigger: { price: '0.05' } }), spec('sl')],
      ),
    ).toBe(true);
  });

  test('v2 single-stage tp(100%) → two stages [50,50]: shape change', () => {
    expect(
      legsMatchSpecs(
        [leg('tp')],
        [
          spec('tp', { stageIndex: 0, ratioPct: '50' }),
          spec('tp', { stageIndex: 1, ratioPct: '50' }),
        ],
      ),
    ).toBe(false);
  });

  test('two stages [50,50] → single stage: shape change', () => {
    expect(
      legsMatchSpecs(
        [
          leg('tp', { stageIndex: 0, ratioPct: '50' }),
          leg('tp', { stageIndex: 1, ratioPct: '50' }),
        ],
        [spec('tp')],
      ),
    ).toBe(false);
  });

  test('same stage count but ratio vector changed: shape change', () => {
    expect(
      legsMatchSpecs(
        [
          leg('tp', { stageIndex: 0, ratioPct: '50' }),
          leg('tp', { stageIndex: 1, ratioPct: '50' }),
        ],
        [
          spec('tp', { stageIndex: 0, ratioPct: '30' }),
          spec('tp', { stageIndex: 1, ratioPct: '70' }),
        ],
      ),
    ).toBe(false);
  });

  test('fixed ↔ trailing, market ↔ limit: shape change', () => {
    expect(
      legsMatchSpecs(
        [leg('tp')],
        [
          spec('tp', {
            trailing: { activationPrice: '0.03', callbackPct: '5' },
          }),
        ],
      ),
    ).toBe(false);
    expect(
      legsMatchSpecs(
        [leg('tp')],
        [spec('tp', { execution: { type: 'limit' } })],
      ),
    ).toBe(false);
  });

  test('adding / removing legs: shape change', () => {
    expect(legsMatchSpecs([leg('tp')], [spec('tp'), spec('sl')])).toBe(false);
    expect(legsMatchSpecs([leg('tp'), leg('sl')], [spec('tp')])).toBe(false);
  });

  test('stored leg specs missing execution mode/ratio are not compared using defaults', () => {
    expect(
      legsMatchSpecs([{ kind: 'tp', spec: { kind: 'tp' } }], [spec('tp')]),
    ).toBe(true);
  });
});

describe('inheritBaseQty: propagation/rebind replacing the whole spec carries the frozen batch base (batch five item 4)', () => {
  const spec = (kind: 'tp' | 'sl', over: Record<string, unknown> = {}) =>
    ({
      kind,
      trigger: { source: 'mark', direction: 'risesTo', price: '100' },
      execution: { type: 'market' },
      ratioPct: '100',
      ...over,
    }) as unknown as ConditionalSpec;

  test('managed leg has baseQty, new spec does not: filled in one by one', () => {
    const out = inheritBaseQty(
      [{ spec: spec('tp', { baseQty: '0.5' }) }, { spec: spec('sl') }],
      [spec('tp'), spec('sl')],
    );
    expect(out.map((s) => (s as { baseQty?: string }).baseQty)).toEqual([
      '0.5',
      '0.5',
    ]);
  });
  test('new specs with their own baseQty are not overwritten; those whose managed leg has none (option / whole-order base) returned unchanged', () => {
    const out = inheritBaseQty(
      [{ spec: spec('tp', { baseQty: '0.5' }) }],
      [spec('tp', { baseQty: '0.3' })],
    );
    expect((out[0] as { baseQty?: string }).baseQty).toBe('0.3');
    const specs = [spec('tp'), spec('sl')];
    expect(inheritBaseQty([{ spec: spec('tp') }], specs)).toBe(specs);
  });
  test('ledger shrink start point and batch travel with the base (Issue #521): losing the start point stops the new leg from shrinking', () => {
    const out = inheritBaseQty(
      [
        {
          spec: spec('sl', {
            baseQty: '0.4',
            baseManualClosed: '0.1',
            baseLotId: '00000000-0000-4000-8000-000000000001',
          }),
        },
      ],
      [spec('tp'), spec('sl')],
    );
    for (const s of out) {
      expect(s).toMatchObject({
        baseQty: '0.4',
        baseManualClosed: '0.1',
        baseLotId: '00000000-0000-4000-8000-000000000001',
      });
    }
  });
});

describe('legsMatchSpecs: the breakeven backstop is reconciled apart from the shape (#1488)', () => {
  const stage = (kind: 'tp' | 'sl', stageIndex: number, ratioPct: string) =>
    ({
      kind,
      trigger: { source: 'premium', direction: 'risesTo', price: '0.06' },
      execution: { type: 'market' },
      ratioPct,
      stageIndex,
      anchorPremium: '0.05',
    }) as ConditionalSpec;
  const backstop = {
    kind: 'sl',
    role: 'breakevenBackstop',
    trigger: { source: 'premium', direction: 'fallsTo' },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '0.05',
    breakevenAfterTp: true,
  } as ConditionalSpec;
  const user = [
    stage('tp', 0, '50'),
    stage('tp', 1, '50'),
    stage('sl', 0, '25'),
  ];
  const live = (specs: ConditionalSpec[]) =>
    specs.map((s) => ({ kind: s.kind as 'tp' | 'sl', spec: s }));

  test('an order placed before the backstop existed still amends (no rebind, no lost TP fill)', () => {
    expect(legsMatchSpecs(live(user), [...user, backstop])).toBe(true);
  });

  test('breakeven turned off: live backstop, none planned → still amends (cancelled apart)', () => {
    expect(legsMatchSpecs(live([...user, backstop]), user)).toBe(true);
  });

  test('a backstop never stands in for a missing user stop', () => {
    const { stageIndex: _drop, ...single } = stage('sl', 0, '100') as {
      stageIndex?: number;
    } & ConditionalSpec;
    expect(
      legsMatchSpecs(live([...user.slice(0, 2), backstop]), [
        ...user.slice(0, 2),
        single as ConditionalSpec,
      ]),
    ).toBe(false);
  });
});
