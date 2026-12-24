import { describe, expect, test } from 'bun:test';
import {
  closeLotsForSettlement,
  coinPremiumCurrency,
  hedgedFor,
  isHedged,
  type ProjectionFill,
  type ProjectionLot,
  projectFills,
  qtyTolerance,
  type ReconciledClose,
  realizedPnl,
  reattributeFillClose,
  reconcileAgainstSnapshot,
  resolveFillMarginMode,
  withinSettlementGrace,
} from './position-lots';

/**
 * Unit tests for the lot ledger projection. **They hit the pure-function
 * layer** (projectFills / reconcileAgainstSnapshot / realizedPnl) without a
 * database — the DB-driven layer only does "read a batch → call the pure
 * functions → write back → advance the cursor"; correctness lives entirely
 * here.
 *
 * Tests are organized by "what happens if this check is written backwards"
 * rather than by function branch: FIFO order, reversal, partial fills,
 * reduceOnly fallback, two-way reconciliation, fee allocation, PnL direction
 * and the four unknown conditions.
 */

let seq = 0;
const newId = () => `lot-${++seq}`;
const resetIds = () => {
  seq = 0;
};

function fill(over: Partial<ProjectionFill> & { id: string }): ProjectionFill {
  return {
    ts: 1_000,
    side: 'buy',
    qty: 1,
    price: 100,
    fee: 0,
    feeCurrency: 'USDT',
    orderId: 'ord-1',
    source: 'hoko',
    reduceOnly: null,
    // Default cross: most tests only care about FIFO itself; mode resolution
    // has its own describe
    marginMode: 'cross',
    simulated: false,
    ...over,
  };
}

function lot(over: Partial<ProjectionLot> & { id: string }): ProjectionLot {
  return {
    side: 'long',
    marginMode: 'cross',
    openedAt: 1_000,
    openQty: 1,
    remainingQty: 1,
    entryPrice: 100,
    entryFee: 0,
    feeCurrency: 'USDT',
    source: 'hoko',
    simulated: false,
    ...over,
  };
}

const project = (
  openLots: ProjectionLot[],
  batch: ProjectionFill[],
  usdQuoted = true,
) => {
  resetIds();
  return projectFills({ openLots, batch, usdQuoted, newId });
};

describe('open: the remainder opens a new lot', () => {
  test('a buy creates a long lot, a sell creates a short lot', () => {
    const buy = project(
      [],
      [fill({ id: 'f1', side: 'buy', qty: 2, price: 50 })],
    );
    expect(buy.lots).toHaveLength(1);
    expect(buy.lots[0]).toMatchObject({
      side: 'long',
      openQty: 2,
      remainingQty: 2,
      entryPrice: 50,
      source: 'hoko',
      isNew: true,
      openFillId: 'f1',
    });
    expect(buy.closes).toHaveLength(0);

    const sell = project([], [fill({ id: 'f2', side: 'sell', qty: 3 })]);
    expect(sell.lots[0]).toMatchObject({ side: 'short', openQty: 3 });
  });

  test('fills from other clients also create lots, with source recorded faithfully as external', () => {
    const r = project(
      [],
      [fill({ id: 'f1', source: 'external', orderId: null })],
    );
    expect(r.lots[0]).toMatchObject({ source: 'external', orderId: null });
  });

  test('strategy attribution is frozen onto the lot (the only basis for grouping reviews by strategy)', () => {
    const r = project([], [fill({ id: 'f1', templateId: 'tpl-9' })]);
    expect(r.lots[0]?.templateId).toBe('tpl-9');
  });

  test('fills with size 0 are skipped entirely (no empty lots)', () => {
    expect(project([], [fill({ id: 'f1', qty: 0 })]).lots).toHaveLength(0);
  });
});

describe('FIFO: first opened, first closed', () => {
  test('two lots; one close consumes the oldest', () => {
    const r = project(
      [
        lot({ id: 'A', openedAt: 1_000, openQty: 1, remainingQty: 1 }),
        lot({ id: 'B', openedAt: 2_000, openQty: 1, remainingQty: 1 }),
      ],
      [fill({ id: 'f1', side: 'sell', qty: 1, price: 120, ts: 3_000 })],
    );
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]?.lotId).toBe('A');
    // Only A was touched; B is unchanged and shouldn't be in the write-back set
    expect(r.lots.map((l) => l.id)).toEqual(['A']);
    expect(r.lots[0]?.remainingQty).toBe(0);
  });

  test('one large close spans several lots, settled one by one in order', () => {
    const r = project(
      [
        lot({ id: 'A', openedAt: 1_000, openQty: 1, remainingQty: 1 }),
        lot({ id: 'B', openedAt: 2_000, openQty: 2, remainingQty: 2 }),
        lot({ id: 'C', openedAt: 3_000, openQty: 5, remainingQty: 5 }),
      ],
      [fill({ id: 'f1', side: 'sell', qty: 2.5, price: 120, ts: 4_000 })],
    );
    expect(r.closes.map((c) => [c.lotId, c.qty])).toEqual([
      ['A', 1],
      ['B', 1.5],
    ]);
    expect(r.lots.find((l) => l.id === 'A')?.remainingQty).toBe(0);
    expect(r.lots.find((l) => l.id === 'B')?.remainingQty).toBe(0.5);
    expect(r.lots.find((l) => l.id === 'C')).toBeUndefined();
  });

  test('two lots opened in the same millisecond are ordered by id (otherwise two runs would settle in different orders)', () => {
    const r = project(
      [
        lot({ id: 'zzz', openedAt: 1_000 }),
        lot({ id: 'aaa', openedAt: 1_000 }),
      ],
      [fill({ id: 'f1', side: 'sell', qty: 1 })],
    );
    expect(r.closes[0]?.lotId).toBe('aaa');
  });

  test('existing lots passed out of order are still consumed by openedAt (independent of caller order)', () => {
    const r = project(
      [
        lot({ id: 'late', openedAt: 9_000 }),
        lot({ id: 'early', openedAt: 1_000 }),
      ],
      [fill({ id: 'f1', side: 'sell', qty: 1 })],
    );
    expect(r.closes[0]?.lotId).toBe('early');
  });

  test('partial close: the lot still has a remainder, closedAt is not set', () => {
    const r = project(
      [lot({ id: 'A', openQty: 5, remainingQty: 5 })],
      [fill({ id: 'f1', side: 'sell', qty: 2 })],
    );
    expect(r.lots[0]?.remainingQty).toBe(3);
    expect(r.closes[0]?.qty).toBe(2);
  });
});

describe('reversal: one fill closes the old position and opens a new one', () => {
  test('holding 1 long, selling 3 → closes 1 and opens a 2 short', () => {
    const r = project(
      [lot({ id: 'A', side: 'long', openQty: 1, remainingQty: 1 })],
      [fill({ id: 'f1', side: 'sell', qty: 3, price: 120, ts: 5_000 })],
    );
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({ lotId: 'A', qty: 1, closePrice: 120 });
    const opened = r.lots.filter((l) => l.isNew);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      side: 'short',
      openQty: 2,
      entryPrice: 120,
      openedAt: 5_000,
    });
  });

  test('a buy never offsets a same-direction long lot (only opposite ones)', () => {
    const r = project(
      [lot({ id: 'A', side: 'long', remainingQty: 5 })],
      [fill({ id: 'f1', side: 'buy', qty: 1 })],
    );
    expect(r.closes).toHaveLength(0);
    expect(r.lots.filter((l) => l.isNew)).toHaveLength(1);
  });
});

describe('intra-batch continuity: a lot opened in a batch can be closed by later fills in the same batch', () => {
  test('open 2 → close 1 (same batch of fills)', () => {
    const r = project(
      [],
      [
        fill({ id: 'f1', side: 'buy', qty: 2, price: 100, ts: 1_000 }),
        fill({ id: 'f2', side: 'sell', qty: 1, price: 130, ts: 2_000 }),
      ],
    );
    const opened = r.lots.filter((l) => l.isNew);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.remainingQty).toBe(1);
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({
      lotId: opened[0]?.id as string,
      qty: 1,
      closePrice: 130,
      realizedPnlUsd: 30,
      pnlBasis: 'attributed',
    });
  });

  test('open 1 → close all → open 1 again: three fills, two lots, one settlement', () => {
    const r = project(
      [],
      [
        fill({ id: 'f1', side: 'buy', qty: 1, ts: 1_000 }),
        fill({ id: 'f2', side: 'sell', qty: 1, ts: 2_000 }),
        fill({ id: 'f3', side: 'buy', qty: 1, ts: 3_000 }),
      ],
    );
    expect(r.lots.filter((l) => l.isNew)).toHaveLength(2);
    expect(r.closes).toHaveLength(1);
  });
});

describe('reduceOnly fallback: reduce-only fills that do not match the ledger', () => {
  test('with no lot to offset, adds a genesis lot and settles it immediately, never opening a reverse position', () => {
    const r = project(
      [],
      [
        fill({
          id: 'f1',
          side: 'sell',
          qty: 2,
          price: 150,
          reduceOnly: true,
          ts: 7_000,
        }),
      ],
    );
    const opened = r.lots.filter((l) => l.isNew);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      // What got closed is the long (sell closes long), not the short
      side: 'long',
      source: 'genesis',
      entryPrice: null,
      remainingQty: 0,
    });
    expect(r.closes[0]).toMatchObject({
      qty: 2,
      closePrice: 150,
      pnlBasis: 'unknown',
      realizedPnlUsd: null,
    });
    expect(r.warnings.join(' ')).toContain('reduce-only');
  });

  test('when partially offsettable, only the excess goes to genesis', () => {
    const r = project(
      [lot({ id: 'A', side: 'long', openQty: 1, remainingQty: 1 })],
      [fill({ id: 'f1', side: 'sell', qty: 3, reduceOnly: true })],
    );
    expect(r.closes.map((c) => [c.qty, c.pnlBasis])).toEqual([
      [1, 'attributed'],
      [2, 'unknown'],
    ]);
  });

  test('reduceOnly=null (fill from another client, unknown) is treated as a regular fill, reversing normally', () => {
    const r = project(
      [],
      [fill({ id: 'f1', side: 'sell', qty: 2, reduceOnly: null })],
    );
    expect(r.lots[0]).toMatchObject({ side: 'short', source: 'hoko' });
    expect(r.closes).toHaveLength(0);
  });
});

describe('fee allocation', () => {
  test('opening fees are charged to the lot by opened size; on reversal only the opening part counts', () => {
    // Sell 4: 1 closes the long, 3 open a short; fee 8 → the short-opening
    // part gets 6
    const r = project(
      [
        lot({
          id: 'A',
          side: 'long',
          openQty: 1,
          remainingQty: 1,
          entryFee: 0,
        }),
      ],
      [fill({ id: 'f1', side: 'sell', qty: 4, fee: 8 })],
    );
    expect(r.lots.find((l) => l.isNew)?.entryFee).toBeCloseTo(6, 9);
    // The closed 1 gets 2
    expect(r.closes[0]?.fee).toBeCloseTo(2, 9);
  });

  test('on partial close, the opening fee is allocated to this segment by size', () => {
    const r = project(
      [lot({ id: 'A', openQty: 4, remainingQty: 4, entryFee: 4 })],
      [fill({ id: 'f1', side: 'sell', qty: 1, fee: 1 })],
    );
    // Open fee 4 covers 4 lots → this 1 lot gets 1; close fee 1 covers 1 lot →
    // all of it
    expect(r.closes[0]?.fee).toBeCloseTo(2, 9);
    expect(r.closes[0]?.feeUsd).toBeCloseTo(2, 9);
  });

  /**
   * The unified convention is **costs positive, fee kickbacks negative** (the
   * OKX adapter negates when mapping, Bitget passes through as is). A
   * negative fee = maker kickback, which must make net PnL **higher** than
   * the zero-fee case — deducting the absolute value as a cost would be off
   * by twice the kickback per trade, and once abs is persisted the sign can't
   * be recovered.
   */
  test('a fee kickback (negative fee) adds to the net amount, not deducted as a cost via abs', () => {
    const r = project(
      [
        lot({
          id: 'A',
          openQty: 1,
          remainingQty: 1,
          entryPrice: 100,
          entryFee: -1,
        }),
      ],
      [fill({ id: 'f1', side: 'sell', qty: 1, price: 110, fee: -1 })],
    );
    // Gross 10, a kickback of 1 on each side → net 12; the fee column keeps
    // the negative sign
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(12, 9);
    expect(r.closes[0]?.feeUsd).toBeCloseTo(-2, 9);
    expect(r.closes[0]?.fee).toBeCloseTo(-2, 9);
  });

  test('opening cost + closing fee kickback (the real shape for Bitget maker)', () => {
    const r = project(
      [
        lot({
          id: 'A',
          openQty: 1,
          remainingQty: 1,
          entryPrice: 100,
          entryFee: 1,
        }),
      ],
      [fill({ id: 'f1', side: 'sell', qty: 1, price: 110, fee: -0.25 })],
    );
    // Gross 10 − (1 − 0.25) = 9.25, not 8.75
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(9.25, 9);
    expect(r.closes[0]?.feeUsd).toBeCloseTo(0.75, 9);
  });
});

describe('realizedPnl: direction and the four unknown conditions', () => {
  const base = {
    usdQuoted: true,
    entryPrice: 100,
    closePrice: 120,
    qty: 2,
    entryFeeShare: 0,
    entryFeeCurrency: 'USDT',
    closeFeeShare: 0,
    closeFeeCurrency: 'USDT',
  } as const;

  test('long: (close − open) × size', () => {
    expect(realizedPnl({ ...base, lotSide: 'long' }).realizedPnlUsd).toBe(40);
  });

  test('short: (open − close) × size; getting it backwards would show losses as profits', () => {
    expect(realizedPnl({ ...base, lotSide: 'short' }).realizedPnlUsd).toBe(-40);
  });

  test('net: gross PnL minus fees on both sides', () => {
    const r = realizedPnl({
      ...base,
      lotSide: 'long',
      entryFeeShare: 1,
      closeFeeShare: 2,
    });
    expect(r.realizedPnlUsd).toBe(37);
    expect(r.feeUsd).toBe(3);
    expect(r.pnlBasis).toBe('attributed');
  });

  test.each([
    ['非 USD 计价（币本位期权）', { usdQuoted: false }],
    ['开仓价未知（genesis 批次）', { entryPrice: null }],
    ['平仓价未知（对账强制核销）', { closePrice: null }],
    [
      '开仓费币种非 USD 族（平台币抵扣）',
      { entryFeeShare: 1, entryFeeCurrency: 'OKB' },
    ],
    ['平仓费币种非 USD 族', { closeFeeShare: 1, closeFeeCurrency: 'BNB' }],
    ['费用币种缺失且费用非 0', { closeFeeShare: 1, closeFeeCurrency: null }],
  ])('%s → unknown, both columns null (never estimated)', (_label, over) => {
    const r = realizedPnl({ ...base, lotSide: 'long', ...over });
    expect(r.pnlBasis).toBe('unknown');
    expect(r.realizedPnlUsd).toBeNull();
    expect(r.feeUsd).toBeNull();
  });

  test('currency is irrelevant when the fee is 0 (still attributed)', () => {
    const r = realizedPnl({
      ...base,
      lotSide: 'long',
      closeFeeShare: 0,
      closeFeeCurrency: null,
    });
    expect(r.pnlBasis).toBe('attributed');
  });

  test('all lot projections for coin-margined options are unknown', () => {
    const r = project(
      [lot({ id: 'A', entryPrice: 0.03 })],
      [
        fill({
          id: 'f1',
          side: 'sell',
          qty: 1,
          price: 0.05,
          feeCurrency: 'BTC',
        }),
      ],
      false,
    );
    expect(r.closes[0]?.pnlBasis).toBe('unknown');
  });
});

describe('reconciliation: ledger > snapshot (an uncaptured close)', () => {
  test('forces FIFO settlement of the difference, close price empty, PnL marked unknown, and records an audit alert', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [
        lot({ id: 'A', openedAt: 1_000, openQty: 1, remainingQty: 1 }),
        lot({ id: 'B', openedAt: 2_000, openQty: 2, remainingQty: 2 }),
      ],
      snapshotQty: 1.5,
      at: 9_999,
      newId,
      label: 'perp/BTC-USDT-PERP/long',
      side: 'long',
      marginMode: 'cross',
      simulated: false,
    });
    // Difference 1.5: consume all of A (1) first, then take 0.5 from B
    expect(r.closes.map((c) => [c.lotId, c.qty])).toEqual([
      ['A', 1],
      ['B', 0.5],
    ]);
    for (const c of r.closes) {
      expect(c.closePrice).toBeNull();
      expect(c.closeFillId).toBeNull();
      expect(c.pnlBasis).toBe('unknown');
    }
    expect(r.warnings[0]).toContain('ledger 3 > snapshot 1.5');
  });

  test('snapshot at 0 (position fully closed externally) → ledger cleared', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [lot({ id: 'A', openQty: 2, remainingQty: 2 })],
      snapshotQty: 0,
      at: 1,
      newId,
      label: 'x',
      side: 'long',
      marginMode: 'cross',
      simulated: false,
    });
    expect(r.lots[0]?.remainingQty).toBe(0);
    expect(r.closes[0]?.qty).toBe(2);
  });
});

describe('reconciliation: ledger < snapshot (an uncaptured open / first seeding)', () => {
  test('adds a genesis lot with empty cost price and records an audit alert', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [lot({ id: 'A', openQty: 1, remainingQty: 1 })],
      snapshotQty: 3,
      at: 4_242,
      newId,
      label: 'perp/BTC-USDT-PERP/long',
      side: 'long',
      marginMode: 'cross',
      simulated: false,
    });
    expect(r.closes).toHaveLength(0);
    expect(r.lots).toHaveLength(1);
    expect(r.lots[0]).toMatchObject({
      source: 'genesis',
      entryPrice: null,
      openQty: 2,
      remainingQty: 2,
      openedAt: 4_242,
      isNew: true,
    });
    expect(r.warnings[0]).toContain('ledger 1 < snapshot 3');
  });

  test('empty ledger + snapshot has a position = first seeding (this is the "ledger opening" step)', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [],
      snapshotQty: 0.75,
      at: 1,
      newId,
      label: 'x',
      side: 'short',
      marginMode: 'cross',
      simulated: true,
    });
    expect(r.lots[0]).toMatchObject({
      side: 'short',
      source: 'genesis',
      openQty: 0.75,
      simulated: true,
    });
  });
});

describe('reconciliation: tolerance', () => {
  test('floating-point tail error triggers no rewrite', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [lot({ id: 'A', openQty: 1, remainingQty: 1 })],
      snapshotQty: 1 + 1e-12,
      at: 1,
      newId,
      label: 'x',
      side: 'long',
      marginMode: 'cross',
      simulated: false,
    });
    expect(r.lots).toHaveLength(0);
    expect(r.closes).toHaveLength(0);
    expect(r.warnings).toHaveLength(0);
  });

  test('a genuine one-unit difference is not swallowed by the tolerance', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [lot({ id: 'A', openQty: 1, remainingQty: 1 })],
      snapshotQty: 0.999,
      at: 1,
      newId,
      label: 'x',
      side: 'long',
      marginMode: 'cross',
      simulated: false,
    });
    expect(r.closes).toHaveLength(1);
  });

  test('tolerance basis matches positionLotsAmbiguous: max(1e-8, total×1e-6)', () => {
    // 1e-8 floor at small magnitudes, scaled by one ten-millionth at large ones
    expect(qtyTolerance(0)).toBe(1e-8);
    expect(qtyTolerance(0.001)).toBe(1e-8);
    expect(qtyTolerance(1)).toBeCloseTo(1e-6, 12);
    expect(qtyTolerance(1_000_000)).toBeCloseTo(1, 9);
  });
});

describe('end to end: the scenario the smoke script must cover', () => {
  /**
   * Hoko opens → manual add in the exchange app (external fill) → Hoko
   * partial close → exchange-side triggered close (external reduceOnly
   * fill). This scenario is the script of smoke-position-lots.ts, and also
   * this module's acceptance criterion.
   */
  test('after four steps: lot composition, remainders and PnL attribution all match', () => {
    const r = project(
      [],
      [
        // 1) Hoko opens long 1 @100
        fill({
          id: 'f1',
          side: 'buy',
          qty: 1,
          price: 100,
          fee: 0.5,
          ts: 1_000,
          source: 'hoko',
          orderId: 'ord-1',
        }),
        // 2) The user adds 2 @110 in the exchange app
        fill({
          id: 'f2',
          side: 'buy',
          qty: 2,
          price: 110,
          fee: 1,
          ts: 2_000,
          source: 'external',
          orderId: null,
        }),
        // 3) Hoko partially closes 1.5 @130 (FIFO: consume all of the first
        // batch, then 0.5 of the second)
        fill({
          id: 'f3',
          side: 'sell',
          qty: 1.5,
          price: 130,
          fee: 1.5,
          ts: 3_000,
          source: 'hoko',
          orderId: 'ord-2',
          reduceOnly: true,
        }),
        // 4) Exchange-side triggered close, the remaining 1.5 all closed @90
        fill({
          id: 'f4',
          side: 'sell',
          qty: 1.5,
          price: 90,
          fee: 1.5,
          ts: 4_000,
          source: 'external',
          orderId: null,
          reduceOnly: null,
        }),
      ],
    );

    const opened = r.lots.filter((l) => l.isNew);
    expect(opened.map((l) => [l.source, l.openQty])).toEqual([
      ['hoko', 1],
      ['external', 2],
    ]);
    // Fully closed, both batches at zero remaining, no genesis at all
    expect(opened.every((l) => l.remainingQty === 0)).toBe(true);
    expect(opened.some((l) => l.source === 'genesis')).toBe(false);

    // Three write-offs: f3 consumes A(1) and B(0.5), f4 consumes B's
    // remaining 1.5
    expect(r.closes.map((c) => [c.closeFillId, c.qty])).toEqual([
      ['f3', 1],
      ['f3', 0.5],
      ['f4', 1.5],
    ]);
    expect(r.closes.every((c) => c.pnlBasis === 'attributed')).toBe(true);

    // PnL: segment A (130-100)*1 - (0.5 + 1.5*1/1.5) = 30 - 1.5 = 28.5
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(28.5, 9);
    // B first segment (130-110)*0.5 - (1*0.5/2 + 1.5*0.5/1.5) = 10 - 0.75 =
    // 9.25
    expect(r.closes[1]?.realizedPnlUsd).toBeCloseTo(9.25, 9);
    // B second segment (90-110)*1.5 - (1*1.5/2 + 1.5) = -30 - 2.25 = -32.25
    expect(r.closes[2]?.realizedPnlUsd).toBeCloseTo(-32.25, 9);
  });

  test('reconciling with the snapshot after the scenario: no rewrite when fully closed', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [],
      snapshotQty: 0,
      at: 1,
      newId,
      label: 'x',
      side: 'long',
      marginMode: 'cross',
      simulated: false,
    });
    expect(r.lots).toHaveLength(0);
    expect(r.closes).toHaveLength(0);
  });
});

/**
 * Audit R4-1: direction attribution under hedge mode.
 *
 * These tests pin down "the same buy means different things in the two
 * position modes" — in the net model it first closes the short, while in
 * hedge mode it may be **opening a long on the other leg**. Getting it wrong
 * raises no error; it silently produces a fake realized PnL and swallows the
 * user's real position, so each case is pinned individually.
 */
describe('hedge mode: direction assignment must not guess', () => {
  const shortLot = () =>
    lot({
      id: 'L1',
      side: 'short',
      entryPrice: 100,
      openQty: 2,
      remainingQty: 2,
    });

  const hedgedProject = (
    openLots: ProjectionLot[],
    batch: ProjectionFill[],
  ) => {
    resetIds();
    return projectFills({
      openLots,
      batch,
      usdQuoted: true,
      newId,
      hedged: true,
    });
  };

  test('explicit open (reduceOnly=false): never offsets an opposite lot', () => {
    const r = hedgedProject(
      [shortLot()],
      [fill({ id: 'f1', side: 'buy', qty: 2, price: 80, reduceOnly: false })],
    );
    // The short batch is untouched; a separate long batch is opened
    expect(r.closes).toHaveLength(0);
    expect(r.lots).toHaveLength(1);
    expect(r.lots[0]).toMatchObject({
      side: 'long',
      openQty: 2,
      entryPrice: 80,
      isNew: true,
    });
  });

  test('under the net model the same buy still closes the short first (regression guard)', () => {
    const r = project(
      [shortLot()],
      [fill({ id: 'f1', side: 'buy', qty: 2, price: 80, reduceOnly: false })],
    );
    expect(r.closes).toHaveLength(1);
    // Short in at 100, out at 80 = 40 profit
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(40, 9);
    expect(r.closes[0]?.pnlBasis).toBe('attributed');
  });

  test('explicit close (reduceOnly=true): offsets as usual and PnL is attributable', () => {
    const r = hedgedProject(
      [shortLot()],
      [fill({ id: 'f1', side: 'buy', qty: 2, price: 80, reduceOnly: true })],
    );
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(40, 9);
    expect(r.closes[0]?.pnlBasis).toBe('attributed');
  });

  test('fill from another client (reduceOnly=null): size still offsets, PnL always unknown with a warning', () => {
    const r = hedgedProject(
      [shortLot()],
      [
        fill({
          id: 'f1',
          side: 'buy',
          qty: 2,
          price: 80,
          reduceOnly: null,
          source: 'external',
          orderId: null,
        }),
      ],
    );
    expect(r.closes).toHaveLength(1);
    // Quantity must keep up with the snapshot, so it still offsets
    expect(r.closes[0]?.qty).toBe(2);
    // But "how much was made" has no basis: never invent a number
    expect(r.closes[0]?.pnlBasis).toBe('unknown');
    expect(r.closes[0]?.realizedPnlUsd).toBeNull();
    expect(r.closes[0]?.feeUsd).toBeNull();
    expect(r.warnings.join('\n')).toContain('unattributable');
  });

  test('the remainder of the opening tier is not wrongly marked unknown: the new lot records its cost price as usual', () => {
    const r = hedgedProject(
      [shortLot()],
      [fill({ id: 'f1', side: 'sell', qty: 1, price: 120, reduceOnly: false })],
    );
    // sell + open = adding to the short; don't touch the existing short batch
    expect(r.closes).toHaveLength(0);
    expect(r.lots.filter((l) => l.isNew)).toHaveLength(1);
    expect(r.lots.find((l) => l.isNew)).toMatchObject({
      side: 'short',
      entryPrice: 120,
    });
  });
});

/**
 * #586: margin mode is the fourth projection key segment. Under OKX net
 * mode, cross and isolated on the same contract are two independent
 * positions (measured on demo trading 2026-09-27: with an existing isolated
 * short of 0.17, a cross buy of 0.17 opened a separate cross long on the
 * exchange instead of offsetting). These tests block "cross-mode write-off"
 * on every path: reverse offsetting, same-side pooling, reduceOnly genesis,
 * late open fills absorbing genesis, reconciliation seeding.
 */
describe('#586 margin mode buckets: cross and isolated are two positions', () => {
  test('the scenario from the issue: holding an isolated short, a cross buy does not settle against it (snapshot not caught up, hedged=false)', () => {
    const r = project(
      [
        lot({
          id: 'iso-short',
          side: 'short',
          marginMode: 'isolated',
          openQty: 0.17,
          remainingQty: 0.17,
          entryPrice: 200,
        }),
      ],
      [
        fill({
          id: 'cross-buy',
          side: 'buy',
          qty: 0.17,
          price: 190,
          reduceOnly: false,
          marginMode: 'cross',
        }),
      ],
    );
    // No write-off rows at all — previously this would have landed an
    // attributed "profitable" close row with entry 200 / exit 190, counted
    // into win rate and cumulative PnL
    expect(r.closes).toHaveLength(0);
    expect(r.lots).toHaveLength(1);
    expect(r.lots[0]).toMatchObject({
      side: 'long',
      marginMode: 'cross',
      openQty: 0.17,
      remainingQty: 0.17,
      entryPrice: 190,
      isNew: true,
    });
  });

  test('same direction in both modes: closing an isolated long only consumes isolated lots; older cross lots stay untouched', () => {
    const r = project(
      [
        lot({
          id: 'cross-long',
          marginMode: 'cross',
          openedAt: 1_000,
          entryPrice: 100,
        }),
        lot({
          id: 'iso-long',
          marginMode: 'isolated',
          openedAt: 2_000,
          entryPrice: 120,
        }),
      ],
      [
        fill({
          id: 'iso-sell',
          side: 'sell',
          qty: 1,
          price: 130,
          reduceOnly: true,
          marginMode: 'isolated',
          ts: 3_000,
        }),
      ],
    );
    expect(r.closes).toHaveLength(1);
    // Pure FIFO would kill the openedAt=1000 cross batch first and compute PnL
    // at a cost of 100
    expect(r.closes[0]).toMatchObject({
      lotId: 'iso-long',
      qty: 1,
      realizedPnlUsd: 10,
      pnlBasis: 'attributed',
    });
    expect(r.lots.map((l) => l.id)).toEqual(['iso-long']);
    expect(r.lots[0]?.remainingQty).toBe(0);
  });

  test('unknown mode (fill from another client) + contract in only one mode: assigned to that mode, PnL attributed as usual', () => {
    const r = project(
      [lot({ id: 'iso-long', marginMode: 'isolated', entryPrice: 100 })],
      [
        fill({
          id: 'ext-sell',
          side: 'sell',
          price: 110,
          orderId: null,
          source: 'external',
          marginMode: null,
        }),
      ],
    );
    expect(r.closes[0]).toMatchObject({
      lotId: 'iso-long',
      pnlBasis: 'attributed',
      realizedPnlUsd: 10,
    });
    expect(r.warnings).toHaveLength(0);
  });

  test('unknown mode + both modes coexisting = truly ambiguous: size offsets across modes, PnL always unknown with a warning', () => {
    const r = project(
      [
        lot({ id: 'cross-long', marginMode: 'cross', openedAt: 1_000 }),
        lot({ id: 'iso-long', marginMode: 'isolated', openedAt: 2_000 }),
      ],
      [
        fill({
          id: 'ext-sell',
          side: 'sell',
          qty: 3,
          price: 110,
          orderId: null,
          source: 'external',
          marginMode: null,
          ts: 3_000,
        }),
      ],
    );
    // Each consumes 1 (cross-mode FIFO), the remaining 1 reverses into a short
    expect(r.closes.map((c) => c.lotId)).toEqual(['cross-long', 'iso-long']);
    for (const c of r.closes) {
      expect(c.pnlBasis).toBe('unknown');
      expect(c.realizedPnlUsd).toBeNull();
    }
    const opened = r.lots.find((l) => l.isNew);
    expect(opened).toMatchObject({ side: 'short', openQty: 1 });
    expect(r.warnings.some((w) => w.includes('no margin mode'))).toBe(true);
  });

  test('a close with unknown mode only looks at opposite lots: lots in the other mode on the other side do not make it ambiguous', () => {
    // Demo-trading wrap-up scenario: cross long + isolated short both exist,
    // the snapshot is already empty, and the sell closing the long arrives
    // first
    const r = project(
      [
        lot({ id: 'cross-long', side: 'long', marginMode: 'cross' }),
        lot({ id: 'iso-short', side: 'short', marginMode: 'isolated' }),
      ],
      [
        fill({
          id: 'ext-sell',
          side: 'sell',
          price: 110,
          orderId: null,
          source: 'external',
          marginMode: null,
          ts: 3_000,
        }),
      ],
    );
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({
      lotId: 'cross-long',
      pnlBasis: 'attributed',
      realizedPnlUsd: 10,
    });
    expect(r.warnings).toHaveLength(0);
  });

  test('unknown mode, no opposite lots, empty snapshot: adds in the mode of the same-direction lots', () => {
    const r = project(
      [lot({ id: 'iso-long', marginMode: 'isolated' })],
      [
        fill({
          id: 'ext-buy',
          orderId: null,
          source: 'external',
          marginMode: null,
          ts: 3_000,
        }),
      ],
    );
    expect(r.lots.find((l) => l.isNew)?.marginMode).toBe('isolated');
  });

  test('unknown mode with neither snapshot nor lots: opens as cross (same basis as the snapshot column default)', () => {
    const r = project(
      [],
      [
        fill({
          id: 'ext-buy',
          orderId: null,
          source: 'external',
          marginMode: null,
        }),
      ],
    );
    expect(r.lots[0]?.marginMode).toBe('cross');
  });

  test('the snapshot mode also takes part in resolution: no lots but an isolated snapshot → the new lot is isolated', () => {
    resetIds();
    const r = projectFills({
      openLots: [],
      batch: [
        fill({
          id: 'ext-buy',
          orderId: null,
          source: 'external',
          marginMode: null,
        }),
      ],
      usdQuoted: true,
      newId,
      snapshotMarginModes: ['isolated'],
    });
    expect(r.lots[0]?.marginMode).toBe('isolated');
  });

  test('when reduce-only does not match the ledger, the added genesis lands in the mode of that fill', () => {
    const r = project(
      [lot({ id: 'cross-long', marginMode: 'cross' })],
      [
        fill({
          id: 'iso-sell',
          side: 'sell',
          reduceOnly: true,
          marginMode: 'isolated',
        }),
      ],
    );
    // A cross batch can't offset an isolated reduce-only fill
    expect(r.lots.find((l) => l.id === 'cross-long')).toBeUndefined();
    const genesis = r.lots.find((l) => l.source === 'genesis');
    expect(genesis).toMatchObject({ side: 'long', marginMode: 'isolated' });
    expect(r.closes[0]).toMatchObject({
      lotId: genesis?.id,
      pnlBasis: 'unknown',
    });
  });

  test('a late open reclaims only genesis lots of the same mode: a genesis in the other mode represents another position', () => {
    const r = project(
      [
        lot({
          id: 'g-iso',
          source: 'genesis',
          marginMode: 'isolated',
          entryPrice: null,
          openedAt: 5_000,
        }),
      ],
      [
        fill({
          id: 'cross-buy',
          reduceOnly: false,
          marginMode: 'cross',
          ts: 4_000,
        }),
      ],
    );
    // Not touched
    expect(r.lots.find((l) => l.id === 'g-iso')).toBeUndefined();
    expect(r.lots.find((l) => l.isNew)).toMatchObject({
      marginMode: 'cross',
      openQty: 1,
    });
    expect(r.warnings.some((w) => w.includes('absorbed'))).toBe(false);
  });

  test('genesis lots seeded by reconciliation carry the mode of the bucket', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [],
      snapshotQty: 2,
      at: 9_000,
      newId,
      label: 'perp/X/long/isolated',
      side: 'long',
      marginMode: 'isolated',
      simulated: false,
    });
    expect(r.lots[0]).toMatchObject({
      source: 'genesis',
      marginMode: 'isolated',
    });
  });

  test('resolveFillMarginMode: uses the value when present; one candidate → it, zero → cross, two → ambiguous and falls to cross', () => {
    expect(
      resolveFillMarginMode({
        fill: { marginMode: 'isolated' },
        candidates: ['cross'],
      }),
    ).toEqual({ mode: 'isolated', ambiguous: false });
    expect(
      resolveFillMarginMode({
        fill: { marginMode: null },
        candidates: ['isolated'],
      }),
    ).toEqual({ mode: 'isolated', ambiguous: false });
    expect(
      resolveFillMarginMode({ fill: { marginMode: null }, candidates: [] }),
    ).toEqual({ mode: 'cross', ambiguous: false });
    expect(
      resolveFillMarginMode({
        fill: { marginMode: null },
        candidates: ['isolated', 'cross', 'isolated'],
      }),
    ).toEqual({ mode: 'cross', ambiguous: true });
  });
});

describe('hedge mode check isHedged', () => {
  test('long and short both with size in the same mode = hedge mode', () => {
    expect(
      isHedged([
        { side: 'long', qty: 1, marginMode: 'cross' },
        { side: 'short', qty: 2, marginMode: 'cross' },
      ]),
    ).toBe(true);
  });

  test('#586: cross long + isolated short are two independent positions, not hedge mode', () => {
    expect(
      isHedged([
        { side: 'long', qty: 1, marginMode: 'cross' },
        { side: 'short', qty: 1, marginMode: 'isolated' },
      ]),
    ).toBe(false);
  });

  test('hedgedFor: the account position mode column takes priority; falls back to snapshot self-evidence only if never written', () => {
    const oneSided = [
      { side: 'long' as const, qty: 1, marginMode: 'cross' as const },
    ];
    const twoSided = [
      ...oneSided,
      { side: 'short' as const, qty: 1, marginMode: 'cross' as const },
    ];
    expect(hedgedFor('hedge', oneSided)).toBe(true);
    expect(hedgedFor('one_way', twoSided)).toBe(false);
    expect(hedgedFor(null, twoSided)).toBe(true);
    expect(hedgedFor(undefined, oneSided)).toBe(false);
  });

  test('size on only one side = not hedge mode (net and hedge agree here, so missing it is safe)', () => {
    expect(
      isHedged([
        { side: 'long', qty: 1, marginMode: 'cross' },
        { side: 'short', qty: 0, marginMode: 'cross' },
      ]),
    ).toBe(false);
    expect(isHedged([{ side: 'long', qty: 1, marginMode: 'cross' }])).toBe(
      false,
    );
    expect(isHedged([])).toBe(false);
  });
});

/**
 * Audit T1 (2026-09-02): ledger drift caused by the upstream "positions" and
 * "fills" endpoints becoming visible out of sync. Reproduced on OKX demo
 * trading as "one open, one close → 0 attributed, 3 unknown", with the
 * re-attach/amend gate returning 422 for the position's whole lifetime,
 * never self-healing.
 *
 * These pin three checks; reverting any one brings the drift back:
 * 1. a late open fill absorbs same-side genesis (rather than opening another
 *    and summing to 2× the snapshot);
 * 2. absorption only accepts "genesis seeded after the fill" — a genuinely
 *    external position must not be swallowed;
 * 3. when force-offsetting a difference, genesis goes first, leaving real
 *    batches with known cost to their own close fills.
 */
describe('T1 ledger drift: genesis reclaim and forced-settlement order', () => {
  test('a late opening fill reclaims the same-direction genesis, adding no net size and no fake close row', () => {
    // Reconciliation (52.148) seeded genesis before the fill became visible
    // (51.641)
    const genesis = lot({
      id: 'g1',
      side: 'long',
      openedAt: 52_148,
      openQty: 0.0002,
      remainingQty: 0.0002,
      entryPrice: null,
      source: 'genesis',
    });
    const r = project(
      [genesis],
      [
        fill({
          id: 'f-late',
          ts: 51_641,
          side: 'buy',
          qty: 0.0002,
          price: 77_398.9,
          reduceOnly: false,
        }),
      ],
    );
    const g = r.lots.find((l) => l.id === 'g1');
    expect(g?.remainingQty).toBe(0);
    expect(g?.openQty).toBe(0);
    // The real batch is created with its cost price; net qty is still 0.0002,
    // not doubled
    const real = r.lots.find((l) => l.isNew);
    expect(real?.entryPrice).toBe(77_398.9);
    expect(real?.remainingQty).toBe(0.0002);
    expect(r.lots.reduce((n, l) => n + l.remainingQty, 0)).toBe(0.0002);
    // Erasing isn't closing: no unknown realized PnL may appear out of nowhere
    expect(r.closes).toHaveLength(0);
    expect(r.warnings.join(' ')).toContain('absorbed');
  });

  test('genesis seeded before the fill = a genuinely external position, not reclaimed', () => {
    const foreign = lot({
      id: 'g-foreign',
      side: 'long',
      openedAt: 10_000,
      openQty: 1,
      remainingQty: 1,
      entryPrice: null,
      source: 'genesis',
    });
    const r = project(
      [foreign],
      [fill({ id: 'f1', ts: 20_000, side: 'buy', qty: 1, reduceOnly: false })],
    );
    expect(r.lots.find((l) => l.id === 'g-foreign')).toBeUndefined();
    expect(r.lots.filter((l) => l.isNew)).toHaveLength(1);
    expect(r.warnings.join(' ')).not.toContain('absorbed');
  });

  test('an already settled genesis is not reclaimed (shrinking openQty would break open = remainder + Σ closes)', () => {
    const partial = lot({
      id: 'g-part',
      side: 'long',
      openedAt: 52_000,
      openQty: 1,
      remainingQty: 0.4,
      entryPrice: null,
      source: 'genesis',
    });
    const r = project(
      [partial],
      [fill({ id: 'f1', ts: 51_000, side: 'buy', qty: 1, reduceOnly: false })],
    );
    expect(r.lots.find((l) => l.id === 'g-part')).toBeUndefined();
    expect(r.lots.filter((l) => l.isNew)).toHaveLength(1);
  });

  test('when force-settling a difference, genesis goes first; real lots are left to their own closing fills', () => {
    resetIds();
    const r = reconcileAgainstSnapshot({
      openLots: [
        // The real batch opened first (FIFO ahead), genesis seeded later
        lot({ id: 'real', openedAt: 1_000, openQty: 1, remainingQty: 1 }),
        lot({
          id: 'gen',
          openedAt: 2_000,
          openQty: 1,
          remainingQty: 1,
          entryPrice: null,
          source: 'genesis',
        }),
      ],
      snapshotQty: 1,
      at: 9_000,
      newId,
      label: 'perp/BTC-USDT-PERP/long',
      side: 'long',
      marginMode: 'cross',
      simulated: true,
    });
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]?.lotId).toBe('gen');
    expect(r.lots.find((l) => l.id === 'real')).toBeUndefined();
  });
});

/**
 * Expiry settlement → batch write-off.
 *
 * ## The hole it fills
 * At option expiry the exchange cancels all resting orders and delivers at
 * the settlement price, **producing no fills at all**. The three local flows
 * only "close out", so the ledger finds "ledger > snapshot" and
 * force-offsets these positions via `reconcile` with `pnl_basis` always
 * `unknown` — the review page counts an expiry settlement with **clear PnL**
 * as "unattributable", and it's missing from the denominators of cumulative
 * PnL and win rate.
 *
 * Yet that PnL exists: `option_settlements` holds the exchange's raw booked
 * value.
 */
describe('expiry settlement closeLotsForSettlement', () => {
  const settle = (
    over: Partial<Parameters<typeof closeLotsForSettlement>[0]>,
  ) =>
    closeLotsForSettlement({
      openLots: [],
      qty: 1,
      settlementId: 'stl-1',
      settlementPrice: 0,
      pnlUsd: -100,
      at: 9_000,
      side: 'long',
      simulated: false,
      ...over,
    });

  test('single lot fully settled: recorded as settlement type, PnL taken as-is from the amount booked by the exchange', () => {
    const r = settle({
      openLots: [lot({ id: 'a', openQty: 2, remainingQty: 2, entryPrice: 50 })],
      qty: 2,
      pnlUsd: -100,
    });
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]?.closeKind).toBe('settlement');
    expect(r.closes[0]?.settlementId).toBe('stl-1');
    expect(r.closes[0]?.closeFillId).toBeNull();
    expect(r.closes[0]?.pnlBasis).toBe('attributed');
    expect(r.closes[0]?.realizedPnlUsd).toBe(-100);
    expect(r.lots[0]?.remainingQty).toBe(0);
  });

  /**
   * One expiring contract may consist of several batches opened at different
   * times, and the review lists **per batch**. Hanging the whole PnL on the
   * first batch would make two batches expiring the same day one huge win and
   * one zero — they're really the same settlement. Allocating by quantity
   * makes it add up.
   */
  test('multiple lots: offset by FIFO, PnL allocated by size', () => {
    const r = settle({
      openLots: [
        lot({ id: 'a', openedAt: 1, openQty: 1, remainingQty: 1 }),
        lot({ id: 'b', openedAt: 2, openQty: 3, remainingQty: 3 }),
      ],
      qty: 4,
      pnlUsd: -80,
    });
    expect(r.closes.map((c) => [c.lotId, c.qty, c.realizedPnlUsd])).toEqual([
      ['a', 1, -20],
      ['b', 3, -60],
    ]);
  });

  /**
   * Non-USD-family quotes (coin-margined options book in BTC) are **never
   * estimated**: the caller passes null and this records unknown truthfully.
   * Putting a converted number into the stats is much worse than leaving it
   * empty.
   */
  test('non-USD-family quote currency → pnlBasis=unknown, never estimated', () => {
    const r = settle({
      openLots: [lot({ id: 'a' })],
      qty: 1,
      pnlUsd: null,
    });
    expect(r.closes[0]?.pnlBasis).toBe('unknown');
    expect(r.closes[0]?.realizedPnlUsd).toBeNull();
  });

  test('settled size below the ledger remainder offsets only that much; the rest is left to reconciliation', () => {
    const r = settle({
      openLots: [lot({ id: 'a', openQty: 5, remainingQty: 5 })],
      qty: 2,
    });
    expect(r.closes[0]?.qty).toBe(2);
    expect(r.lots[0]?.remainingQty).toBe(3);
  });

  test('does nothing when there is no lot to offset (the path upgrading existing reconcile rows lives in the driver)', () => {
    expect(settle({ openLots: [], qty: 3 }).closes).toHaveLength(0);
  });

  test('settlement charges no matching fee: fee is always 0, never invented', () => {
    const r = settle({ openLots: [lot({ id: 'a' })], qty: 1 });
    expect(r.closes[0]?.fee).toBe(0);
    expect(r.closes[0]?.feeUsd).toBe(0);
  });
});

/**
 * Window check for settlement grace.
 *
 * **Regression lock**: the first version only bounded the right side
 * (`now < expiry + grace`), so **not-yet-expired** contracts were swept in
 * too — effectively disabling reconciliation for every live option, showing
 * up only as a warn plus a `continue`, with no error. Discovered when this
 * log line appeared in the 2026-09-12 OKX demo smoke test:
 * `BTC-25SEP26-…` had 13 days left to expiry, yet was skipped as "expired,
 * awaiting settlement records".
 */
describe('withinSettlementGrace (reconciliation grace for expiry settlement)', () => {
  // Expiry time of BTC-25SEP26-…
  const EXPIRY = Date.UTC(2026, 8, 25, 8);
  const HOUR = 3_600_000;

  test('not yet expired → no grace (reconciliation as usual)', () => {
    expect(
      withinSettlementGrace('BTC-25SEP26-65000-C', EXPIRY - 13 * 24 * HOUR),
    ).toBeFalse();
    expect(
      withinSettlementGrace('BTC-25SEP26-65000-C', EXPIRY - 1),
    ).toBeFalse();
  });

  test('from expiry to within 26 hours → grace (wait for the settlement record before offsetting as unknown)', () => {
    expect(withinSettlementGrace('BTC-25SEP26-65000-C', EXPIRY)).toBeTrue();
    expect(
      withinSettlementGrace('BTC-25SEP26-65000-C', EXPIRY + 25 * HOUR),
    ).toBeTrue();
  });

  test('grace over → reconciliation allowed (if the record really is missing, offset as unknown)', () => {
    expect(
      withinSettlementGrace('BTC-25SEP26-65000-C', EXPIRY + 27 * HOUR),
    ).toBeFalse();
  });

  test('expiry undeterminable (perp symbol) → no grace', () => {
    expect(withinSettlementGrace('BTC-USDT-PERP', EXPIRY + HOUR)).toBeFalse();
  });
});

/**
 * #768: whether write-off rows whose direction/mode was unknown at
 * projection time, with ownership filled in later by fills, can be
 * recomputed. Production sample: a Bitget COMP isolated long taken out by its
 * own TP; at projection the fill was still external (reduce_only=null) and
 * the account in hedge mode → all 38 rows judged unknown; after ownership was
 * filled in, all four were present.
 */
describe('recomputing settlement rows after attribution backfill (#768)', () => {
  const base = {
    usdQuoted: true,
    positionMode: 'hedge' as const,
    qty: 3.16,
    fill: {
      side: 'sell' as const,
      price: 26.3,
      qty: 3.16,
      fee: 0.05,
      feeCurrency: 'USDT',
      reduceOnly: true as boolean | null,
      marginMode: 'isolated' as 'isolated' | 'cross' | null,
    },
    lot: {
      side: 'long' as const,
      marginMode: 'isolated' as const,
      source: 'hoko' as const,
      entryPrice: 26.18 as number | null,
      openQty: 6.32,
      entryFee: 0.1,
      feeCurrency: 'USDT',
    },
  };

  test('after backfill, recomputed from the real price difference, fees on both sides allocated by size', () => {
    const r = reattributeFillClose(base);
    // (26.3 − 26.18) × 3.16 − (0.1 × 3.16/6.32 + 0.05) = 0.3792 − 0.1
    expect(r?.realizedPnlUsd).toBeCloseTo(0.2792, 8);
    expect(r?.feeUsd).toBeCloseTo(0.1, 8);
  });

  test('fill mode still unknown → not recomputed (this is what a backfill that missed the mode looks like)', () => {
    expect(
      reattributeFillClose({
        ...base,
        fill: { ...base.fill, marginMode: null },
      }),
    ).toBeNull();
  });

  test('offset into the wrong bucket back when ambiguous (lot mode ≠ fill mode) → not recomputed; better undercounted than invented', () => {
    expect(
      reattributeFillClose({
        ...base,
        fill: { ...base.fill, marginMode: 'cross' },
      }),
    ).toBeNull();
  });

  test('reduceOnly still null in hedge mode → direction remains unknowable', () => {
    expect(
      reattributeFillClose({
        ...base,
        fill: { ...base.fill, reduceOnly: null },
      }),
    ).toBeNull();
  });

  test('reduceOnly not needed when net mode is known (net rules derive direction from buy/sell)', () => {
    expect(
      reattributeFillClose({
        ...base,
        positionMode: 'one_way',
        fill: { ...base.fill, reduceOnly: null },
      }),
    ).not.toBeNull();
  });

  test('legacy accounts with no position mode written are not allowed (they relied on snapshot self-evidence, which cannot be rechecked now)', () => {
    expect(
      reattributeFillClose({
        ...base,
        positionMode: null,
        fill: { ...base.fill, reduceOnly: null },
      }),
    ).toBeNull();
  });

  test('lot and fill in the same direction (a sell settled against a short lot) → data contradicts itself, not recomputed', () => {
    expect(
      reattributeFillClose({ ...base, lot: { ...base.lot, side: 'short' } }),
    ).toBeNull();
  });

  test('genesis lot with unknown cost price → not recomputed', () => {
    expect(
      reattributeFillClose({
        ...base,
        lot: { ...base.lot, source: 'genesis', entryPrice: null },
      }),
    ).toBeNull();
  });

  test('the four realizedPnl rules still apply: coin-margined / non-USD fees are still unknown', () => {
    expect(reattributeFillClose({ ...base, usdQuoted: false })).toBeNull();
    expect(
      reattributeFillClose({
        ...base,
        fill: { ...base.fill, feeCurrency: 'BGB' },
      }),
    ).toBeNull();
  });
});

/**
 * #769: snapshot before the **close** fill — reconciliation first
 * force-offsets the real batch as unknown, and the close fill arrives late.
 * Production sample, Bitget SOL: closed 03:23:23, reconciliation offset 39.9
 * at 03:23:29, the fill only arrived at 03:23:57, and a 39.9 genesis was
 * seeded. The late fill should absorb those offset rows and attribute by the
 * real entry price.
 */
describe('late closing fills reclaim reconciliation offset rows (#769)', () => {
  function rc(
    over: Partial<ReconciledClose> & { id: string },
  ): ReconciledClose {
    return {
      lotId: `lot-of-${over.id}`,
      side: 'short',
      marginMode: 'isolated',
      qty: 1,
      closedAt: 8_000,
      lotOpenedAt: 1_000,
      lotOpenQty: 1,
      lotEntryPrice: 119.132,
      lotEntryFee: 0,
      lotFeeCurrency: 'USDT',
      simulated: false,
      ...over,
    };
  }
  const closeFill = (over: Partial<ProjectionFill> = {}) =>
    fill({
      id: 'close',
      side: 'buy',
      qty: 39.9,
      price: 119.399,
      ts: 7_000,
      reduceOnly: true,
      marginMode: 'isolated',
      ...over,
    });
  const run = (
    batch: ProjectionFill[],
    reconciledCloses: ReconciledClose[],
    opts: { hedged?: boolean; openLots?: ProjectionLot[] } = {},
  ) => {
    resetIds();
    return projectFills({
      openLots: opts.openLots ?? [],
      batch,
      usdQuoted: true,
      newId,
      hedged: opts.hedged ?? true,
      reconciledCloses,
    });
  };

  test('SOL repro: offset after the fill → fully reclaimed, attributed at the real entry price, no genesis added', () => {
    const r = run(
      [closeFill()],
      [
        rc({ id: 'a', qty: 21.2, lotOpenQty: 21.2 }),
        rc({ id: 'b', qty: 18.7, lotOpenQty: 18.7, lotOpenedAt: 1_001 }),
      ],
    );
    expect(r.lots.filter((l) => l.source === 'genesis')).toHaveLength(0);
    expect(r.closes).toHaveLength(2);
    for (const c of r.closes) {
      expect(c.pnlBasis).toBe('attributed');
      expect(c.closePrice).toBe(119.399);
      expect(c.closeFillId).toBe('close');
    }
    // Short: (open − close) × qty
    const total = r.closes.reduce((n, c) => n + (c.realizedPnlUsd ?? 0), 0);
    expect(total).toBeCloseTo((119.132 - 119.399) * 39.9, 6);
    expect(r.reclaimed).toEqual([
      { closeId: 'a', remainingQty: 0 },
      { closeId: 'b', remainingQty: 0 },
    ]);
  });

  test('offset before the fill → unrelated to this fill, genesis added as before', () => {
    const r = run([closeFill()], [rc({ id: 'a', qty: 39.9, closedAt: 6_999 })]);
    expect(r.reclaimed).toEqual([]);
    expect(r.lots.filter((l) => l.source === 'genesis')).toHaveLength(1);
  });

  test('only part can be reclaimed: the reconcile row shrinks to the remainder; only the excess adds genesis', () => {
    const r = run([closeFill({ qty: 5 })], [rc({ id: 'a', qty: 3 })]);
    expect(r.closes.filter((c) => c.pnlBasis === 'attributed')).toHaveLength(1);
    expect(r.reclaimed).toEqual([{ closeId: 'a', remainingQty: 0 }]);
    const g = r.lots.filter((l) => l.source === 'genesis');
    expect(g).toHaveLength(1);
    expect(g[0]?.openQty).toBeCloseTo(2, 10);
  });

  test('fill smaller than the reconcile row: the reconcile row keeps the remainder', () => {
    const r = run(
      [closeFill({ qty: 1 })],
      [rc({ id: 'a', qty: 3, lotOpenQty: 3 })],
    );
    expect(r.reclaimed).toEqual([{ closeId: 'a', remainingQty: 2 }]);
  });

  test('offsets in a different margin mode are not reclaimed (another position)', () => {
    const r = run(
      [closeFill()],
      [rc({ id: 'a', qty: 39.9, marginMode: 'cross' })],
    );
    expect(r.reclaimed).toEqual([]);
  });

  test('same-direction offsets are not reclaimed (a buy only closes shorts)', () => {
    const r = run([closeFill()], [rc({ id: 'a', qty: 39.9, side: 'long' })]);
    expect(r.reclaimed).toEqual([]);
  });

  test('known open in hedge mode (reduceOnly=false) → not reclaimed; opens a new lot as usual', () => {
    const r = run(
      [closeFill({ reduceOnly: false })],
      [rc({ id: 'a', qty: 39.9 })],
    );
    expect(r.reclaimed).toEqual([]);
    expect(r.lots.filter((l) => l.isNew && l.side === 'long')).toHaveLength(1);
  });

  test('net mode: a late buy no longer opens a fake long', () => {
    const r = run(
      [closeFill({ reduceOnly: null })],
      [rc({ id: 'a', qty: 39.9 })],
      { hedged: false },
    );
    expect(r.lots.filter((l) => l.isNew)).toHaveLength(0);
    expect(r.closes[0]?.pnlBasis).toBe('attributed');
  });

  test('net-mode reversal: reclaims the short first; only the remainder opens a long', () => {
    const r = run(
      [closeFill({ reduceOnly: null, qty: 50 })],
      [rc({ id: 'a', qty: 39.9 })],
      { hedged: false },
    );
    const opened = r.lots.filter((l) => l.isNew);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ side: 'long', source: 'hoko' });
    expect(opened[0]?.openQty).toBeCloseTo(10.1, 8);
  });

  test('hedge mode with reduceOnly=null: reclaims size as usual but gives no PnL', () => {
    const r = run(
      [closeFill({ reduceOnly: null })],
      [rc({ id: 'a', qty: 39.9 })],
    );
    expect(r.reclaimed).toEqual([{ closeId: 'a', remainingQty: 0 }]);
    expect(r.closes[0]?.pnlBasis).toBe('unknown');
  });

  test('force-closed rows first: the lot still open is what the snapshot shows after the fill', () => {
    // Until this fix live lots went first: the fill closed them as well,
    // although reconcile had already taken its quantity off the ledger, and
    // the next round seeded them back as a genesis
    const r = run(
      [closeFill({ qty: 3 })],
      [rc({ id: 'a', qty: 2, lotOpenQty: 5 })],
      {
        openLots: [
          lot({
            id: 'live',
            side: 'short',
            marginMode: 'isolated',
            openQty: 2,
            remainingQty: 2,
          }),
        ],
      },
    );
    expect(r.closes.map((c) => [c.lotId, c.qty])).toEqual([
      ['lot-of-a', 2],
      ['live', 1],
    ]);
    expect(r.reclaimed).toEqual([{ closeId: 'a', remainingQty: 0 }]);
  });

  test('partial take-profit: reclaims its force-closed part and leaves the rest open', () => {
    // Short 2, TP of 1 fills, the snapshot (1) arrives before the fill does
    const r = run(
      [closeFill({ qty: 1, reduceOnly: null })],
      [rc({ id: 'a', lotId: 'live', qty: 1, lotOpenQty: 2 })],
      {
        hedged: false,
        openLots: [
          lot({
            id: 'live',
            side: 'short',
            marginMode: 'isolated',
            openQty: 2,
            remainingQty: 1,
          }),
        ],
      },
    );
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({
      lotId: 'live',
      qty: 1,
      pnlBasis: 'attributed',
    });
    expect(r.reclaimed).toEqual([{ closeId: 'a', remainingQty: 0 }]);
    expect(r.lots).toEqual([]);
  });

  test('a genesis row waits for the lot this batch opened: open and close both late', () => {
    const r = run(
      [
        fill({
          id: 'open',
          side: 'sell',
          qty: 1,
          price: 120,
          ts: 6_000,
          marginMode: 'isolated',
        }),
        closeFill({ qty: 1 }),
      ],
      [
        rc({
          id: 'g',
          lotSource: 'genesis',
          lotOpenedAt: 6_500,
          lotEntryPrice: null,
        }),
      ],
      { hedged: false },
    );
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({
      lotId: 'lot-1',
      pnlBasis: 'attributed',
    });
    expect(r.reclaimed).toEqual([]);
  });

  test('two fills in one batch: the later sees the remainder after the earlier reclaim', () => {
    const r = run(
      [
        closeFill({ id: 'c1', qty: 2, ts: 7_000 }),
        closeFill({ id: 'c2', qty: 2, ts: 7_500 }),
      ],
      [rc({ id: 'a', qty: 3, lotOpenQty: 3 })],
    );
    expect(r.reclaimed).toEqual([{ closeId: 'a', remainingQty: 0 }]);
    expect(r.lots.filter((l) => l.source === 'genesis')).toHaveLength(1);
  });
});

/**
 * Fills stored behind the projection cursor (consumeLateFills): later fills
 * on the account were projected first, so the batch may meet lots opened
 * after it. Local paper OKX ETH-USDT-PERP 2026-12-18: short 2.941 opened
 * 22:41:41, its attached SL bought it back 22:45:15, the fills were stored
 * 22:45:54 behind an option fill from 22:45:17.
 */
describe('fills stored behind the cursor (lateFills)', () => {
  const OPEN_AT = 1_000;
  const SL_AT = 5_000;
  const slFill = (over: Partial<ProjectionFill> = {}) =>
    fill({
      id: 'sl',
      side: 'buy',
      qty: 2.941,
      price: 1527.24,
      ts: SL_AT,
      reduceOnly: true,
      marginMode: 'isolated',
      ...over,
    });
  const short = (over: Partial<ProjectionLot> & { id: string }) =>
    lot({
      side: 'short',
      marginMode: 'isolated',
      openedAt: OPEN_AT,
      openQty: 2.941,
      remainingQty: 2.941,
      entryPrice: 1519.79,
      ...over,
    });
  const run = (
    openLots: ProjectionLot[],
    batch: ProjectionFill[],
    extra: {
      lateFills?: boolean;
      reconciledCloses?: ReconciledClose[];
    } = {},
  ) => {
    resetIds();
    return projectFills({ openLots, batch, usdQuoted: true, newId, ...extra });
  };

  test('paper ETH repro: the late SL closes the lot it was attached to, attributed', () => {
    const r = run([short({ id: 'eth' })], [slFill()], { lateFills: true });
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({
      lotId: 'eth',
      closeFillId: 'sl',
      pnlBasis: 'attributed',
    });
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(
      (1519.79 - 1527.24) * 2.941,
      6,
    );
    expect(r.lots.filter((l) => l.source === 'genesis')).toHaveLength(0);
  });

  test('a real lot opened after the late fill is out of reach (no inverted write-off)', () => {
    // The real lot was written off by reconcile already; what is left open is
    // a short the user opened after the SL fired
    const reopened = short({ id: 'reopen', openedAt: SL_AT + 2_000 });
    const late = run([reopened], [slFill()], { lateFills: true });
    expect(late.closes.map((c) => c.lotId)).not.toContain('reopen');
    // Reduce-only with nothing in reach: genesis, as for any unmatched close
    expect(late.lots.filter((l) => l.source === 'genesis')).toHaveLength(1);

    // In cursor order the same lot would be taken: the guard is opt-in
    const ordered = run([reopened], [slFill()]);
    expect(ordered.closes.map((c) => c.lotId)).toEqual(['reopen']);
  });

  test('a genesis opened after the late fill stays in reach (it stands for an older position)', () => {
    const g = short({
      id: 'g',
      source: 'genesis',
      openedAt: SL_AT + 30_000,
      entryPrice: null,
    });
    const r = run([g], [slFill()], { lateFills: true });
    expect(r.closes.map((c) => c.lotId)).toEqual(['g']);
  });

  test('reconcile rows: reclaimed on a lot opened before the fill, not on one opened after it', () => {
    const rc = (id: string, lotOpenedAt: number): ReconciledClose => ({
      id,
      lotId: `lot-of-${id}`,
      side: 'short',
      marginMode: 'isolated',
      qty: 2.941,
      closedAt: SL_AT + 39_000,
      lotOpenedAt,
      lotOpenQty: 2.941,
      lotEntryPrice: 1519.79,
      lotEntryFee: 0,
      lotFeeCurrency: 'USDT',
      simulated: false,
      lotSource: 'hoko',
    });
    // Only a row on a lot opened after the fill: out of reach when late,
    // taken in cursor order (the guard is opt-in)
    const late = run([], [slFill()], {
      lateFills: true,
      reconciledCloses: [rc('after', SL_AT + 1)],
    });
    expect(late.reclaimed).toEqual([]);
    expect(late.lots.filter((l) => l.source === 'genesis')).toHaveLength(1);
    const ordered = run([], [slFill()], {
      reconciledCloses: [rc('after', SL_AT + 1)],
    });
    expect(ordered.reclaimed).toEqual([{ closeId: 'after', remainingQty: 0 }]);

    // Both: the one opened before the fill is reclaimed, attributed
    const r = run([], [slFill()], {
      lateFills: true,
      reconciledCloses: [rc('after', SL_AT + 1), rc('before', OPEN_AT)],
    });
    expect(r.reclaimed).toEqual([{ closeId: 'before', remainingQty: 0 }]);
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]?.lotId).toBe('lot-of-before');
    expect(r.closes[0]?.pnlBasis).toBe('attributed');
  });

  /** A reconcile row on `lotId`, written after the late fill */
  const forced = (over: Partial<ReconciledClose>): ReconciledClose => ({
    id: 'rc',
    lotId: 'eth',
    side: 'short',
    marginMode: 'isolated',
    qty: 1,
    closedAt: SL_AT + 39_000,
    lotOpenedAt: OPEN_AT,
    lotOpenQty: 2.941,
    lotEntryPrice: 1519.79,
    lotEntryFee: 0,
    lotFeeCurrency: 'USDT',
    simulated: false,
    lotSource: 'hoko',
    ...over,
  });

  test('a late partial take-profit takes its force-closed row, not the part still open', () => {
    // Position 2.941, TP of 1 filled, reconcile force-closed 1: 1.941 left,
    // as in the snapshot
    const eth = short({ id: 'eth', remainingQty: 1.941 });
    const r = run([eth], [slFill({ qty: 1 })], {
      lateFills: true,
      reconciledCloses: [forced({})],
    });
    expect(r.reclaimed).toEqual([{ closeId: 'rc', remainingQty: 0 }]);
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({ qty: 1, pnlBasis: 'attributed' });
    // The open part isn't touched: ledger still equals the snapshot
    expect(r.lots).toEqual([]);
  });

  test('one fill over both the force-closed and the open part of a lot: one close row', () => {
    // The table takes one row per (lot, fill): two would lose the second
    const r = run(
      [short({ id: 'eth', remainingQty: 1.941 })],
      [slFill({ fee: 2.941 })],
      { lateFills: true, reconciledCloses: [forced({})] },
    );
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]?.qty).toBeCloseTo(2.941, 9);
    expect(r.closes[0]?.fee).toBeCloseTo(2.941, 9);
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(
      (1519.79 - 1527.24) * 2.941 - 2.941,
      6,
    );
    expect(r.lots[0]).toMatchObject({ id: 'eth', remainingQty: 0 });
  });

  test('a late open and its late close settle each other before any force-closed row', () => {
    // The genesis that stood in for the open was already force-closed
    const open = fill({
      id: 'op',
      side: 'sell',
      qty: 1,
      price: 1519.79,
      ts: OPEN_AT,
      marginMode: 'isolated',
    });
    const r = run([], [open, slFill({ qty: 1 })], {
      lateFills: true,
      reconciledCloses: [
        forced({
          lotId: 'g',
          lotSource: 'genesis',
          lotOpenedAt: OPEN_AT + 1_000,
          lotEntryPrice: null,
        }),
      ],
    });
    expect(r.closes).toHaveLength(1);
    expect(r.closes[0]).toMatchObject({
      lotId: 'lot-1',
      pnlBasis: 'attributed',
    });
    expect(r.reclaimed).toEqual([]);
  });

  test('nothing force-closed: FIFO holds, a lot of the same batch does not jump the queue', () => {
    const add = fill({
      id: 'add',
      side: 'sell',
      qty: 1,
      price: 1530,
      ts: OPEN_AT + 1_000,
      marginMode: 'isolated',
    });
    const r = run(
      [short({ id: 'old', openQty: 1, remainingQty: 1 })],
      [add, slFill({ qty: 1 })],
      { lateFills: true },
    );
    expect(r.closes.map((c) => c.lotId)).toEqual(['old']);
  });

  const atSnapshot = (openLots: ProjectionLot[], snapshotQty: number) =>
    reconcileAgainstSnapshot({
      openLots,
      snapshotQty,
      at: SL_AT + 60_000,
      newId,
      label: 'ETH',
      side: 'long',
      marginMode: 'isolated',
      simulated: false,
    });

  test('a late close with nothing in reach leaves no phantom lot behind', () => {
    // An exchange-side close carries no reduce-only flag; the only short is
    // one the user opened after it. The remainder opens a long, as in cursor
    // order, but marked: the ledger already held a newer lot
    const batch = [slFill({ reduceOnly: null })];
    resetIds();
    const r = projectFills({
      openLots: [short({ id: 'reopen', openedAt: SL_AT + 2_000 })],
      batch,
      usdQuoted: true,
      newId,
      lateFills: true,
      newestLotAt: new Map([['isolated', SL_AT + 2_000]]),
    });
    expect(r.lots).toHaveLength(1);
    expect(r.lots[0]).toMatchObject({ side: 'long', overtaken: true });

    // The snapshot has no long: dropped, no "unattributable" row
    const gone = atSnapshot(r.lots, 0);
    expect(gone.droppedLotIds).toEqual(['lot-1']);
    expect(gone.closes).toEqual([]);
    // It does have one: a real open, kept
    expect(atSnapshot(r.lots, 2.941)).toEqual({
      lots: [],
      closes: [],
      warnings: [],
    });
  });

  test('without later activity the lot is force-closed as before, so its own late close can still claim it', () => {
    const r = run([], [slFill({ reduceOnly: null })], { lateFills: true });
    expect(r.lots[0]?.overtaken).toBeUndefined();
    const forcedClose = atSnapshot(r.lots, 0);
    expect(forcedClose.droppedLotIds).toBeUndefined();
    expect(forcedClose.closes).toHaveLength(1);
  });

  test('dropping comes before force-closing, and only takes whole untouched lots', () => {
    const long = (over: Partial<ProjectionLot> & { id: string }) =>
      lot({ marginMode: 'isolated', openQty: 1, remainingQty: 1, ...over });
    // Real lot 1 + overtaken 1 against a snapshot of 1: the real one stays
    const r = atSnapshot(
      [long({ id: 'real' }), long({ id: 'late', overtaken: true })],
      1,
    );
    expect(r.droppedLotIds).toEqual(['late']);
    expect(r.closes).toEqual([]);
    expect(r.lots).toEqual([]);
    // Partly closed by a fill already: it was real, so it is force-closed
    const used = atSnapshot(
      [long({ id: 'late', openQty: 2, overtaken: true })],
      0,
    );
    expect(used.droppedLotIds).toBeUndefined();
    expect(used.closes).toHaveLength(1);
  });
});

/**
 * #774: coin-margined option PnL converted to USD at the index price at close
 * time (product definition: "统计时按平仓时的指数价折成 USD" (convert to USD at
 * the index price at close time for stats)). Production sample: Deribit
 * BTC-11SEP26-77000-C, opened 0.0215, closed 0.0205 BTC, qty 0.1, fees
 * 0.00003 BTC on each side — previously always "unattributable".
 */
describe('coin-margined options are converted to USD at the index price at close (#774)', () => {
  const base = {
    usdQuoted: false,
    lotSide: 'long' as const,
    entryPrice: 0.0215,
    closePrice: 0.0205,
    qty: 0.1,
    entryFeeShare: 0.00003,
    entryFeeCurrency: 'BTC',
    closeFeeShare: 0.00003,
    closeFeeCurrency: 'BTC',
  };

  test('price difference and coin-denominated fees are computed in coin first, then multiplied by the index price at close', () => {
    const r = realizedPnl({
      ...base,
      coin: { currency: 'BTC', usdRate: 111000 },
    });
    expect(r.pnlBasis).toBe('attributed');
    // Gross (0.0205 − 0.0215) × 0.1 = −0.0001 BTC; fees 0.00006 BTC; net
    // −0.00016 BTC
    expect(r.coin?.pnl).toBeCloseTo(-0.00016, 12);
    expect(r.coin?.currency).toBe('BTC');
    expect(r.coin?.usdRate).toBe(111000);
    expect(r.realizedPnlUsd).toBeCloseTo(-0.00016 * 111000, 8);
    expect(r.feeUsd).toBeCloseTo(0.00006 * 111000, 8);
  });

  test('the same rule for shorts (open − close)', () => {
    const r = realizedPnl({
      ...base,
      lotSide: 'short',
      coin: { currency: 'BTC', usdRate: 100000 },
    });
    // Gross +0.0001 BTC − fees 0.00006 = +0.00004 BTC
    expect(r.realizedPnlUsd).toBeCloseTo(4, 8);
  });

  test('no index price (null / 0) → honestly unknown, never substituted with a price from another time', () => {
    expect(
      realizedPnl({ ...base, coin: { currency: 'BTC', usdRate: null } })
        .pnlBasis,
    ).toBe('unknown');
    expect(
      realizedPnl({ ...base, coin: { currency: 'BTC', usdRate: 0 } }).pnlBasis,
    ).toBe('unknown');
  });

  test('coin-margined without coin passed keeps the legacy behavior (unknown)', () => {
    expect(realizedPnl(base).pnlBasis).toBe('unknown');
  });

  test('works with USD-family fees too: only the coin-denominated part is converted', () => {
    const r = realizedPnl({
      ...base,
      closeFeeShare: 2,
      closeFeeCurrency: 'USDC',
      coin: { currency: 'BTC', usdRate: 100000 },
    });
    // Gross −0.0001×1e5 = −10; open fee 0.00003×1e5 = 3; close fee 2 USD → −15
    expect(r.realizedPnlUsd).toBeCloseTo(-15, 8);
    expect(r.feeUsd).toBeCloseTo(5, 8);
  });

  test('fee in a third currency (platform token discount) → unknown', () => {
    expect(
      realizedPnl({
        ...base,
        closeFeeCurrency: 'OKB',
        coin: { currency: 'BTC', usdRate: 100000 },
      }).pnlBasis,
    ).toBe('unknown');
  });

  test('USD-quoted instruments ignore coin; the result is byte-identical to before and carries no raw value', () => {
    const usd = {
      ...base,
      usdQuoted: true,
      entryFeeCurrency: 'USDT',
      closeFeeCurrency: 'USDT',
    };
    const a = realizedPnl(usd);
    const b = realizedPnl({ ...usd, coin: { currency: 'BTC', usdRate: 1e5 } });
    expect(b).toEqual(a);
    expect(b.coin).toBeUndefined();
  });

  test('coinPremiumCurrency: only coin-margined options qualify', () => {
    expect(coinPremiumCurrency('option', 'BTC-11SEP26-77000-C', false)).toBe(
      'BTC',
    );
    expect(coinPremiumCurrency('option', 'ETH-22SEP26-2590-P', false)).toBe(
      'ETH',
    );
    // USD-margined options / perps (inverse contract formula differs) are
    // never converted
    expect(
      coinPremiumCurrency('option', 'SOL_USDC-26DEC26-200-C', true),
    ).toBeUndefined();
    expect(coinPremiumCurrency('perp', 'BTC-USD-PERP', false)).toBeUndefined();
  });

  test('projectFills: closing fills carrying an index price → settlement rows attributed with the raw value', () => {
    resetIds();
    const r = projectFills({
      openLots: [
        lot({
          id: 'l1',
          side: 'long',
          openQty: 0.1,
          remainingQty: 0.1,
          entryPrice: 0.0215,
          entryFee: 0.00003,
          feeCurrency: 'BTC',
        }),
      ],
      batch: [
        fill({
          id: 'c',
          side: 'sell',
          qty: 0.1,
          price: 0.0205,
          fee: 0.00003,
          feeCurrency: 'BTC',
          indexPrice: 111000,
        }),
      ],
      usdQuoted: false,
      coinCurrency: 'BTC',
      newId,
    });
    expect(r.closes[0]?.pnlBasis).toBe('attributed');
    expect(r.closes[0]?.realizedPnlUsd).toBeCloseTo(-17.76, 8);
    expect(r.closes[0]?.coin).toMatchObject({
      currency: 'BTC',
      usdRate: 111000,
    });
  });

  test('projectFills: when unknowable direction masks the PnL, the raw value is masked too', () => {
    resetIds();
    const r = projectFills({
      openLots: [lot({ id: 'l1', side: 'long', entryPrice: 0.02 })],
      batch: [
        fill({
          id: 'c',
          side: 'sell',
          price: 0.03,
          indexPrice: 1e5,
          feeCurrency: 'BTC',
        }),
      ],
      usdQuoted: false,
      coinCurrency: 'BTC',
      hedged: true,
      newId,
    });
    expect(r.closes[0]?.pnlBasis).toBe('unknown');
    expect(r.closes[0]?.coin).toBeUndefined();
  });

  test('settlement: coin-margined PnL allocated to lots by size, raw value allocated proportionally', () => {
    const r = closeLotsForSettlement({
      openLots: [
        lot({ id: 'a', openQty: 0.1, remainingQty: 0.1 }),
        lot({ id: 'b', openQty: 0.3, remainingQty: 0.3, openedAt: 2_000 }),
      ],
      qty: 0.4,
      settlementId: 's',
      settlementPrice: 76421.5,
      pnlUsd: -0.004 * 76421.5,
      coin: { pnl: -0.004, currency: 'BTC', usdRate: 76421.5 },
      at: 9_000,
      side: 'long',
      simulated: false,
    });
    expect(r.closes.map((c) => c.coin?.pnl)).toEqual([
      expect.closeTo(-0.001, 12),
      expect.closeTo(-0.003, 12),
    ]);
    expect(r.closes.every((c) => c.pnlBasis === 'attributed')).toBe(true);
  });
});
