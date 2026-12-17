// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const MAX_LOOKBACK_BARS = 1000;
export declare const WARMUP_MARGIN_BARS = 12;
export declare const DEFAULT_SCREEN_BARS = 200;
export declare function isLookbackKey(key: string): boolean;
export declare function lookbackOfInputs(values: Readonly<Record<string, unknown>> | undefined): number;
export interface LookbackIndicator {
    readonly nativeType?: string;
    readonly visible: boolean;
    inputValues(): Record<string, unknown>;
}
export declare function chartLookback(chart: {
    indicators(): readonly LookbackIndicator[];
}, internal: ReadonlySet<string>): number;
export declare function warmupDepth(base: number, lookback: number, screen?: number): number;
