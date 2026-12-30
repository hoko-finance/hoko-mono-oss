// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type RendererLayerInstance } from '@luxalgo/vela/plugin';
import type { Bar } from './study-math';
export declare const FVG_TYPE = "hoko.fvg";
export declare const FVG_TIMEFRAMES: readonly ['5m', '15m', '1H', '4H', '12H', '1D', '1W'];
export type FvgTimeframe = (typeof FVG_TIMEFRAMES)[number];
export declare const FVG_COLORS: Readonly<Record<FvgTimeframe, string>>;
export declare const FVG_DEFAULT_BARS = 20;
export declare const FVG_MAX_BARS = 100;
export declare const FVG_DEFAULT_NEAREST = 3;
export interface FvgSettings {
    bars: number;
    followChart: boolean;
    nearest: number;
    on: Readonly<Record<FvgTimeframe, boolean>>;
    colors: Readonly<Record<FvgTimeframe, string>>;
    opacity: number;
    showLabels: boolean;
    showMidline: boolean;
}
export interface Fvg {
    side: 'bull' | 'bear';
    top: number;
    bottom: number;
    from: number;
    confirmedAt: number;
}
export declare const fvgTimeframeMs: (tf: FvgTimeframe) => number;
export declare function shownTimeframes(s: Pick<FvgSettings, 'on' | 'followChart' | 'nearest'>, chartTfMs: number): FvgTimeframe[];
export declare const fillsFrom: (tf: FvgTimeframe, at: number) => number;
export declare const fvgBarsNeeded: (n: number) => number;
export declare function findFvgs(bars: readonly Bar[], count: number, tfMs: number, at: number): Fvg[];
export declare function filledSince(zone: Fvg, chartBars: readonly Bar[], chartTfMs: number, since: number): boolean;
export interface FvgZone extends Fvg {
    tf: FvgTimeframe;
}
export interface FvgScene {
    id: string;
    symbol: string;
    hidden: number;
    zones: readonly FvgZone[];
    colors: Readonly<Record<FvgTimeframe, string>>;
    opacity: number;
    showLabels: boolean;
    showMidline: boolean;
}
export declare const fvgLabel: (tf: FvgTimeframe) => string;
export declare function placeLabels(labels: readonly {
    y: number;
    w: number;
}[], right: number): ({
    x: number;
} | null)[];
export declare function labelY(zone: {
    top: number;
    bottom: number;
}, pane: {
    top: number;
    bottom: number;
}): number;
export interface FvgArea {
    zone: FvgZone;
    left: number;
    top: number;
    right: number;
    bottom: number;
    label?: {
        left: number;
        top: number;
        right: number;
        bottom: number;
    };
}
export interface FvgSpots {
    label: FvgZone | null;
    zones: FvgZone[];
}
export declare function spotsAt(areas: readonly FvgArea[], x: number, y: number): FvgSpots;
export interface FvgStudySpots extends FvgSpots {
    id: string;
    symbol: string;
    hidden: number;
}
export declare function fvgSpotsIn(root: Element, clientX: number, clientY: number): FvgStudySpots[];
export declare function textOn(color: string): string;
export declare const sideBarX: (x: number) => number;
export declare function labelLayer(): RendererLayerInstance;
export declare function zoneLayer(): RendererLayerInstance;
export declare function ensureFvgLayer(): void;
