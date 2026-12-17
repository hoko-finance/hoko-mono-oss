// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type RendererLayerArgs } from '@luxalgo/vela/plugin';
import { type Bar } from './study-math';
export declare const HOVER_RULER_TYPE = "hoko.hover-ruler";
export type RangeStyle = 'none' | 'line' | 'background' | 'both';
export type AtrSide = 'top' | 'bottom' | 'both';
export interface HoverRulerParams {
    lookback: number;
    rangeStyle: RangeStyle;
    rangeColor: string;
    showCount: boolean;
    countEvery: number;
    countColor: string;
    showAtr: boolean;
    atrLength: number;
    atrMult: number;
    atrSide: AtrSide;
    atrColor: string;
    atrColorBottom: string;
}
export declare const DEFAULT_HOVER_RULER: HoverRulerParams;
export interface AtrSegment {
    side: 'top' | 'bottom';
    from: number;
    to: number;
}
export interface HoverRulerModel {
    first: number;
    last: number;
    hovered: number;
    complete: boolean;
    counts: {
        bar: number;
        n: number;
    }[];
    atr?: {
        value: number;
        segments: AtrSegment[];
    };
}
export declare function hoverRulerModel(bars: readonly Bar[], hovered: number, p: HoverRulerParams, atrSeries: readonly number[]): HoverRulerModel | null;
export declare function priceDecimals(bars: readonly Bar[]): number;
export declare function atrDecimals(bars: readonly Bar[]): number;
export declare function atrText(mult: number, value: number, decimals: number, end?: {
    price: number;
    decimals: number;
}): string;
export declare function hoverRulerHasContent(args: RendererLayerArgs): boolean;
export declare function ensureHoverRulerLayer(): void;
