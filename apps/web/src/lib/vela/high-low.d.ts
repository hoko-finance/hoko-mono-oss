// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { NativeIndicatorOutput, OHLCV } from '@luxalgo/vela';
import type { registerNativeIndicator } from '@luxalgo/vela/plugin';
import { type RangedChart } from './visible-range';
export declare const HIGH_LOW_TYPE = "hoko-high-low";
export interface HighLowStyle {
    fmt: (price: number) => string;
    color: string;
}
type Lines = NonNullable<NativeIndicatorOutput['lines']>;
type Labels = NonNullable<NativeIndicatorOutput['labels']>;
export declare function highLowMarks(bars: readonly OHLCV[], viewport: {
    from: number;
    to: number;
} | undefined, style: HighLowStyle, lines: Lines, labels: Labels): void;
export declare function buildHighLow(bars: readonly OHLCV[], style: HighLowStyle, viewport?: {
    from: number;
    to: number;
}): Pick<NativeIndicatorOutput, 'lines' | 'labels'>;
export type HighLowStyleOf = (symbol: string) => HighLowStyle | null;
export interface HighLowHost {
    repaint(): void;
    detach(): void;
}
export declare function attachHighLowHost(key: string, styleOf: HighLowStyleOf): HighLowHost;
interface LayerChart extends RangedChart {
    indicators(): readonly {
        nativeType?: string | undefined;
    }[];
    addNativeIndicator(type: string, opts?: {
        inputs?: Record<string, string>;
    }): unknown;
}
export declare function registerHighLowLayer(register: typeof registerNativeIndicator): void;
export declare function highLowLayer(): Parameters<typeof registerNativeIndicator>[0];
export declare function mountHighLow(chart: LayerChart, key: string): void;
export {};
