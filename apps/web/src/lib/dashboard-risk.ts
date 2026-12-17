import type { PortfolioPositionRow } from '@hoko/schemas';
import { sortByLiquidationRisk } from './position-sort';

/**
 * The dashboard's risk figures, read from `/positions/summary`
 * (`usePositionsSummary`). Pure, so the criteria can be locked down by
 * tests; the page only renders what these return.
 *
 * Nothing here recomputes risk: liquidation distance, its tier and the sort
 * all come from the server's `risk` (same function as engine's liquidation
 * pushes), and "most at risk" reuses `sortByLiquidationRisk` — the same order
 * the positions page used — so the dashboard can't name a different position
 * than the one the user gets pushed about.
 */

type Row = Pick<
  PortfolioPositionRow,
  'key' | 'position' | 'risk' | 'perpTpsl' | 'platformTpsl' | 'planTpsl'
>;

/**
 * Whether a perp row has a stop-loss resting, in three states (the same
 * three as `perpTpsl`):
 * - `true` / `false` — read;
 * - `undefined` — the exchange-side legs weren't read this round. Not "no
 *   stop-loss": calling that a missing SL is the false alarm that makes users
 *   stack a second one (see `portfolioPositionRow.perpTpsl`).
 *
 * A stop on any of the three carriers counts — exchange position-level,
 * platform (engine) and plan-order. A platform or plan stop is found even
 * when the exchange side wasn't read: that's enough to say "has one".
 * Option rows are always `undefined` (this endpoint doesn't compute option
 * coverage).
 */
export function hasStopLoss(row: Row): boolean | undefined {
  if (row.position.ref.marketType !== 'perp') return undefined;
  const isSl = (l: { leg: string }) => l.leg === 'stopLoss';
  if (row.platformTpsl?.some(isSl) || row.planTpsl?.some(isSl)) return true;
  if (row.perpTpsl === undefined) return undefined;
  return row.perpTpsl.some(isSl);
}

export interface StopLossCoverage {
  /** Perp rows read and with no stop-loss on any carrier */
  missing: Row[];
  /** Perp rows whose protection wasn't read this round */
  unknown: number;
  /** Perp rows in total */
  perps: number;
}

export function stopLossCoverage(rows: readonly Row[]): StopLossCoverage {
  const out: StopLossCoverage = { missing: [], unknown: 0, perps: 0 };
  for (const r of rows) {
    if (r.position.ref.marketType !== 'perp') continue;
    out.perps += 1;
    const sl = hasStopLoss(r);
    if (sl === undefined) out.unknown += 1;
    else if (!sl) out.missing.push(r);
  }
  return out;
}

/**
 * The row closest to liquidation, by the server's buffer-consumption order;
 * undefined when no row has a liquidation figure (no leverage, options,
 * liquidation price on the safe side).
 */
export function mostAtRisk<T extends Row>(rows: readonly T[]): T | undefined {
  const measured = rows.filter(
    (r) =>
      r.risk.liquidationDistancePct !== undefined ||
      r.risk.liquidationBufferUsedPct !== undefined,
  );
  return sortByLiquidationRisk([...measured])[0];
}

/**
 * Key of a `/positions/summary` row, rebuilt from an
 * `/exchange-accounts/positions` row so the dashboard's list (live fetch) can
 * pick up the summary's risk for the same position. Mirrors the server's
 * `{accountId}:{symbol}:{side}[:{marginMode}]` (api lib/position-summary.ts);
 * it differs from `positionRowKey`, which always ends in `:`.
 */
export function summaryKeyOf(
  accountId: string,
  p: Pick<PortfolioPositionRow['position'], 'ref' | 'side' | 'marginMode'>,
): string {
  return `${accountId}:${p.ref.symbol}:${p.side}${p.marginMode ? `:${p.marginMode}` : ''}`;
}
