import { describe, expect, test } from 'bun:test';
import type { ConditionalSpec, PerpInflightLeg } from '@hoko/schemas';
import {
  changedFields,
  inflightCas,
  patchedSpec,
  planInflightPlatform,
  validateInflight,
} from './perp-inflight-protection-plan';

/**
 * Pure part of the in-flight protection set (#1666): the full-coverage CAS,
 * direction against the anchor, the platform encoding and the
 * keep / amend split. The DB / exchange half is tests/perp-inflight-protection.
 */

const COND = '22222222-2222-4222-8222-222222222222';
const leg = (p: Partial<PerpInflightLeg> = {}): PerpInflightLeg => ({
  ref: 'l',
  side: 'tp',
  kind: 'fixed',
  trigger: '2200',
  ratioPct: '100',
  exec: { type: 'market' },
  src: 'last',
  origin: { type: 'new' },
  ...p,
});

describe('inflightCas', () => {
  const cur = {
    native: [
      { side: 'sl' as const, triggerPrice: '1800', source: 'mark' as const },
    ],
    platform: [
      { id: COND, revision: 3, status: 'pending', spec: {} as ConditionalSpec },
    ],
  };

  test('every current leg named with matching seen → clean', () => {
    expect(
      inflightCas(
        {
          legs: [
            leg({
              side: 'sl',
              trigger: '1700',
              origin: {
                type: 'existing',
                carrier: 'native',
                seen: { triggerPrice: '1800.0', source: 'mark' },
              },
            }),
          ],
          remove: [
            {
              ref: 'r',
              side: 'tp',
              origin: {
                type: 'existing',
                carrier: 'platform',
                conditionalId: COND,
                seen: { revision: 3 },
              },
            },
          ],
        },
        cur,
      ),
    ).toEqual({ stale: [], gone: [] });
  });

  test('changed elsewhere → stale ref; gone → gone ref; unnamed → stale key', () => {
    const r = inflightCas(
      {
        legs: [
          leg({
            ref: 'a',
            side: 'sl',
            origin: {
              type: 'existing',
              carrier: 'native',
              seen: { triggerPrice: '1790' },
            },
          }),
          leg({
            ref: 'b',
            origin: {
              type: 'existing',
              carrier: 'native',
              seen: { triggerPrice: '2200' },
            },
          }),
        ],
        remove: [],
      },
      cur,
    );
    expect(r).toEqual({ stale: ['a', `platform:${COND}`], gone: ['b'] });
  });
});

describe('validateInflight: breakeven ladder (#2232)', () => {
  const base = {
    side: 'buy' as const,
    anchor: 2000,
    orderQty: 1,
    minTradeSize: 0.01,
  };
  const tp = (ref: string, trigger: string, ratioPct: string) =>
    leg({ ref, trigger, ratioPct });
  test('two TPs closing all can’t climb; a trailing TP is no rung', () => {
    expect(
      validateInflight({
        ...base,
        req: {
          breakeven: true,
          breakevenMode: 'ladder',
          legs: [tp('a', '2100', '50'), tp('b', '2200', '50')],
        },
      }),
    ).toBe('breakeven_ladder_too_few_rungs');
    expect(
      validateInflight({
        ...base,
        req: {
          breakeven: true,
          breakevenMode: 'ladder',
          legs: [
            tp('a', '2100', '30'),
            tp('b', '2200', '30'),
            leg({
              ref: 'c',
              kind: 'trailing',
              trigger: '2300',
              ratioPct: '40',
              callback: { type: 'pct', value: '1' },
            }),
          ],
        },
      }),
    ).toBe('breakeven_ladder_tp_not_fixed');
    expect(
      validateInflight({
        ...base,
        req: {
          breakeven: true,
          breakevenMode: 'ladder',
          legs: [tp('a', '2100', '30'), tp('b', '2200', '30')],
        },
      }),
    ).toBeUndefined();
  });
});

describe('validateInflight: direction against the anchor, not the current price', () => {
  const base = {
    side: 'buy' as const,
    anchor: 2000,
    orderQty: 1,
    minTradeSize: 0.01,
  };
  test('TP below a buy order price / SL above it are refused', () => {
    expect(
      validateInflight({
        ...base,
        req: { breakeven: false, legs: [leg({ trigger: '1999' })] },
      }),
    ).toBe('tp_trigger_side_invalid');
    expect(
      validateInflight({
        ...base,
        req: { breakeven: false, legs: [leg({ side: 'sl', trigger: '2001' })] },
      }),
    ).toBe('sl_trigger_side_invalid');
    expect(
      validateInflight({
        ...base,
        side: 'sell',
        req: { breakeven: false, legs: [leg({ trigger: '1900' })] },
      }),
    ).toBeUndefined();
  });
  test('a limit on the hard-to-fill side of its own trigger is refused (#2041)', () => {
    const limitAt = (price: string) => leg({ exec: { type: 'limit', price } });
    expect(
      validateInflight({
        ...base,
        req: { breakeven: false, legs: [limitAt('2300')] },
      }),
    ).toBe('limit_price_beyond_trigger');
    expect(
      validateInflight({
        ...base,
        req: { breakeven: false, legs: [limitAt('2200')] },
      }),
    ).toBeUndefined();
    expect(
      validateInflight({
        ...base,
        side: 'sell',
        req: {
          breakeven: false,
          legs: [
            leg({ trigger: '1900', exec: { type: 'limit', price: '1850' } }),
          ],
        },
      }),
    ).toBe('limit_price_beyond_trigger');
  });
  test('a tier below the contract minimum; breakeven needs a TP that leaves something', () => {
    expect(
      validateInflight({
        ...base,
        orderQty: 0.01,
        req: { breakeven: false, legs: [leg({ ratioPct: '50' })] },
      }),
    ).toBe('qty_below_min_size');
    expect(
      validateInflight({
        ...base,
        req: { breakeven: true, legs: [leg({ side: 'sl', trigger: '1800' })] },
      }),
    ).toBe('breakeven_without_tp');
    expect(
      validateInflight({ ...base, req: { breakeven: true, legs: [leg()] } }),
    ).toBe('breakeven_tp_closes_all');
  });
});

describe('planInflightPlatform', () => {
  const frame = {
    side: 'long' as const,
    anchor: 2000,
    marginMode: 'cross' as const,
    tickSize: 0.1,
  };

  test('tiers: order-attached encoding (no baseQty), nearest first, absolute user price', () => {
    const r = planInflightPlatform({
      req: {
        breakeven: true,
        legs: [
          leg({ ref: 'far', trigger: '2400', ratioPct: '50' }),
          leg({ ref: 'near', trigger: '2200', ratioPct: '50' }),
          leg({ ref: 'sl', side: 'sl', trigger: '1800' }),
        ],
      },
      frame,
      platform: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const spec = (ref: string) =>
      (r.ops.find((o) => o.leg.ref === ref) as { spec: ConditionalSpec })
        .spec as Record<string, unknown>;
    expect(spec('near')).toMatchObject({
      ratioPct: '50',
      stageIndex: 0,
      positionSide: 'long',
      marginMode: 'cross',
    });
    expect(spec('far')).toMatchObject({ stageIndex: 1 });
    expect(spec('near').baseQty).toBeUndefined();
    expect(spec('near').trigger).toMatchObject({
      price: '2200',
      absolute: true,
      direction: 'risesTo',
    });
    expect(spec('sl')).toMatchObject({
      ratioPct: '100',
      breakevenAfterTp: true,
    });
    expect(r.ops.map((o) => o.op)).toEqual(['place', 'place', 'place']);
  });

  test('an existing platform leg: unchanged → keep; ratio only → amend that keeps its derived trigger', () => {
    const templateSpec = {
      kind: 'tp',
      trigger: {
        price: '2200',
        source: 'last',
        refPrice: '2000',
        direction: 'risesTo',
      },
      ratioPct: '100',
      execution: { type: 'market' },
      marginMode: 'cross',
      positionSide: 'long',
      anchorPremium: '2000',
    } as unknown as ConditionalSpec;
    const origin = {
      type: 'existing' as const,
      carrier: 'platform' as const,
      conditionalId: COND,
      seen: { revision: 1 },
    };
    const row = {
      id: COND,
      revision: 1,
      status: 'pending',
      spec: templateSpec,
    };
    const kept = planInflightPlatform({
      req: { breakeven: false, legs: [leg({ origin })] },
      frame,
      platform: [row],
    });
    expect(kept.ok && kept.ops[0]?.op).toBe('keep');

    const split = planInflightPlatform({
      req: {
        breakeven: false,
        legs: [
          leg({ origin, ratioPct: '50' }),
          leg({ ref: 'n', trigger: '2400', ratioPct: '50' }),
        ],
      },
      frame,
      platform: [row],
    });
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const amend = split.ops[0];
    expect(amend?.op).toBe('amend');
    if (amend?.op !== 'amend') return;
    expect(amend.fields).toEqual(['ratioPct', 'stageIndex']);
    // The trigger wasn't touched: it stays derived (engine keeps re-anchoring
    // it to the real fill), no `absolute`
    expect(
      (amend.spec as { trigger?: { absolute?: true } }).trigger?.absolute,
    ).toBeUndefined();
    expect(amend.spec).toMatchObject({
      ratioPct: '50',
      stageIndex: 0,
      anchorPremium: '2000',
    });
  });
});

describe('patchedSpec / changedFields', () => {
  const sl = {
    kind: 'sl',
    trigger: { price: '1800', source: 'mark', direction: 'fallsTo' },
    ratioPct: '100',
    execution: { type: 'market' },
    anchorPremium: '2000',
    breakevenAfterTp: true,
  } as unknown as ConditionalSpec;
  test('turning breakeven off drops the flag instead of keeping the old one', () => {
    const built = {
      ...sl,
      breakevenAfterTp: undefined,
    } as unknown as ConditionalSpec;
    const { breakevenAfterTp: _, ...noFlag } = built as unknown as Record<
      string,
      unknown
    >;
    const fields = changedFields(sl, noFlag as unknown as ConditionalSpec);
    expect(fields).toEqual(['breakevenAfterTp']);
    expect(
      (
        patchedSpec(sl, noFlag as unknown as ConditionalSpec, fields) as {
          breakevenAfterTp?: boolean;
        }
      ).breakevenAfterTp,
    ).toBeUndefined();
  });
});
