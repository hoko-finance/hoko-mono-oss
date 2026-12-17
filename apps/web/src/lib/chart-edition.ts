import type { ChartEdition } from '@/lib/chart-edition-types';

/**
 * Chart seam · open-source edition (#896, epic #891): no TradingView.
 *
 * `oss:export` overwrites the sibling chart-edition.ts with this file
 * (lib/tv/ and public/charting_library are stripped too). As a result:
 * - the "基础图表 / TradingView" (Basic chart / TradingView) switch on the
 *   perp page toolbar isn't rendered;
 * - users with a stored `tv` preference fall back to the basic chart (Vela
 *   open-source core, lib/vela/, #941); the check is resolvePerpChartMode in
 *   stores/ui.ts;
 * - the small-screen chart page (perp-chart-sheet.tsx) is the basic chart in
 *   both editions anyway (since #949 the hosted edition doesn't offer
 *   TradingView there either).
 *
 * The export shape must match chart-edition.ts (`ChartEdition`); in the
 * private repo this file is typechecked too, and chart-edition.seam.test.ts
 * drives the fallback check above.
 * Importing lib/tv/ here is **not allowed** (locked by Biome): the export
 * output has no such directory.
 */
export const TV_AVAILABLE: ChartEdition['TV_AVAILABLE'] = false;

export const PerpTvChart: ChartEdition['PerpTvChart'] = null;
