import { describe, expect, test } from 'bun:test';
import {
  perpProtectionBreakevenBlocker,
  perpProtectionSetRequest,
} from './perp-protection-set';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const COND = '22222222-2222-4222-8222-222222222222';

const base = {
  exchange: 'okx',
  accountId: ACCOUNT,
  symbol: 'BTC-USDT-PERP',
  positionSide: 'long',
  marginMode: 'cross',
  breakeven: true,
  idempotencyKey: 'k1',
};

const newTp = {
  ref: 'n1',
  side: 'tp',
  kind: 'fixed',
  trigger: '68000',
  qty: '0.01',
  exec: { type: 'market' },
  src: 'last',
  origin: { type: 'new' },
};

const existingSl = {
  ref: 'e1',
  side: 'sl',
  kind: 'fixed',
  trigger: '60000',
  qty: '0.02',
  exec: { type: 'limit', price: '59900' },
  src: 'mark',
  origin: {
    type: 'existing',
    carrier: 'exchange',
    orderId: 'algo-1',
    seen: { triggerPrice: '60000', orderPrice: '59900', source: 'mark' },
  },
};

function issuePaths(input: unknown): string[] {
  const r = perpProtectionSetRequest.safeParse(input);
  if (r.success) return [];
  return r.error.issues.map((i) => i.path.join('.'));
}

describe('perpProtectionSetRequest', () => {
  test('valid request passes: new legs + existing legs on all three carriers + cancellation', () => {
    const r = perpProtectionSetRequest.safeParse({
      ...base,
      legs: [
        newTp,
        existingSl,
        {
          ref: 'e2',
          side: 'tp',
          kind: 'trailing',
          trigger: '70000',
          callback: { type: 'pct', value: '1' },
          qty: '0.01',
          exec: { type: 'limit_offset', offsetAbs: '5' },
          src: 'last',
          origin: {
            type: 'existing',
            carrier: 'platform',
            conditionalId: COND,
            seen: { revision: 3 },
          },
        },
        {
          ref: 'n2',
          side: 'sl',
          kind: 'trailing',
          callback: { type: 'abs', value: '100' },
          qty: '0.01',
          exec: { type: 'market' },
          src: 'mark',
          origin: { type: 'new' },
        },
      ],
      remove: [
        {
          ref: 'r1',
          side: 'tp',
          origin: {
            type: 'existing',
            carrier: 'plan',
            planOrderId: 'plan-1',
            seen: { triggerPrice: '69000', quantity: '0.01' },
          },
        },
      ],
    });
    expect(r.success).toBe(true);
    // remove defaults to an empty array (cancels no legs), not "full
    // replacement"
    const r2 = perpProtectionSetRequest.parse({ ...base, legs: [newTp] });
    expect(r2.remove).toEqual([]);
  });

  test('a new trailing SL with a trigger is rejected (tracks from entry; the server derives the activation price)', () => {
    expect(
      issuePaths({
        ...base,
        legs: [
          {
            ref: 'n1',
            side: 'sl',
            kind: 'trailing',
            trigger: '60000',
            callback: { type: 'pct', value: '1' },
            qty: '0.01',
            exec: { type: 'market' },
            src: 'last',
            origin: { type: 'new' },
          },
        ],
      }),
    ).toEqual(['legs.0.trigger']);
  });

  test('a new leg with seen is rejected (must not be silently treated as a new leg)', () => {
    expect(
      issuePaths({
        ...base,
        legs: [
          {
            ...newTp,
            origin: { type: 'new', seen: { triggerPrice: '68000' } },
          },
        ],
      }),
    ).toEqual(['legs.0.origin']);
  });

  test('duplicate ref rejected', () => {
    expect(
      issuePaths({ ...base, legs: [newTp, { ...existingSl, ref: 'n1' }] }),
    ).toEqual(['legs.1.ref']);
    // legs and remove share one ref space
    expect(
      issuePaths({
        ...base,
        legs: [newTp],
        remove: [{ ref: 'n1', side: 'sl', origin: existingSl.origin }],
      }),
    ).toEqual(['remove.0.ref']);
  });

  test('an existing leg both kept and cancelled is rejected', () => {
    expect(
      issuePaths({
        ...base,
        legs: [existingSl],
        remove: [{ ref: 'r1', side: 'sl', origin: existingSl.origin }],
      }),
    ).toEqual(['remove.0.origin']);
    // OKX oco: one order's two legs share an orderId; different leg sides
    // aren't duplicates
    expect(
      issuePaths({
        ...base,
        legs: [existingSl],
        remove: [{ ref: 'r1', side: 'tp', origin: existingSl.origin }],
      }),
    ).toEqual([]);
  });

  test('coin size ≤ 0 rejected', () => {
    expect(issuePaths({ ...base, legs: [{ ...newTp, qty: '0' }] })).toEqual([
      'legs.0.qty',
    ]);
    expect(issuePaths({ ...base, legs: [{ ...newTp, qty: '-1' }] })).toEqual([
      'legs.0.qty',
    ]);
  });

  test('market with an absolute order price rejected', () => {
    expect(
      issuePaths({
        ...base,
        legs: [{ ...newTp, exec: { type: 'market', price: '68000' } }],
      }),
    ).toEqual(['legs.0.exec']);
  });

  test('fixed leg missing trigger price / carrying callback, trailing leg missing callback / with absolute order price: rejected', () => {
    expect(
      issuePaths({ ...base, legs: [{ ...newTp, trigger: undefined }] }),
    ).toEqual(['legs.0.trigger']);
    expect(
      issuePaths({
        ...base,
        legs: [{ ...newTp, callback: { type: 'pct', value: '1' } }],
      }),
    ).toEqual(['legs.0.callback']);
    expect(
      issuePaths({
        ...base,
        legs: [
          {
            ...newTp,
            kind: 'trailing',
            exec: { type: 'limit', price: '68000' },
          },
        ],
      }),
    ).toEqual(['legs.0.callback', 'legs.0.exec']);
  });

  test('existing-leg id field is fixed per carrier: a plan leg with conditionalId is rejected', () => {
    expect(
      issuePaths({
        ...base,
        legs: [
          {
            ...existingSl,
            origin: {
              type: 'existing',
              carrier: 'plan',
              conditionalId: COND,
              seen: { triggerPrice: '60000' },
            },
          },
        ],
      }),
    ).not.toEqual([]);
  });
});

describe('perpProtectionBreakevenBlocker (D3)', () => {
  const sl = { side: 'sl' as const, qty: '1' };
  test('no SL needed (#1645): TPs leaving a rest can be checked', () => {
    expect(
      perpProtectionBreakevenBlocker([{ side: 'tp', qty: '0.5' }], '1'),
    ).toBeNull();
    expect(
      perpProtectionBreakevenBlocker([{ side: 'tp', qty: '1' }], '1'),
    ).toBe('tp_closes_all');
  });
  test('cannot be checked without a TP', () => {
    expect(perpProtectionBreakevenBlocker([sl], '1')).toBe('no_take_profit');
  });
  test('a single 50% TP + SL can be checked (exactly what the old "TP ≥ 2 legs" criterion rejected)', () => {
    expect(
      perpProtectionBreakevenBlocker([sl, { side: 'tp', qty: '0.5' }], '1'),
    ).toBeNull();
  });
  test('a single 100% TP cannot be checked: closes everything at once, leaving no position to protect', () => {
    expect(
      perpProtectionBreakevenBlocker([sl, { side: 'tp', qty: '1' }], '1'),
    ).toBe('tp_closes_all');
  });
  test('a TP already filled (#1539): nothing blocks any more; before it, unchanged', () => {
    const after = { tpFilled: true };
    // One TP covering the rest — the usual shape after TP1
    expect(
      perpProtectionBreakevenBlocker(
        [sl, { side: 'tp', qty: '1' }],
        '1',
        after,
      ),
    ).toBeNull();
    // No TP left at all: breakeven already happened
    expect(perpProtectionBreakevenBlocker([sl], '1', after)).toBeNull();
    // No stop either (#1645)
    expect(
      perpProtectionBreakevenBlocker([{ side: 'tp', qty: '1' }], '1', after),
    ).toBeNull();
    // Not filled yet: the TP rules block as before
    const before = { tpFilled: false };
    expect(perpProtectionBreakevenBlocker([sl], '1', before)).toBe(
      'no_take_profit',
    );
    expect(
      perpProtectionBreakevenBlocker(
        [sl, { side: 'tp', qty: '1' }],
        '1',
        before,
      ),
    ).toBe('tp_closes_all');
  });
  test('two TPs can be checked, even with a total ≥ 100%', () => {
    expect(
      perpProtectionBreakevenBlocker(
        [sl, { side: 'tp', qty: '1' }, { side: 'tp', qty: '1' }],
        '1',
      ),
    ).toBeNull();
  });
});
