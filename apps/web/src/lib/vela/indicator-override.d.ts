// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const INDICATORS_ACTION_ID = "indicators";
interface Handler {
    owns(chart: unknown): boolean;
    open(chart: unknown): void;
}
export declare function retainIndicatorOverride(): () => void;
export declare function onIndicatorOverride(handler: Handler): () => void;
export {};
