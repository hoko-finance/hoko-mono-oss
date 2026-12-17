import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  type ConditionalSpec,
  type OptionProtectionLeg,
  type OptionProtectionSetRequest,
  optionProtectionSetRequest,
  planRulesToSpecs,
} from '@hoko/schemas';
import {
  newOptionLegSpec,
  type OptionPriceFrame,
  optionClientRef,
  optionGroupLayout,
  optionPatch,
  optionReceiptKey,
  optionRegroupSpec,
  replayOptionReceipt,
  validateOptionSet,
} from './option-protection-set';

/**
 * Pure parts of the option protection-set editor (#1492 phase 4). The
 * orchestration against a real DB lives in tests/option-protection-set.test.ts.
 */

const frame = (over: Partial<OptionPriceFrame> = {}): OptionPriceFrame => ({
  optionType: 'call',
  avgPremium: 0.05,
  qty: 1,
  refPrices: { underlying: '90000' },
  currentPremium: { premium: '0.06', premium_last: '0.06' },
  ...over,
});

const leg = (over: Partial<OptionProtectionLeg>): OptionProtectionLeg => ({
  ref: 'l',
  side: 'tp',
  kind: 'fixed',
  trigger: '0.08',
  qty: '1',
  exec: { type: 'market' },
  src: 'premium',
  origin: { type: 'new' },
  ...over,
});

const req = (
  legs: OptionProtectionLeg[],
  over: Partial<OptionProtectionSetRequest> = {},
): OptionProtectionSetRequest => ({
  exchange: 'okx',
  symbol: 'BTC-26MAR27-90000-C',
  legs,
  remove: [],
  breakeven: false,
  idempotencyKey: 'k',
  ...over,
});

describe('new leg specs come from the option planner', () => {
  test('a whole-position fixed TP equals planRulesToSpecs for the equivalent absolute rule, plus the frozen base', () => {
    const built = newOptionLegSpec({
      leg: leg({ exec: { type: 'limit', offsetPct: '2' } }),
      frame: frame(),
      ratioPct: '100',
      breakeven: false,
    });
    const planned = planRulesToSpecs(
      [
        {
          kind: 'fixed',
          side: 'tp',
          basis: 'price',
          value: '0.08',
          ratio: '100',
          exec: 'limit',
          offsetPct: '2',
        },
      ],
      {
        market: 'option',
        optionType: 'call',
        source: 'premium',
        anchorPremium: '0.05',
        refPrices: { underlying: '90000' },
        currentPremium: { premium: '0.06', premium_last: '0.06' },
      },
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok || !built.ok) throw new Error('plan');
    expect(built.spec).toEqual({
      ...(planned.specs[0] as ConditionalSpec),
      baseQty: '1',
    } as ConditionalSpec);
  });

  test('a put stop on the underlying axis: direction from put + axis, never a position side', () => {
    const built = newOptionLegSpec({
      leg: leg({
        side: 'sl',
        kind: 'trailing',
        trigger: undefined,
        callback: { type: 'pct', value: '5' },
        src: 'underlying',
      }),
      frame: frame({ optionType: 'put' }),
      ratioPct: '100',
      breakeven: false,
    });
    if (!built.ok) throw new Error(built.error);
    const s = built.spec as Extract<ConditionalSpec, { kind: 'sl' }>;
    // A put's favorable underlying move is down: the stop's hard line sits
    // above the reference, and the trailing line follows a falling extreme
    expect(s.trigger?.direction).toBe('fallsTo');
    expect(s.trailing?.activationPrice).toBe('90000');
    expect(Number(s.trailing?.hardStopPrice)).toBeCloseTo(94500, 6);
    expect('positionSide' in s).toBe(false);
    expect('baseLotId' in s).toBe(false);
    expect(s.anchorPremium).toBe('0.05');
  });

  test('ratio / stage / breakeven come from the set; a crossed level is refused', () => {
    const built = newOptionLegSpec({
      leg: leg({ side: 'sl', trigger: '0.03', qty: '0.5' }),
      frame: frame(),
      ratioPct: '50',
      stageIndex: 0,
      breakeven: true,
    });
    if (!built.ok) throw new Error(built.error);
    expect(built.spec).toMatchObject({
      kind: 'sl',
      ratioPct: '50',
      stageIndex: 0,
      breakevenAfterTp: true,
      baseQty: '1',
    });
    // TP below the live mark (0.06) fires at once, though above the entry
    expect(
      newOptionLegSpec({
        leg: leg({ trigger: '0.055' }),
        frame: frame(),
        ratioPct: '100',
        breakeven: false,
      }),
    ).toEqual({ ok: false, status: 422, error: 'trigger_price_crossed' });
    // A cross-contract leg without its reference price can't be planned
    expect(
      newOptionLegSpec({
        leg: leg({ src: 'perp', trigger: '95000' }),
        frame: frame(),
        ratioPct: '100',
        breakeven: false,
      }),
    ).toEqual({
      ok: false,
      status: 503,
      error: 'trigger_reference_unavailable',
    });
  });

  test('a trailing TP keeps the activation price as typed', () => {
    const built = newOptionLegSpec({
      leg: leg({
        kind: 'trailing',
        trigger: '0.0733',
        callback: { type: 'pct', value: '10' },
      }),
      frame: frame(),
      ratioPct: '100',
      breakeven: false,
    });
    if (!built.ok) throw new Error(built.error);
    const s = built.spec as Extract<ConditionalSpec, { kind: 'tp' }>;
    expect(s.trailing?.activationPrice).toBe('0.0733');
    expect(
      newOptionLegSpec({
        leg: leg({
          kind: 'trailing',
          trigger: '0.04',
          callback: { type: 'pct', value: '10' },
        }),
        frame: frame(),
        ratioPct: '100',
        breakeven: false,
      }),
    ).toEqual({ ok: false, status: 422, error: 'activation_not_favorable' });
  });
});

describe('optionRegroupSpec', () => {
  test('drops lot / order / perp-only fields and rebases on the position', () => {
    const next = optionRegroupSpec({
      spec: {
        kind: 'sl',
        trigger: {
          source: 'premium',
          direction: 'fallsTo',
          price: '0.03',
          refPrice: '0.04',
        },
        execution: { type: 'market' },
        ratioPct: '100',
        anchorPremium: '0.04',
        baseQty: '0.3',
        baseManualClosed: '0.1',
        baseLotId: '00000000-0000-4000-8000-000000000001',
        positionSide: 'long',
        marginMode: 'cross',
        stageIndex: 2,
      },
      ratioPct: '50',
      stageIndex: 0,
      baseQty: 1,
      avgPremium: 0.05,
      breakeven: true,
    });
    expect(next).toEqual({
      kind: 'sl',
      trigger: {
        source: 'premium',
        direction: 'fallsTo',
        price: '0.03',
        refPrice: '0.04',
      },
      execution: { type: 'market' },
      ratioPct: '50',
      stageIndex: 0,
      anchorPremium: '0.05',
      baseQty: '1',
      breakevenAfterTp: true,
    });
  });
});

describe('optionPatch', () => {
  const spec: ConditionalSpec = {
    kind: 'tp',
    trigger: {
      source: 'premium',
      direction: 'risesTo',
      price: '0.08',
      refPrice: '0.05',
    },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: '0.05',
  };
  test('only the fields that differ', () => {
    expect(optionPatch(leg({}), spec, 3, '0.08')).toEqual({
      expectedRevision: 3,
    });
    expect(
      optionPatch(
        leg({ trigger: '0.09', exec: { type: 'limit', offsetPct: '1' } }),
        spec,
        3,
        '0.08',
      ),
    ).toEqual({
      expectedRevision: 3,
      triggerPrice: '0.09',
      execution: { type: 'limit', limitOffsetPct: '1' },
    });
  });
});

describe('validateOptionSet', () => {
  const v = (legs: OptionProtectionLeg[], breakeven = false) =>
    validateOptionSet({
      req: req(legs, { breakeven }),
      positionQty: 1,
      tpFilled: false,
    });

  test('accepts staged TPs + a partial market stop with breakeven', () => {
    expect(
      v(
        [
          leg({ ref: 'a', trigger: '0.07', qty: '0.5' }),
          leg({ ref: 'b', trigger: '0.09', qty: '0.5' }),
          leg({ ref: 'c', side: 'sl', trigger: '0.03', qty: '0.5' }),
        ],
        true,
      ),
    ).toBeUndefined();
  });

  test.each([
    ['qty_exceeds_position', [leg({ qty: '1.5' })], false],
    [
      'mixed_trigger_sources',
      [leg({ ref: 'a' }), leg({ ref: 'b', src: 'underlying', trigger: '1' })],
      false,
    ],
    [
      'multiple_trailing',
      [
        leg({
          ref: 'a',
          kind: 'trailing',
          callback: { type: 'pct', value: '5' },
        }),
        leg({
          ref: 'b',
          kind: 'trailing',
          callback: { type: 'pct', value: '5' },
        }),
      ],
      false,
    ],
    [
      'mixed_kinds',
      [
        leg({ ref: 'a', side: 'sl', trigger: '0.03' }),
        leg({
          ref: 'b',
          side: 'sl',
          kind: 'trailing',
          trigger: undefined,
          callback: { type: 'pct', value: '5' },
        }),
      ],
      false,
    ],
    [
      'partial_ratio',
      [
        leg({
          kind: 'trailing',
          qty: '0.5',
          callback: { type: 'pct', value: '5' },
        }),
      ],
      false,
    ],
    [
      'staged_limit_unsupported',
      [
        leg({
          side: 'sl',
          trigger: '0.03',
          qty: '0.5',
          exec: { type: 'limit' },
        }),
      ],
      false,
    ],
    ['breakeven_without_tp', [leg({ side: 'sl', trigger: '0.03' })], true],
    [
      'breakeven_requires_premium',
      [
        leg({ ref: 'a', trigger: '0.07', qty: '0.5' }),
        leg({ ref: 'b', side: 'sl', src: 'underlying', trigger: '80000' }),
      ],
      true,
    ],
  ] as const)('%s', (code, legs, breakeven) => {
    expect(v([...legs], breakeven)).toBe(code);
  });

  test('a trailing TP tail after fixed stages may close part of the position', () => {
    expect(
      v([
        leg({ ref: 'a', trigger: '0.07', qty: '0.5' }),
        leg({
          ref: 'b',
          kind: 'trailing',
          trigger: '0.09',
          qty: '0.5',
          callback: { type: 'pct', value: '5' },
        }),
      ]),
    ).toBeUndefined();
  });
});

describe('optionGroupLayout', () => {
  test('stages are numbered per side, nearest the current price first; a trailing tail goes last', () => {
    const legs = [
      leg({ ref: 'far', trigger: '0.09', qty: '0.4' }),
      leg({ ref: 'near', trigger: '0.07', qty: '0.4' }),
      leg({
        ref: 'tail',
        kind: 'trailing',
        trigger: '0.065',
        qty: '0.2',
        callback: { type: 'pct', value: '5' },
      }),
      leg({ ref: 'sl', side: 'sl', trigger: '0.03', qty: '0.5' }),
    ];
    const layout = optionGroupLayout(legs, 1, () => 0.06);
    expect(layout.get('near')).toEqual({ ratioPct: '40', stageIndex: 0 });
    expect(layout.get('far')).toEqual({ ratioPct: '40', stageIndex: 1 });
    expect(layout.get('tail')).toEqual({ ratioPct: '20', stageIndex: 2 });
    expect(layout.get('sl')).toEqual({ ratioPct: '50', stageIndex: 0 });
  });
});

describe('idempotency', () => {
  test('client refs are disjoint from the perp editor and per leg', () => {
    const a = optionClientRef('u', 'k', 'tp1');
    expect(a).toMatch(/^op[0-9a-f]{24}$/);
    expect(a).not.toBe(optionClientRef('u', 'k', 'tp2'));
    expect(optionReceiptKey('u', 'k')).toBe('option:protection:receipt:u:k');
  });

  test('replay: same digest → stored receipt; other content → idempotency_conflict', () => {
    const r = req([leg({})]);
    const receipt = {
      ok: true,
      targetCarrier: 'platform' as const,
      items: [],
    };
    const { idempotencyKey: _k, ...rest } = r;
    const raw = JSON.stringify({
      digest: createHash('sha256').update(JSON.stringify(rest)).digest('hex'),
      receipt,
    });
    expect(replayOptionReceipt(raw, r)).toEqual({ ok: true, receipt });
    expect(replayOptionReceipt(raw, { ...r, breakeven: true })).toEqual({
      ok: false,
      status: 409,
      error: 'idempotency_conflict',
    });
    expect(replayOptionReceipt(null, r)).toBeUndefined();
  });
});

describe('request schema (platform only)', () => {
  const base = {
    exchange: 'okx',
    symbol: 'BTC-26MAR27-90000-C',
    breakeven: false,
    idempotencyKey: 'k',
  };
  test('a native origin is rejected at the schema layer', () => {
    const r = optionProtectionSetRequest.safeParse({
      ...base,
      legs: [
        {
          ...leg({}),
          origin: {
            type: 'existing',
            carrier: 'plan',
            planOrderId: 'x',
            seen: { triggerPrice: '1' },
          },
        },
      ],
    });
    expect(r.success).toBe(false);
  });
  test('trailing legs execute at market; an absolute callback is not an option form', () => {
    expect(
      optionProtectionSetRequest.safeParse({
        ...base,
        legs: [
          leg({
            kind: 'trailing',
            callback: { type: 'pct', value: '5' },
            exec: { type: 'limit' },
          }),
        ],
      }).success,
    ).toBe(false);
    expect(
      optionProtectionSetRequest.safeParse({
        ...base,
        legs: [
          {
            ...leg({ kind: 'trailing' }),
            callback: { type: 'abs', value: '5' },
          },
        ],
      }).success,
    ).toBe(false);
  });
  test('market with an offset, a new trailing stop with a trigger, and a duplicate ref are rejected', () => {
    for (const legs of [
      [{ ...leg({}), exec: { type: 'market', offsetPct: '1' } }],
      [
        leg({
          side: 'sl',
          kind: 'trailing',
          trigger: '0.04',
          callback: { type: 'pct', value: '5' },
        }),
      ],
      [leg({ ref: 'a' }), leg({ ref: 'a', trigger: '0.09' })],
    ]) {
      expect(
        optionProtectionSetRequest.safeParse({ ...base, legs }).success,
      ).toBe(false);
    }
  });
});
