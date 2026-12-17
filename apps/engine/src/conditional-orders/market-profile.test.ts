import { describe, expect, test } from 'bun:test';
import type { ExecOutcome } from './executor';
import {
  type CloseCtx,
  type CloseOps,
  isHalt,
  marketProfileOf,
  type PricedCloseCtx,
} from './market-profile';
import { optionProfile } from './market-profiles/option';
import { perpProfile } from './market-profiles/perp';

/**
 * #1490: the per-market differences of the close pipeline live in the two
 * profiles. The skeleton's step order is pinned by
 * tests/engine-source-guards.test.ts; these pin what each hook does, so the
 * asymmetries the merge had to keep (option clears on sl/timed_close and
 * reserves every in-flight sell; perp gives way only to siblings and reserves
 * only reduceOnly on the close side; perp no_position finalizes, option
 * keeps monitoring) can't be unified by accident. No DB, no exchange: the
 * executor primitives are a recording fake.
 */

type Call = [keyof CloseOps, ...unknown[]];

function fakeOps(over: Partial<Record<keyof CloseOps, unknown>> = {}): {
  ops: CloseOps;
  calls: Call[];
} {
  const calls: Call[] = [];
  const placed: ExecOutcome = { ok: true, placed: true, localOrderId: 'o-1' };
  const defaults: Record<keyof CloseOps, unknown> = {
    cancelSellConflicts: 2,
    cancelSiblingCloseOrders: 1,
    scanForeignSellReserved: 0.25,
    reservedCloseQty: 0.5,
    closeQtyGrid: { step: 0.1, minBase: 0.1 },
    perpQtyGrid: { step: 0.01, minBase: 0.01, inverse: false },
    book: { bids: [['100', '10']], asks: [] },
    bookTop: '100',
    priceBand: undefined,
    perpRefPx: '50000',
    placeSell: placed,
    placePerpCloseOrder: placed,
    ...over,
  };
  const ops = Object.fromEntries(
    Object.entries(defaults).map(([k, v]) => [
      k,
      async (...a: unknown[]) => {
        calls.push([k as keyof CloseOps, ...a]);
        return v;
      },
    ]),
  ) as unknown as CloseOps;
  return { ops, calls };
}

const leg = (over: Record<string, unknown> = {}, spec: object = {}) =>
  ({
    id: 'leg-1',
    userId: 'u',
    exchangeAccountId: 'acc-1',
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-SWAP',
    kind: 'sl',
    status: 'active',
    groupId: 'g-1',
    sourceOrderId: null,
    clientOrderId: 'c-1',
    revision: 1,
    state: {},
    expiresAt: null,
    spec: {
      kind: 'sl',
      ratioPct: '100',
      positionSide: 'short',
      execution: { type: 'market' },
      ...spec,
    },
    ...over,
  }) as any;

function ctx(
  ops: CloseOps,
  args: Record<string, unknown>,
  sides: CloseCtx['sides'],
): PricedCloseCtx {
  return {
    ops,
    client: {} as never,
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-SWAP' },
    args: {
      account: { id: 'acc-1', simulated: true },
      execution: { type: 'market' },
      attempt: 0,
      ratioPct: 100,
      reason: 'sl',
      ...args,
    } as never,
    sides,
    pos: { quantity: '1', marginMode: 'isolated', side: sides.positionSide },
    marketEnv: 'demo',
  } as unknown as PricedCloseCtx;
}

describe('marketProfileOf', () => {
  test('perp rows get the perp profile; everything else falls back to option', () => {
    expect(marketProfileOf({ marketType: 'perp' })).toBe(perpProfile);
    expect(marketProfileOf({ marketType: 'option' })).toBe(optionProfile);
    expect(marketProfileOf({ marketType: 'spot' })).toBe(optionProfile);
  });
});

describe('resolveSides', () => {
  test('perp: a missing positionSide halts with a non-retriable position_side_missing', () => {
    const out = perpProfile.resolveSides(leg({}, { positionSide: undefined }));
    expect(isHalt(out) && out.halt).toEqual({
      ok: false,
      retriable: false,
      error: 'position_side_missing',
    });
  });
  test('perp: the close side is the opposite of the position side', () => {
    expect(perpProfile.resolveSides(leg())).toEqual({
      positionSide: 'short',
      closeSide: 'buy',
    });
  });
  test('option: always closing a long by selling', () => {
    expect(optionProfile.resolveSides(leg({ marketType: 'option' }))).toEqual({
      positionSide: 'long',
      closeSide: 'sell',
    });
  });
});

describe('pickPosition', () => {
  const p = (side: string, quantity: string, marginMode = 'cross') =>
    ({ ref: { symbol: 'BTC-USDT-SWAP' }, side, quantity, marginMode }) as any;
  test('perp filters by side and the spec margin mode, skipping zero rows', () => {
    const row = leg({}, { marginMode: 'isolated' });
    const sides = { positionSide: 'short', closeSide: 'buy' } as const;
    const want = p('short', '2', 'isolated');
    expect(
      perpProfile.pickPosition(
        [p('short', '0', 'isolated'), p('short', '1', 'cross'), want],
        row,
        sides,
      ),
    ).toBe(want);
  });
  test('option skips zero rows like perp: a zero long ahead of the real one does not hide it (#1515)', () => {
    const row = leg({ marketType: 'option' });
    const sides = { positionSide: 'long', closeSide: 'sell' } as const;
    const want = p('long', '1');
    expect(optionProfile.pickPosition([p('long', '0'), want], row, sides)).toBe(
      want,
    );
  });
  test('option: only zero / short / other-symbol rows = no position', () => {
    const row = leg({ marketType: 'option' });
    const sides = { positionSide: 'long', closeSide: 'sell' } as const;
    expect(
      optionProfile.pickPosition(
        [
          p('long', '0'),
          p('short', '2'),
          { ...p('long', '3'), ref: { symbol: 'OTHER' } },
        ],
        row,
        sides,
      ),
    ).toBeUndefined();
  });
});

describe('clearConflicts', () => {
  test('option: clears same-contract sells only on sl / timed_close', async () => {
    for (const [reason, cleared] of [
      ['sl', true],
      ['timed_close', true],
      ['tp', false],
    ] as const) {
      const { ops, calls } = fakeOps();
      await optionProfile.clearConflicts(
        ctx(
          ops,
          { row: leg({ marketType: 'option' }), reason },
          {
            positionSide: 'long',
            closeSide: 'sell',
          },
        ),
      );
      expect({ reason, calls: calls.map((c) => c[0]) }).toEqual({
        reason,
        calls: cleared ? ['cancelSellConflicts'] : [],
      });
    }
  });
  test('perp: siblings give way only for a ratio-100 whole leg in a group', async () => {
    for (const [ratioPct, groupId, cleared] of [
      [100, 'g-1', true],
      [50, 'g-1', false],
      [100, null, false],
    ] as const) {
      const { ops, calls } = fakeOps();
      await perpProfile.clearConflicts(
        ctx(
          ops,
          { row: leg({ groupId }), ratioPct },
          {
            positionSide: 'short',
            closeSide: 'buy',
          },
        ),
      );
      expect({ ratioPct, groupId, calls: calls.map((c) => c[0]) }).toEqual({
        ratioPct,
        groupId,
        calls: cleared ? ['cancelSiblingCloseOrders'] : [],
      });
    }
  });
});

describe('reservedQty', () => {
  test('option: foreign sells first, then every local in-flight option sell', async () => {
    const { ops, calls } = fakeOps();
    const row = leg({ marketType: 'option' });
    const got = await optionProfile.reservedQty(
      ctx(ops, { row }, { positionSide: 'long', closeSide: 'sell' }),
    );
    expect(got).toBe(0.75);
    expect(calls.map((c) => c[0])).toEqual([
      'scanForeignSellReserved',
      'reservedCloseQty',
    ]);
    // No side argument: the executor's default ('sell') applies
    expect(calls[1]).toEqual([
      'reservedCloseQty',
      'acc-1',
      'BTC-USDT-SWAP',
      'option',
    ]);
  });
  test('perp: only reduceOnly on the close side, no foreign scan', async () => {
    const { ops, calls } = fakeOps();
    const got = await perpProfile.reservedQty(
      ctx(ops, { row: leg() }, { positionSide: 'short', closeSide: 'buy' }),
    );
    expect(got).toBe(0.5);
    expect(calls).toEqual([
      ['reservedCloseQty', 'acc-1', 'BTC-USDT-SWAP', 'perp', 'buy'],
    ]);
  });
});

describe('qtyGrid', () => {
  test('perp: an inverse contract halts non-retriable; missing meta is a soft halt', async () => {
    const sides = { positionSide: 'short', closeSide: 'buy' } as const;
    const inverse = await perpProfile.qtyGrid(
      ctx(
        fakeOps({
          perpQtyGrid: { step: 1, minBase: 1, inverse: true },
        }).ops,
        { row: leg() },
        sides,
      ),
    );
    expect(isHalt(inverse) && inverse.halt).toEqual({
      ok: false,
      retriable: false,
      error: 'inverse_contract_not_supported',
    });
    const missing = await perpProfile.qtyGrid(
      ctx(fakeOps({ perpQtyGrid: undefined }).ops, { row: leg() }, sides),
    );
    expect(isHalt(missing) && missing.halt).toEqual({
      ok: true,
      placed: false,
      reason: 'meta_unavailable',
    });
  });
});

describe('priceAndPlace', () => {
  test('perp market: a true market IOC, reduceOnly side, margin mode from the position', async () => {
    const { ops, calls } = fakeOps();
    await perpProfile.priceAndPlace(
      ctx(ops, { row: leg() }, { positionSide: 'short', closeSide: 'buy' }),
      0.3,
    );
    expect(calls.at(-1)?.slice(0, 1)).toEqual(['placePerpCloseOrder']);
    expect(calls.at(-1)?.[5]).toEqual({
      side: 'buy',
      type: 'market',
      tif: 'ioc',
      marginMode: 'isolated',
    });
  });
  test('option market: sweeps the bids into an IOC sell with the raw position margin mode', async () => {
    const { ops, calls } = fakeOps();
    const row = leg({ marketType: 'option' });
    await optionProfile.priceAndPlace(
      ctx(ops, { row }, { positionSide: 'long', closeSide: 'sell' }),
      1,
    );
    const place = calls.at(-1);
    expect(place?.[0]).toBe('placeSell');
    // [name, client, args, ref, qty, px, tif, posMarginMode, priceRounding]
    expect(place?.slice(4)).toEqual([1, '90', 'ioc', 'isolated', undefined]);
  });
  test('option limit: base × (1 − offset) as GTC, rounded up to the tick so slippage stays within the cap', async () => {
    const { ops, calls } = fakeOps();
    const row = leg({ marketType: 'option' });
    await optionProfile.priceAndPlace(
      ctx(
        ops,
        {
          row,
          execution: { type: 'limit', limitOffsetPct: '2' },
          premiumBasePx: '0.027',
        },
        { positionSide: 'long', closeSide: 'sell' },
      ),
      0.1,
    );
    const place = calls.at(-1);
    expect(place?.[0]).toBe('placeSell');
    // Demo 2026-11-22: 0.027 × 0.98 = 0.02646; the adapter snaps it up
    // (Deribit tick 0.0005 → 0.0265), never down to 0.026 (3.7% slippage)
    expect(place?.slice(4)).toEqual([0.1, '0.02646', 'gtc', 'isolated', 'up']);
  });
  test('a failed book read is book_unavailable, not no_liquidity', async () => {
    const row = leg({ marketType: 'option' });
    const sides = { positionSide: 'long', closeSide: 'sell' } as const;
    const market = fakeOps({ book: 'book_unavailable' });
    expect(
      await optionProfile.priceAndPlace(ctx(market.ops, { row }, sides), 1),
    ).toEqual({ ok: false, retriable: true, error: 'book_unavailable' });
    const limit = fakeOps({ bookTop: 'book_unavailable' });
    expect(
      await optionProfile.priceAndPlace(
        ctx(limit.ops, { row, execution: { type: 'limit' } }, sides),
        1,
      ),
    ).toEqual({ ok: false, retriable: true, error: 'book_unavailable' });
    // A book that was read and is empty is still no_liquidity
    const empty = fakeOps({ book: { bids: [], asks: [] } });
    expect(
      await optionProfile.priceAndPlace(ctx(empty.ops, { row }, sides), 1),
    ).toEqual({ ok: false, retriable: true, error: 'no_liquidity' });
  });
});

describe('monitor-side profile fields keep their asymmetries', () => {
  test('no_position exhausted: perp finalizes, option keeps monitoring', () => {
    expect(perpProfile.noPositionExhausted).toBe('finalize');
    expect(optionProfile.noPositionExhausted).toBe('keep_monitoring');
  });
  test('per-market switches', () => {
    expect(perpProfile.freezesBaseOnTerminalSource).toBe(true);
    expect(optionProfile.freezesBaseOnTerminalSource).toBe(false);
    expect(perpProfile.reanchorAlignsToContractTick).toBe(true);
    expect(optionProfile.reanchorAlignsToContractTick).toBe(false);
    // Position-level breakeven lots: perp by the declared side, option long
    // regardless (buyers only)
    const leg = (spec: Record<string, unknown>) => ({ spec }) as never;
    expect(
      perpProfile.positionLotSide(leg({ kind: 'sl', positionSide: 'short' })),
    ).toBe('short');
    expect(perpProfile.positionLotSide(leg({ kind: 'sl' }))).toBeUndefined();
    expect(optionProfile.positionLotSide(leg({ kind: 'sl' }))).toBe('long');
    expect(perpProfile.breakevenClampsToEntry).toBe(false);
    expect(optionProfile.breakevenClampsToEntry).toBe(true);
  });
  test('limit base follows the trigger: perp always, option only on the premium axis', () => {
    expect(perpProfile.limitBaseFollowsTrigger(undefined)).toBe(true);
    expect(optionProfile.limitBaseFollowsTrigger('premium')).toBe(true);
    expect(optionProfile.limitBaseFollowsTrigger('premium_last')).toBe(true);
    expect(optionProfile.limitBaseFollowsTrigger('underlying')).toBe(false);
    expect(optionProfile.limitBaseFollowsTrigger(undefined)).toBe(false);
  });
  test('close child order: perp by reduceOnly, option by sell side', () => {
    expect(
      perpProfile.isCloseChildOrder({ side: 'buy', reduceOnly: true }),
    ).toBe(true);
    expect(
      perpProfile.isCloseChildOrder({ side: 'sell', reduceOnly: false }),
    ).toBe(false);
    expect(
      optionProfile.isCloseChildOrder({ side: 'sell', reduceOnly: false }),
    ).toBe(true);
    expect(
      optionProfile.isCloseChildOrder({ side: 'buy', reduceOnly: true }),
    ).toBe(false);
  });
  test('breakeven inputs: perp reads only its fee; option reads its fee and then the price', async () => {
    const seen: string[] = [];
    const ports = {
      perpBreakevenFee: async () => {
        seen.push('perpFee');
        return 0.1;
      },
      optionBreakevenFee: async () => {
        seen.push('optionFee');
        return 7;
      },
      optionBreakevenMarkPrice: async () => {
        seen.push('optionPrice');
        return 0.02;
      },
    };
    expect(await perpProfile.breakevenInputs(ports, leg())).toEqual({
      feePct: 0.1,
      crossCheckPrice: undefined,
    });
    expect(
      await optionProfile.breakevenInputs(ports, leg({ marketType: 'option' })),
    ).toEqual({ feePct: 7, crossCheckPrice: 0.02 });
    expect(seen).toEqual(['perpFee', 'optionFee', 'optionPrice']);
  });
});
