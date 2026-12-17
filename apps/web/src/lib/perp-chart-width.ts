import type { ChartGrid } from '@/lib/vela/chart-grids';

/**
 * When the perp page drops its 1440px cap (#1707).
 *
 * The page normally matches the top navigation's width (`max-w-360`): on an
 * ultra-wide screen a full-width row would push the candles and the order
 * panel to opposite edges. That reason is gone once the chart is expanded
 * (the order panel and book give way), and a split layout is exactly where
 * the side margins hurt — two to six charts sharing 1440px, with blank
 * columns either side. A single expanded chart keeps the cap (user's call:
 * one chart that wide is mostly empty candle gaps).
 *
 * Kept out of the panel and the page so the combinations are tested in one
 * place; doesn't import Vela (first-screen bundle).
 */

/**
 * What the chart panel reports up: more than one cell. Only the desktop
 * basic chart splits — the small-screen sheet reads the saved layout but
 * draws cell 1 alone, and TradingView mode doesn't mount the basic chart at
 * all (its report is withdrawn on unmount)
 */
export function multiCellOf(grid: ChartGrid, sheet: boolean): boolean {
  return !sheet && grid !== '1';
}

/**
 * The ticker bar and the content below it span the window. Both rows switch
 * together so their left / right edges (same `px-4 md:px-6` padding) stay
 * aligned; the top navigation is global and keeps its cap
 */
export function spansWindow(p: {
  expanded: boolean;
  multiCell: boolean;
}): boolean {
  return p.expanded && p.multiCell;
}

/** The cap class, or nothing while the rows span the window */
export function pageWidthClass(wide: boolean): string | false {
  return !wide && 'max-w-360';
}
