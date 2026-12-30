// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
type Chart = VelaWorkspace['chart'];
export declare const SHOW_ON_BANDS: readonly ['s', '1', '5', '15', '60', '240', 'D', 'W', 'M'];
export type ShowOnBand = (typeof SHOW_ON_BANDS)[number];
export declare function bandShown(showOn: readonly string[] | undefined, band: string): boolean;
export declare function toggleShowOn(showOn: readonly string[] | undefined, band: string): string[] | undefined;
export declare const PRICE_AXIS_W = 60;
export declare const TIME_AXIS_H = 26;
export declare function scaleGutterOf(cell: HTMLElement): number;
export declare function inChartBody(rect: {
    left: number;
    top: number;
    width: number;
    height: number;
}, x: number, y: number, priceAxisW?: number): boolean;
export interface DrawingMenuTarget {
    chart: Chart;
    cell: HTMLElement;
    drawingId: string;
    x: number;
    y: number;
}
export declare function drawingMenuTarget(e: Pick<MouseEvent, 'clientX' | 'clientY' | 'target'>, ws: {
    cell(id: string): {
        chart: Chart;
    } | undefined;
}): DrawingMenuTarget | null;
export {};
