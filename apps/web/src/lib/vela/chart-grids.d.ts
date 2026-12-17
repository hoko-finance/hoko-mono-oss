// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ChartLayoutDef, type ChartLayoutId } from '@hoko/schemas';
import type { MessageKey } from '@/i18n';
export type ChartGrid = ChartLayoutId;
export interface ChartGridDef extends ChartLayoutDef {
    label: MessageKey;
}
export declare const CHART_GRIDS: readonly ChartGridDef[];
export declare function chartGridDef(id: ChartGrid): ChartGridDef;
export declare function isChartGrid(v: string): v is ChartGrid;
export declare function cellCount(id: ChartGrid): number;
export declare function slotAreas(def: ChartLayoutDef): string[];
export interface IconRect {
    x: number;
    y: number;
    w: number;
    h: number;
}
export declare function layoutIconRects(def: ChartLayoutDef, size: number, gap: number): IconRect[];
