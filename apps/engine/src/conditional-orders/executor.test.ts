import { describe, expect, test } from 'bun:test';
import { clampBaseQtyToBalance } from './entry-executor';
import {
  alignCloseQty,
  bookTopOutsideBand,
  capToGroupRemaining,
  clampToPriceBand,
  floorToStep,
  foreignSellReservedQty,
  groupSpokenQty,
  lastStageTarget,
  PERP_BAND_EDGE_MARGIN,
  perpLimitCloseBandPx,
  perpLimitClosePrice,
  sweepPrice,
} from './executor';

/**
 * sweepPrice: regression tests for the same definition as api option-order
 * (sweep the book + slippage buffer)
 */
describe('sweepPrice', () => {
  const bids: [string, string][] = [
    ['0.05', '1'],
    ['0.049', '2'],
    ['0.048', '5'],
  ];

  test('qty within the first level: 10% buffer off the first level', () => {
    expect(sweepPrice(bids, 0.5, 'sell')).toBe('0.045');
  });

  test('reaches the second level: buffer off that level', () => {
    expect(sweepPrice(bids, 2, 'sell')).toBe('0.0441');
  });

  test('insufficient depth: priced at the worst level, the rest is canceled by IOC', () => {
    expect(sweepPrice(bids, 100, 'sell')).toBe('0.0432');
  });

  test('buy side buffers the other way (chase up 10%)', () => {
    const asks: [string, string][] = [['0.05', '10']];
    expect(sweepPrice(asks, 1, 'buy')).toBe('0.055');
  });
});

/**
 * Balance downsizing: when a plan order's price is reached, shrink to what the
 * balance at that moment can afford.
 * OKX option example: multiplier 0.01 BTC/contract, step 0.01, minimum 0.01.
 */
describe('clampBaseQtyToBalance', () => {
  const base = { price: 0.05, step: 0.01, minBase: 0.01 };

  test('balance covers the original qty: no shrink (undefined)', () => {
    expect(
      clampBaseQtyToBalance({ ...base, avail: 1, baseQty: 0.1 }),
    ).toBeUndefined();
  });

  test('insufficient balance: rounds down to the step', () => {
    // Available 0.0126 / 0.05 = 0.252 base → floored to step 0.01 = 0.25
    expect(clampBaseQtyToBalance({ ...base, avail: 0.0126, baseQty: 1 })).toBe(
      0.25,
    );
  });

  test('cannot afford even the minimum order size: insufficient (caller records failed + ALERT)', () => {
    expect(clampBaseQtyToBalance({ ...base, avail: 0.0004, baseQty: 1 })).toBe(
      'insufficient',
    );
  });

  test('exactly enough for one minimum order size: shrinks to the minimum instead of failing', () => {
    expect(clampBaseQtyToBalance({ ...base, avail: 0.0005, baseQty: 1 })).toBe(
      0.01,
    );
  });

  test('float error does not eat a whole step (0.03/0.05 should give 0.6, not 0.59)', () => {
    expect(
      clampBaseQtyToBalance({ ...base, avail: 0.03, baseQty: 1 }),
    ).toBeCloseTo(0.6, 10);
  });

  test('balance unknown / 0: not failed here, returns undefined and lets the exchange reject', () => {
    expect(
      clampBaseQtyToBalance({ ...base, avail: 0, baseQty: 1 }),
    ).toBeUndefined();
  });

  test('invalid inputs (non-positive price/qty/step) never shrink', () => {
    expect(
      clampBaseQtyToBalance({ ...base, price: 0, avail: 1, baseQty: 1 }),
    ).toBeUndefined();
    expect(
      clampBaseQtyToBalance({ ...base, avail: 1, baseQty: 0 }),
    ).toBeUndefined();
    expect(
      clampBaseQtyToBalance({ ...base, step: 0, avail: 0.001, baseQty: 1 }),
    ).toBeUndefined();
  });
});

/** Pre-launch audit #1: aligning close trigger qty to the contract grid */
describe('floorToStep', () => {
  test('rounds down to the step', () => {
    expect(floorToStep(0.025, 0.01)).toBeCloseTo(0.02, 12);
    expect(floorToStep(0.005, 0.01)).toBeCloseTo(0, 12);
  });

  test('float noise does not drop a whole step (0.3/0.1 = 2.9999…)', () => {
    expect(floorToStep(0.3, 0.1)).toBeCloseTo(0.3, 12);
    expect(floorToStep(0.05, 0.01)).toBeCloseTo(0.05, 12);
  });

  test('returns the input unchanged when the step is invalid', () => {
    expect(floorToStep(0.123, 0)).toBe(0.123);
  });
});

describe('alignCloseQty', () => {
  // OKX option definition: 1 contract = 0.01 BTC, lot step 0.01, minimum
  // order size 0.01
  const okx = { step: 0.01, minBase: 0.01 };

  test('OKX 1-contract position with 50/50 ladder: the first stage rounds up to the minimum executable qty instead of failing', () => {
    // srcFilled 0.01 × 50% = 0.005, off the grid — before the fix,
    // QTY_NOT_REPRESENTABLE → retriable:false → protection leg final failed
    expect(
      alignCloseQty({ target: 0.005, closable: 0.01, ...okx }),
    ).toBeCloseTo(0.01, 12);
  });

  test('OKX 5-contract position with 50/50: rounds down to the grid, stages never sum above the position', () => {
    const q1 = alignCloseQty({ target: 0.025, closable: 0.05, ...okx });
    expect(q1).toBeCloseTo(0.02, 12);
    // When stage 2 triggers, stage 1 has closed 0.02; 0.03 left closable
    const q2 = alignCloseQty({ target: 0.025, closable: 0.03, ...okx });
    expect(q2).toBeCloseTo(0.02, 12);
    expect((q1 as number) + (q2 as number)).toBeLessThanOrEqual(0.05 + 1e-12);
  });

  test('OKX 5-contract position with 33/33/34: every stage executable, always on the grid, total conserved', () => {
    const targets = [0.0165, 0.0165, 0.017];
    let closable = 0.05;
    let total = 0;
    for (const target of targets) {
      const q = alignCloseQty({ target, closable, ...okx });
      expect(q).not.toBe('nothing_closable');
      const qty = q as number;
      // On the grid
      expect(Math.abs(qty / 0.01 - Math.round(qty / 0.01))).toBeLessThan(1e-9);
      // Never above the current closable qty
      expect(qty).toBeLessThanOrEqual(closable + 1e-12);
      total += qty;
      closable -= qty;
    }
    expect(total).toBeLessThanOrEqual(0.05 + 1e-12);
  });

  test('Deribit step=0.1: 0.1 BTC position with 50/50, the first stage rounds up to the minimum and executes', () => {
    expect(
      alignCloseQty({ target: 0.05, closable: 0.1, step: 0.1, minBase: 0.1 }),
    ).toBeCloseTo(0.1, 12);
  });

  test('closable qty below the minimum after alignment: takes the existing "nothing closable" soft close-out, no order that is bound to be rejected', () => {
    expect(
      alignCloseQty({ target: 0.05, closable: 0.09, step: 0.1, minBase: 0.1 }),
    ).toBe('nothing_closable');
  });

  test('invariant: never exceeds the aligned closable qty (no overselling)', () => {
    expect(alignCloseQty({ target: 1, closable: 0.034, ...okx })).toBeCloseTo(
      0.03,
      12,
    );
    // The minimum-qty fallback never exceeds closable either: the fallback
    // branch is only reached when closableAligned ≥ minBase
    expect(
      alignCloseQty({ target: 0.004, closable: 0.012, ...okx }),
    ).toBeCloseTo(0.01, 12);
  });
});

/**
 * Pre-launch audit #2-R2: foreign sell order reservation on the tp trigger
 * path (not cancelled, but must be counted)
 */
describe('foreignSellReservedQty', () => {
  const symbol = 'BTC-27MAR26-70000-C';

  test('full-size sell order from another client: reserved = whole position → TP trigger computes closable=0 and takes nothing_closable', () => {
    // User holds 10 contracts (0.1 BTC) and placed a 0.1 sell in the exchange
    // app (no local row)
    const foreign = foreignSellReservedQty({
      open: [
        {
          symbol,
          side: 'sell',
          orderId: 'ex-1',
          clientOrderId: 'app-1',
          quantity: 0.1,
          filledQuantity: 0,
        },
      ],
      symbol,
      localExchangeOrderIds: new Set(),
      localClientOrderIds: new Set(),
    });
    expect(foreign).toBeCloseTo(0.1, 12);
    // Position 0.1 − (local 0 + foreign 0.1) = 0 → nothing_closable, not an
    // oversell
    expect(0.1 - foreign).toBeCloseTo(0, 12);
  });

  test('partially reserved: qty is clamped to the remaining closable qty', () => {
    const foreign = foreignSellReservedQty({
      open: [
        {
          symbol,
          side: 'sell',
          orderId: 'ex-1',
          quantity: 0.06,
          filledQuantity: 0.02, // remaining 0.04
        },
      ],
      symbol,
      localExchangeOrderIds: new Set(),
      localClientOrderIds: new Set(),
    });
    expect(foreign).toBeCloseTo(0.04, 12);
    const closable = 0.1 - foreign; // 0.06
    expect(
      alignCloseQty({ target: 0.1, closable, step: 0.01, minBase: 0.01 }),
    ).toBeCloseTo(0.06, 12);
  });

  test('local in-flight rows are exempted on both keys (exchangeOrderId / clientOrderId), not double-counted', () => {
    const open = [
      // Local row already has the order id written back
      {
        symbol,
        side: 'sell',
        orderId: 'ex-local-1',
        clientOrderId: 'hk-local-1',
        quantity: 0.03,
        filledQuantity: 0,
      },
      // Local row has no order id yet (write-back window): only clientOrderId
      // matches
      {
        symbol,
        side: 'sell',
        orderId: 'ex-local-2',
        clientOrderId: 'hk-local-2',
        quantity: 0.02,
        filledQuantity: 0,
      },
      // A genuinely foreign order
      {
        symbol,
        side: 'sell',
        orderId: 'ex-app',
        clientOrderId: 'app-x',
        quantity: 0.05,
        filledQuantity: 0,
      },
    ];
    const foreign = foreignSellReservedQty({
      open,
      symbol,
      localExchangeOrderIds: new Set(['ex-local-1']),
      localClientOrderIds: new Set(['hk-local-1', 'hk-local-2']),
    });
    expect(foreign).toBeCloseTo(0.05, 12);
  });

  test('other instruments / buy orders are not counted', () => {
    const foreign = foreignSellReservedQty({
      open: [
        {
          symbol: 'ETH-27MAR26-4000-C',
          side: 'sell',
          orderId: 'a',
          quantity: 1,
          filledQuantity: 0,
        },
        { symbol, side: 'buy', orderId: 'b', quantity: 1, filledQuantity: 0 },
      ],
      symbol,
      localExchangeOrderIds: new Set(),
      localClientOrderIds: new Set(),
    });
    expect(foreign).toBe(0);
  });
});

/**
 * Audit T3: when our own slippage buffer pushes an SL's IOC close price out of
 * the price band, the exchange rejects the whole order (OKX 51006 / Deribit
 * 10005) and the protection effectively doesn't work. Same definition as api.
 */
describe('clampToPriceBand', () => {
  test('sell buffer price below the minimum sell price → clamped to the band edge', () => {
    expect(clampToPriceBand('0.0432', 'sell', { minSell: '0.05' })).toBe(
      '0.05',
    );
  });

  test('unchanged within the band; buy orders check maxBuy', () => {
    expect(clampToPriceBand('0.06', 'sell', { minSell: '0.05' })).toBe('0.06');
    expect(clampToPriceBand('0.06', 'buy', { maxBuy: '0.055' })).toBe('0.055');
  });

  test('no band / band unavailable → returned unchanged (missing info does not escalate into blocking the close)', () => {
    expect(clampToPriceBand('0.0432', 'sell', undefined)).toBe('0.0432');
    expect(clampToPriceBand('0.0432', 'sell', {})).toBe('0.0432');
  });
});

/**
 * Audit T3 (engine-side follow-up): when the counterparty price itself is
 * outside the band, don't send an IOC doomed to fill nothing.
 * Same definition as bookTopOutsideBand in api's option-order.
 */
describe('bookTopOutsideBand', () => {
  test('best bid below the minimum sell price: no valid executable price for a sell close → blocked (soft failure, monitoring continues)', () => {
    expect(bookTopOutsideBand('0.04', 'sell', { minSell: '0.05' })).toBe(true);
  });

  test('best bid within the band (including right at the edge): allowed, clampToPriceBand clamps the sweep price', () => {
    expect(bookTopOutsideBand('0.05', 'sell', { minSell: '0.05' })).toBe(false);
    expect(bookTopOutsideBand('0.06', 'sell', { minSell: '0.05' })).toBe(false);
  });

  test('buy side checks maxBuy: blocked only when the best ask is above the maximum buy price', () => {
    expect(bookTopOutsideBand('0.06', 'buy', { maxBuy: '0.055' })).toBe(true);
    expect(bookTopOutsideBand('0.05', 'buy', { maxBuy: '0.055' })).toBe(false);
  });

  test('no band / empty band / invalid book price never block (missing info does not escalate into blocking the close)', () => {
    expect(bookTopOutsideBand('0.04', 'sell', undefined)).toBe(false);
    expect(bookTopOutsideBand('0.04', 'sell', {})).toBe(false);
    expect(bookTopOutsideBand('', 'sell', { minSell: '0.05' })).toBe(false);
    expect(bookTopOutsideBand('0', 'sell', { minSell: '0.05' })).toBe(false);
  });

  test('division of labor with clampToPriceBand: within the band, a sweep price clamped to the band edge can still fill through', () => {
    const band = { minSell: '0.045' };
    expect(bookTopOutsideBand('0.05', 'sell', band)).toBe(false);
    // After the sweep 0.0432 < 0.045 → clamped to 0.045; the best bid 0.05 is
    // above it, so the IOC can still fill
    expect(clampToPriceBand('0.0432', 'sell', band)).toBe('0.045');
  });
});

describe('lastStageTarget: the last stage absorbs the dust floored off earlier stages (review item 7)', () => {
  const stages = (closed: number[]) =>
    closed.map((c, i) => ({
      stageIndex: i,
      ratioPct: [30, 30, 40][i] as number,
      closed: c,
    }));
  test('last stage = base × Σratio − already closed in the same kind', () => {
    // 0.005 × 30% = 0.0015 → floor 0.001; two stages close 0.001 each, the
    // last stage must close the remaining 0.003
    expect(
      lastStageTarget({
        baseFilled: 0.005,
        stageIndex: 2,
        ratioPct: 40,
        stages: stages([0.001, 0.001, 0]),
      }),
    ).toBeCloseTo(0.003, 9);
  });
  test('not the last stage / only one stage: no absorption, per-stage algorithm', () => {
    expect(
      lastStageTarget({
        baseFilled: 0.005,
        stageIndex: 1,
        ratioPct: 30,
        stages: stages([0.001, 0, 0]),
      }),
    ).toBeUndefined();
    expect(
      lastStageTarget({
        baseFilled: 1,
        stageIndex: 0,
        ratioPct: 50,
        stages: [{ stageIndex: 0, ratioPct: 50, closed: 0 }],
      }),
    ).toBeUndefined();
  });
  test('unfilled remainder of in-flight child orders of sibling stages also counts as "spoken for" (batch 5 review item 2)', () => {
    // Two stages 30/30, stage 0's 30% GTC limit order resting unfilled: last
    // stage target = 60% − 0 − 30% = 30%, not 60% — otherwise 90% is closed
    // in total once stage 0 fills
    expect(
      lastStageTarget({
        baseFilled: 1,
        stageIndex: 1,
        ratioPct: 30,
        stages: [
          { stageIndex: 0, ratioPct: 30, closed: 0, pending: 0.3 },
          { stageIndex: 1, ratioPct: 30, closed: 0 },
        ],
      }),
    ).toBeCloseTo(0.3, 9);
    // Partial fill: filled goes to closed, the rest to pending; the total is
    // still 0.3
    expect(
      lastStageTarget({
        baseFilled: 1,
        stageIndex: 1,
        ratioPct: 30,
        stages: [
          { stageIndex: 0, ratioPct: 30, closed: 0.1, pending: 0.2 },
          { stageIndex: 1, ratioPct: 30, closed: 0 },
        ],
      }),
    ).toBeCloseTo(0.3, 9);
  });
  /**
   * #695: the "last stage" is ordered by distance, not trigger order. When
   * the trailing tail (last stage) has a lower activation than a fixed stage
   * it can trigger first — the fixed stage is still live then, so the last
   * stage takes only its own share and doesn't eat the fixed stage's.
   */
  test('another stage of the same kind still in flight: no absorption (the first to arrive takes only its own share)', () => {
    expect(
      lastStageTarget({
        baseFilled: 1,
        stageIndex: 1,
        ratioPct: 50,
        stages: [
          { stageIndex: 0, ratioPct: 50, closed: 0, live: true },
          { stageIndex: 1, ratioPct: 50, closed: 0 },
        ],
      }),
    ).toBeUndefined();
    // Same shape with the fixed stage settled: absorbs as before
    expect(
      lastStageTarget({
        baseFilled: 1,
        stageIndex: 1,
        ratioPct: 50,
        stages: [
          { stageIndex: 0, ratioPct: 50, closed: 0.499, live: false },
          { stageIndex: 1, ratioPct: 50, closed: 0 },
        ],
      }),
    ).toBeCloseTo(0.501, 9);
  });
  test('Σratio > 100 (#695): the last stage closes only the group remainder, never above 100%', () => {
    // Fixed 90% closed + tail 50%: last stage = 100% − 90% = 10%
    expect(
      lastStageTarget({
        baseFilled: 1,
        stageIndex: 1,
        ratioPct: 50,
        stages: [
          { stageIndex: 0, ratioPct: 90, closed: 0.9 },
          { stageIndex: 1, ratioPct: 50, closed: 0 },
        ],
      }),
    ).toBeCloseTo(0.1, 9);
  });
  test('Σratio < 100 (partial coverage): the last stage goes only to the cumulative ratio, leaving the unallocated part alone', () => {
    expect(
      lastStageTarget({
        baseFilled: 1,
        stageIndex: 1,
        ratioPct: 20,
        stages: [
          { stageIndex: 0, ratioPct: 30, closed: 0.3 },
          { stageIndex: 1, ratioPct: 20, closed: 0 },
        ],
      }),
    ).toBeCloseTo(0.2, 9);
  });
});

/**
 * #695: same-side ratios may sum to > 100%, first come first served — a
 * staged leg's target never exceeds the group's remainder. The cap uses the
 * group remainder, not whole-position closable qty: when attach fans out per
 * batch, whole-position closable would close the excess out of other
 * batches.
 */
describe('capToGroupRemaining: a staged leg never exceeds the remainder of its group (#695)', () => {
  test('60% + 60%: the first stage closes 60%, the second gets only the remaining 40%', () => {
    expect(
      capToGroupRemaining({ target: 0.6, baseFilled: 1, groupSpoken: 0.6 }),
    ).toBeCloseTo(0.4, 9);
  });
  test('the 100% final stage closes everything first: the fixed 90% stage gets 0 (executor closes out as already_done)', () => {
    expect(
      capToGroupRemaining({ target: 0.9, baseFilled: 1, groupSpoken: 1 }),
    ).toBeCloseTo(0, 9);
  });
  test('does not change the result when the sum ≤ 100 (stage slices never exceed the base)', () => {
    expect(
      capToGroupRemaining({ target: 0.3, baseFilled: 1, groupSpoken: 0.4 }),
    ).toBeCloseTo(0.3, 9);
  });
  /**
   * #729: option staged legs go through the same cap (the executor's staged
   * branch ignores marketType). Quantities match the option smoke test's
   * scale: OKX 2 contracts = 0.02 BTC, two stages 60% + 60%.
   */
  test('option 0.02 BTC, 60% + 60%: the second stage is capped at the remaining 0.008, stops when fully closed', () => {
    expect(
      capToGroupRemaining({
        target: 0.02 * 0.6,
        baseFilled: 0.02,
        groupSpoken: 0.012,
      }),
    ).toBeCloseTo(0.008, 12);
    // The group was fully closed by an SL stage: the still-live TP stage gets
    // 0 → already_done
    expect(
      capToGroupRemaining({
        target: 0.012,
        baseFilled: 0.02,
        groupSpoken: 0.02,
      }),
    ).toBeCloseTo(0, 12);
  });
  test('unfilled remainder of other in-flight stages of the same kind also counts as "spoken for" (GTC limit stage resting)', () => {
    // 0.5 closed + another stage resting 0.3 unfilled: this stage gets at
    // most 0.2
    expect(
      capToGroupRemaining({ target: 0.5, baseFilled: 1, groupSpoken: 0.8 }),
    ).toBeCloseTo(0.2, 9);
  });
});

/**
 * Release #721 review: groupSpoken only counts **same-kind** in-flight
 * remainder. If a staged SL triggers while a whole-leg TP's GTC limit order
 * rests unfilled (the 30-minute TTL window) and that order were counted, the
 * SL stage's target would be capped to 0 → already_done → leg closes as
 * done and the SL disappears; when the limit order expires the position is
 * left with only a TP.
 */
describe('groupSpokenQty: in-flight remainder of a different kind does not count as "spoken for"', () => {
  const legs = [
    { id: 'tp-whole', kind: 'tp' },
    { id: 'sl-1', kind: 'sl' },
    { id: 'sl-2', kind: 'sl' },
  ];
  test('TP limit order resting with 1.0 unfilled: the group remainder for the SL stage is still the whole base', () => {
    const spoken = groupSpokenQty({
      legs,
      closed: new Map(),
      pending: new Map([['tp-whole', 1]]),
      kind: 'sl',
    });
    expect(spoken).toBe(0);
    expect(
      capToGroupRemaining({ target: 0.5, baseFilled: 1, groupSpoken: spoken }),
    ).toBeCloseTo(0.5, 9);
  });
  test('qty already closed by a different kind still counts: after the TP closes 0.3 the SL stage has only 0.7 left to claim', () => {
    expect(
      groupSpokenQty({
        legs,
        closed: new Map([['tp-whole', 0.3]]),
        pending: new Map([['tp-whole', 0.7]]),
        kind: 'sl',
      }),
    ).toBeCloseTo(0.3, 9);
  });
  test('in-flight remainder of the same kind still counts (60% + 60%, first come first served)', () => {
    expect(
      groupSpokenQty({
        legs,
        closed: new Map([['sl-1', 0.2]]),
        pending: new Map([['sl-1', 0.4]]),
        kind: 'sl',
      }),
    ).toBeCloseTo(0.6, 9);
  });
});

/**
 * #975: an out-of-range absolute concession (long `base − concession` ≤ 0)
 * degrades to placing at the base price, instead of returning a
 * non-retriable invalid_limit_price that sends the leg to final failed —
 * trailing legs in a protection set once had no upper bound on concession,
 * leaving the position unprotected at the moment of trigger. Same rule for
 * an out-of-range percentage concession (audit L18, usableOffsetPct).

 */
describe('perpLimitClosePrice: an absolute concession that crosses the bound falls back to the reference price (#975)', () => {
  const row = { id: 'leg-975', kind: 'sl' as const };
  test('long close sells: concession 5000 > reference price 2900 → placed at the reference price 2900', () => {
    expect(
      perpLimitClosePrice({
        base: 2900,
        execution: { limitOffsetAbs: '5000' },
        closeSide: 'sell',
        row,
      }),
    ).toBe(2900);
  });
  test('exactly equal to the reference price (order price = 0) also falls back', () => {
    expect(
      perpLimitClosePrice({
        base: 2900,
        execution: { limitOffsetAbs: '2900' },
        closeSide: 'sell',
        row,
      }),
    ).toBe(2900);
  });
  test('within bounds the concession applies as usual: sells go down, buys go up', () => {
    expect(
      perpLimitClosePrice({
        base: 2900,
        execution: { limitOffsetAbs: '5' },
        closeSide: 'sell',
        row,
      }),
    ).toBe(2895);
    expect(
      perpLimitClosePrice({
        base: 2900,
        execution: { limitOffsetAbs: '5000' },
        closeSide: 'buy',
        row,
      }),
    ).toBe(7900);
  });
});

/**
 * #1497: a perp limit close whose concession lands outside the exchange
 * price band used to be rejected (OKX 51006 / Bitget 25205-25206 →
 * PRICE_OUT_OF_RANGE → retriable:false → leg failed). It is now clamped to
 * PERP_BAND_EDGE_MARGIN inside the band edge and rounded to tick **inward**;
 * inside the band, or with no band, the price and the concession-direction
 * rounding are unchanged.
 */
describe('perpLimitCloseBandPx: perp limit close clamped to the price band (#1497)', () => {
  const band = { maxBuy: '105000.0', minSell: '95000.0' };
  const row = { id: 'leg-1497', kind: 'sl' as const };

  test('margin is 0.1%: 95000 floor → 95095, 105000 ceiling → 104895', () => {
    expect(PERP_BAND_EDGE_MARGIN).toBe(0.001);
  });

  test('long close (sell) conceded below the band floor → just inside the floor, rounds up (inward)', () => {
    const price = perpLimitClosePrice({
      base: 100000,
      execution: { limitOffsetPct: '8' },
      closeSide: 'sell',
      row,
    });
    expect(price).toBe(92000);
    expect(
      perpLimitCloseBandPx({ price: String(price), closeSide: 'sell', band }),
    ).toEqual({ px: '95095', bandClamped: true, priceRounding: 'up' });
  });

  test('short close (buy) conceded above the band ceiling → just inside the ceiling, rounds down (inward)', () => {
    const price = perpLimitClosePrice({
      base: 100000,
      execution: { limitOffsetPct: '8' },
      closeSide: 'buy',
      row,
    });
    expect(price).toBe(108000);
    expect(
      perpLimitCloseBandPx({ price: String(price), closeSide: 'buy', band }),
    ).toEqual({ px: '104895', bandClamped: true, priceRounding: 'down' });
  });

  test('inside the band clear of the margin: unchanged, rounding keeps the concession direction', () => {
    expect(
      perpLimitCloseBandPx({ price: '97000', closeSide: 'sell', band }),
    ).toEqual({ px: '97000', bandClamped: false, priceRounding: 'down' });
    expect(
      perpLimitCloseBandPx({ price: '95095', closeSide: 'sell', band }),
    ).toEqual({ px: '95095', bandClamped: false, priceRounding: 'down' });
    expect(
      perpLimitCloseBandPx({ price: '103000', closeSide: 'buy', band }),
    ).toEqual({ px: '103000', bandClamped: false, priceRounding: 'up' });
  });

  test('right on the edge (inside the band, inside the margin): pulled in too — the band rolls before the exchange checks', () => {
    expect(
      perpLimitCloseBandPx({ price: '95000', closeSide: 'sell', band }),
    ).toEqual({ px: '95095', bandClamped: true, priceRounding: 'up' });
    expect(
      perpLimitCloseBandPx({ price: '105000', closeSide: 'buy', band }),
    ).toEqual({ px: '104895', bandClamped: true, priceRounding: 'down' });
  });

  test('band unreadable / empty / one-sided: behaviour unchanged', () => {
    for (const b of [undefined, {}, { maxBuy: '105000' }]) {
      expect(
        perpLimitCloseBandPx({ price: '92000', closeSide: 'sell', band: b }),
      ).toEqual({ px: '92000', bandClamped: false, priceRounding: 'down' });
    }
    expect(
      perpLimitCloseBandPx({
        price: '108000',
        closeSide: 'buy',
        band: { minSell: '95000' },
      }),
    ).toEqual({ px: '108000', bandClamped: false, priceRounding: 'up' });
  });
});
