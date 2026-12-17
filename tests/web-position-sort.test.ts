/**
 * Locks down the positions page's "按风险排序" (sort by risk) definition
 * (apps/web/src/lib/position-sort.ts).
 *
 * Two things are locked here, both of which fail **without any error**:
 *  - **Definition**: sorting must share its source with `riskTone`'s
 *    coloring (margin buffer consumption ratio). The old sort by distance to
 *    liquidation reached the opposite conclusion from the coloring on the same
 *    table — a 3x position 16% from liquidation had consumed 51% of its buffer
 *    (colored), a 10x one 5% away only 47% (not colored), yet sorting by
 *    distance put the latter first (#287, following #279 / PR #282).
 *  - **Transitivity**: the consumption ratio can be missing, while those rows
 *    often still have a distance-to-liquidation percentage. A mixed comparator
 *    of "compare ratios if both have one, otherwise distances" makes A>B, B>C
 *    and C>A hold at once, so `Array.sort`'s result depends on the initial
 *    order, showing up as "the order changes on every refresh". Below, the
 *    same rows run through every permutation, and the results must be
 *    identical position by position.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-leverage-basis). That's also why the logic lives in
 * lib/position-sort.ts — in lib/positions.ts it would pull in react-query and
 * the `@/` alias, which bun test can't resolve.
 */
import { describe, expect, test } from 'bun:test';
import {
  sortByLiquidationRisk,
  sortPositions,
} from '../apps/web/src/lib/position-sort';

interface Row {
  id: string;
  risk: {
    unrealizedPnlUsd?: string;
    liquidationDistancePct?: number;
    liquidationBufferUsedPct?: number;
    liquidationBucketPct?: number;
  };
}

const row = (
  id: string,
  risk: {
    used?: number;
    dist?: number;
    bucket?: number;
    pnl?: string;
  },
): Row => ({
  id,
  risk: {
    ...(risk.used !== undefined ? { liquidationBufferUsedPct: risk.used } : {}),
    ...(risk.dist !== undefined ? { liquidationDistancePct: risk.dist } : {}),
    ...(risk.bucket !== undefined ? { liquidationBucketPct: risk.bucket } : {}),
    ...(risk.pnl !== undefined ? { unrealizedPnlUsd: risk.pnl } : {}),
  },
});

const ids = (rows: Row[]) => rows.map((r) => r.id);

/**
 * All permutations: transitivity only breaks visibly under "a different
 * initial order"
 */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const p of permutations(rest)) out.push([items[i] as T, ...p]);
  }
  return out;
}

describe('sorting by risk = descending by margin buffer consumption ratio', () => {
  test('the #287 counterexample: 3x / 16% from liquidation / 51% consumed sorts before 10x / 5% from liquidation / 47% consumed', () => {
    const lowLev = row('3x', { used: 51, dist: 16 });
    const highLev = row('10x', { used: 47, dist: 5 });
    // Both initial orders reach the same conclusion, not by happening to keep
    // the original order
    expect(ids(sortByLiquidationRisk([highLev, lowLev]))).toEqual([
      '3x',
      '10x',
    ]);
    expect(ids(sortByLiquidationRisk([lowLev, highLev]))).toEqual([
      '3x',
      '10x',
    ]);
  });

  test('descending by consumption ratio, not ascending (copying it reversed turns this red)', () => {
    const rows = [
      row('a', { used: 12 }),
      row('b', { used: 88 }),
      row('c', { used: 50 }),
    ];
    expect(ids(sortByLiquidationRisk(rows))).toEqual(['b', 'c', 'a']);
  });

  test('still ordered within a tier (69% before just over 50%)', () => {
    const rows = [row('刚过50', { used: 50.4 }), row('近70', { used: 69 })];
    expect(ids(sortByLiquidationRisk(rows))).toEqual(['近70', '刚过50']);
  });

  test('does not mutate the original array', () => {
    const rows = [row('a', { used: 10 }), row('b', { used: 90 })];
    sortByLiquidationRisk(rows);
    expect(ids(rows)).toEqual(['a', 'b']);
  });

  test('sortPositions(by=risk) uses the same path', () => {
    const rows = [row('a', { used: 10 }), row('b', { used: 90 })];
    expect(ids(sortPositions(rows, 'risk'))).toEqual(['b', 'a']);
    // by=pnl is a separate path: descending by absolute PnL, unrelated to the
    // consumption ratio
    const pnlRows = [
      row('小', { used: 90, pnl: '-5' }),
      row('大', { used: 10, pnl: '900' }),
    ];
    expect(ids(sortPositions(pnlRows, 'pnl'))).toEqual(['大', '小']);
  });
});

describe('segments: ordered within, fixed between', () => {
  /**
   * Fallback tier (has a tier, ratio can't be computed) → has a ratio → only
   * distance → nothing at all.
   * Note `距3`'s 3% distance to liquidation is closer than any row in the
   * has-a-ratio segment, yet it still sorts after them — the order between
   * segments is **fixed** and isn't compared against the numbers inside them.
   */
  const rows = [
    row('消耗88', { used: 88, dist: 9 }),
    row('消耗51', { used: 51, dist: 16 }),
    row('消耗12', { used: 12, dist: 40 }),
    row('兜底1.8', { dist: 1.8, bucket: 100 }),
    row('兜底0.5', { dist: 0.5, bucket: 100 }),
    row('距3', { dist: 3 }),
    row('距30', { dist: 30 }),
    row('都没有', {}),
  ];
  const expected = [
    '兜底0.5',
    '兜底1.8',
    '消耗88',
    '消耗51',
    '消耗12',
    '距3',
    '距30',
    '都没有',
  ];

  test('segment order is fixed, each segment sorted in its own direction', () => {
    expect(ids(sortByLiquidationRisk(rows))).toEqual(expected);
  });

  test('the comparator is transitive: all permutations (40320 initial orders) give identical results', () => {
    for (const p of permutations(rows)) {
      expect(ids(sortByLiquidationRisk(p))).toEqual(expected);
    }
  });

  test('rows with a consumption ratio of 0 still belong to segment 1 (0 means "nothing consumed", not missing)', () => {
    const withZero = [row('距1', { dist: 1 }), row('消耗0', { used: 0 })];
    expect(ids(sortByLiquidationRisk(withZero))).toEqual(['消耗0', '距1']);
    expect(ids(sortByLiquidationRisk([...withZero].reverse()))).toEqual([
      '消耗0',
      '距1',
    ]);
  });

  /**
   * "Has a tier but no computable ratio" has only one origin: the absolute
   * fallback tier, <2% from liquidation — which `riskTone` colors the
   * harshest red. If it fell behind safe rows with a 0 ratio, the "sorting
   * contradicts coloring" this PR fixed would be reproduced exactly on the
   * most dangerous row (dirty entry price: the exchange returns 0, or the entry
   * price sits on the dangerous side of the liquidation price; see the probe
   * in position.test.ts).
   */
  test('the fallback tier (ratio not computable) sorts before all rows with a computable ratio', () => {
    const imminent = row('兜底', { dist: 1, bucket: 100 });
    const safe = row('安全', { used: 0, dist: 50 });
    const mid = row('消耗88', { used: 88, dist: 9 });
    expect(ids(sortByLiquidationRisk([safe, mid, imminent]))).toEqual([
      '兜底',
      '消耗88',
      '安全',
    ]);
    expect(ids(sortByLiquidationRisk([imminent, safe, mid]))).toEqual([
      '兜底',
      '消耗88',
      '安全',
    ]);
  });

  test('returned as is when the whole group is missing (no error, no reordering)', () => {
    const blank = [row('a', {}), row('b', {}), row('c', {})];
    expect(ids(sortByLiquidationRisk(blank))).toEqual(['a', 'b', 'c']);
  });
});
