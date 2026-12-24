// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface TimeRange {
    from: number;
    to: number;
}
export interface RangedChart {
    readonly data: object;
    getVisibleRange(): TimeRange | null;
}
export declare function trackVisibleRange(chart: RangedChart): void;
export declare function visibleRangeOf(data: object, told: TimeRange | undefined): TimeRange | undefined;
