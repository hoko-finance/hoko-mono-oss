// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { CandleInterval } from '@hoko/schemas';
import type { MessageKey } from '@/i18n';
export type ChartTimeframe = string;
export type TimeframeUnit = 'm' | 'H' | 'D' | 'W' | 'M';
export interface TimeframeSpec {
    tf: ChartTimeframe;
    unit: TimeframeUnit;
    count: number;
    base: CandleInterval;
    ratio: number;
    native: boolean;
}
export declare const MAX_RATIO = 31;
export declare const NATIVE_TIMEFRAMES: CandleInterval[];
export declare function isNativeTimeframe(tf: string): tf is CandleInterval;
export declare const BASE_BARS_PER_LOAD = 1500;
export declare function loadDepth(spec: TimeframeSpec, nativeDepth?: number): number;
export type TimeframeRejection = 'format' | 'unit' | 'ratio';
export declare const TIMEFRAME_REJECTION_MESSAGE: Record<TimeframeRejection, MessageKey>;
export type ParsedTimeframe = {
    ok: true;
    spec: TimeframeSpec;
} | {
    ok: false;
    reason: TimeframeRejection;
};
export declare function parseTimeframeInput(text: string): ParsedTimeframe;
export declare function timeframeSpec(tf: string): TimeframeSpec | undefined;
export declare function toVelaTf(spec: TimeframeSpec): string;
export declare function fromVelaTf(vtf: string): ParsedTimeframe;
export declare function bucketStart(ts: number, spec: TimeframeSpec): number;
export declare function nextBucketStart(start: number, spec: TimeframeSpec): number;
export declare function approxTimeframeMs(spec: TimeframeSpec): number;
export declare const TIMEFRAME_LADDER: readonly ChartTimeframe[];
export declare function nextTimeframe(tf: ChartTimeframe): ChartTimeframe;
export declare function isDailyOrAbove(spec: TimeframeSpec): boolean;
export declare function aggregate<T extends {
    time: number;
    high: number;
    low: number;
    close: number;
    volume?: number | undefined;
}>(bars: readonly T[], spec: TimeframeSpec): T[];
