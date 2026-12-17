// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface StackingChart {
    indicators(): readonly {
        readonly id: string;
        readonly nativeType?: string | undefined;
    }[];
    readonly renderer: {
        supports(feature: string): boolean;
        get(key: string): unknown;
        set(key: string, value: unknown): void;
    };
}
export declare function stackIndicators(chart: StackingChart, above: boolean, internal: ReadonlySet<string>): number;
