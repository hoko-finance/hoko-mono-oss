import type { PositionRiskView } from '@hoko/schemas';

/**
 * The two sorts of the positions list ("按盈亏影响" (By PnL impact) / "按风险"
 * (By risk)).
 *
 * A separate module for the same reason as `portfolio-leverage`: these are
 * **pure criteria**; inside `lib/positions.ts` they'd drag in react-query and
 * the `@/` alias, which root `tests/` can't resolve, and the checks would
 * degrade into source scanning. `lib/positions.ts` still re-exports them as
 * is, so the page-side imports don't change.
 */

/**
 * Sorting looks only at three numbers in `risk`, so take the minimal set by
 * structure rather than pinning `PortfolioPositionRow` — callers get back the
 * row type they pass in (generic), and tests don't need to build a full
 * position row.
 */
export interface RiskSortable {
  risk: Pick<
    PositionRiskView,
    | 'unrealizedPnlUsd'
    | 'liquidationDistancePct'
    | 'liquidationBufferUsedPct'
    | 'liquidationBucketPct'
  >;
}

/**
 * By absolute unrealized PnL, descending (USD-converted first; unconvertible
 * rows go last rather than counting as 0)
 */
export function sortByPnlImpact<T extends RiskSortable>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const av = a.risk.unrealizedPnlUsd;
    const bv = b.risk.unrealizedPnlUsd;
    if (av === undefined && bv === undefined) return 0;
    // Rows not convertible to USD have no comparable magnitude: they go last
    // instead of mixing into the middle as 0
    if (av === undefined) return 1;
    if (bv === undefined) return -1;
    return Math.abs(Number(bv)) - Math.abs(Number(av));
  });
}

/**
 * Which segment a row falls in (smaller first). Order within a segment is
 * decided separately by `sortByLiquidationRisk`.
 *
 * Segmenting is there to **make the comparator transitive**; see the comment
 * below.
 *
 * Segment 0 is "**has a tier, but no computable consumption ratio**". Both
 * holding at once has only one possibility: it hit the **absolute fallback
 * tier** of <2% from liquidation (the other route in `liquidationBucket`
 * requires a computable consumption ratio). That tier was written exactly for
 * "one of the three prices is dirty and the consumption ratio can't be
 * computed at all" — and `riskTone` still colors it the most severe red.
 * Without its own segment such rows would fall into segment 2, after a pile of
 * safe positions with 0 consumption — replicating exactly the "sort contrary
 * to coloring" this PR fixes, on the most dangerous row. Within the segment,
 * ascending by distance to liquidation (this segment always has a distance).
 */
function riskSegment(row: RiskSortable): 0 | 1 | 2 | 3 {
  if (row.risk.liquidationBufferUsedPct !== undefined) return 1;
  if (row.risk.liquidationBucketPct !== undefined) return 0;
  if (row.risk.liquidationDistancePct !== undefined) return 2;
  return 3;
}

/**
 * By **margin buffer consumption ratio, descending** (more consumed = more
 * dangerous, first).
 *
 * The definition must share its source with `riskTone`'s coloring: the tiers
 * (`liquidationBucketPct`) are cut from this continuous value. This used to
 * sort by "distance to liquidation %" ascending, openly contradicting the
 * coloring on the same table — a 3x position 16% from liquidation has
 * consumed 51% of its buffer (colored), while a 10x position 5% from
 * liquidation has consumed only 47% (not colored), yet sorting by distance put
 * the latter first. Liquidation distance is itself a function of leverage and
 * doesn't mean the same thing across leverages, which is exactly why #279
 * replaced the tier definition.
 *
 * Not sorted by tier: one tier holds both just-over-50% and 69%, and discrete
 * values lose ordering within a tier.
 *
 * **Segmented: ordered within segments, fixed between them**: when the entry
 * price is dirty and so on the consumption ratio can't be computed, yet those
 * rows often still have a distance-to-liquidation %. A mixed comparator "by
 * consumption ratio when present, otherwise by distance" isn't transitive
 * (A>B, B>C, C>A can all hold), so `Array.sort`'s result depends on the
 * initial order, showing up as "the order changes on every refresh" rather
 * than an error. Segments: see `riskSegment` — segment 0 (fallback tier, no
 * computable consumption ratio) can't be dropped; dropping it replicates
 * "sort contrary to coloring" on the most dangerous row.
 */
export function sortByLiquidationRisk<T extends RiskSortable>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const seg = riskSegment(a);
    const other = riskSegment(b);
    if (seg !== other) return seg - other;
    // Segment 1: consumption ratio descending
    if (seg === 1) {
      return (
        (b.risk.liquidationBufferUsedPct as number) -
        (a.risk.liquidationBufferUsedPct as number)
      );
    }
    // Segments 0 / 2: only distance is comparable, ascending (closer = more
    // dangerous)
    if (seg === 0 || seg === 2) {
      return (
        (a.risk.liquidationDistancePct as number) -
        (b.risk.liquidationDistancePct as number)
      );
    }
    // Segment 3: nothing computable, unordered among themselves (sort is
    // stable, input order kept)
    return 0;
  });
}

export type PositionSort = 'pnl' | 'risk';

export function sortPositions<T extends RiskSortable>(
  rows: T[],
  by: PositionSort,
): T[] {
  return by === 'risk' ? sortByLiquidationRisk(rows) : sortByPnlImpact(rows);
}
