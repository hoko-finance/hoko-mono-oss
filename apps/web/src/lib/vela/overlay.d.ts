// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { TradFiSession } from '@hoko/market-hours';
import type { Fill } from '@hoko/schemas';
import type { NativeIndicatorOutput, OHLCV } from '@luxalgo/vela';
import { type PriceLevel } from '@/lib/chart-overlays';
import { type ChartTimeframe } from './timeframes';
export interface OverlayInput {
    fills: readonly Fill[];
    levels: readonly PriceLevel[];
    timeframe: ChartTimeframe;
    tick: string | undefined;
    colors: {
        up: string;
        down: string;
        text: string;
    };
    highLow: boolean;
    compact?: boolean;
    rth?: TradFiSession;
}
export declare const LEVEL_PAD = 0.15;
export declare function visiblePriceRange(bars: readonly OHLCV[], range: {
    from: number;
    to: number;
} | undefined): {
    low: number;
    high: number;
} | undefined;
export declare function buildOverlay(bars: readonly OHLCV[], input: OverlayInput, viewport?: {
    from: number;
    to: number;
}): Pick<NativeIndicatorOutput, 'lines' | 'labels'>;
export declare function fillLabels(bars: readonly OHLCV[], fills: readonly Fill[], input: Pick<OverlayInput, 'timeframe' | 'tick' | 'colors' | 'rth'>, past?: {
    idPrefix: string;
    tooltipPrefix: string;
}): NonNullable<NativeIndicatorOutput['labels']>;
export declare const FILL_TOOLTIP_MAX = 5;
export declare function fillTicks(bars: readonly OHLCV[], fills: readonly Fill[], input: Pick<OverlayInput, 'timeframe' | 'colors' | 'rth'>, viewport: {
    from: number;
    to: number;
} | undefined, idPrefix: string, live?: boolean): NonNullable<NativeIndicatorOutput['lines']>;
