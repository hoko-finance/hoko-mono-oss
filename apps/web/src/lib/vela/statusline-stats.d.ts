// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const STATS_ROW = ".hoko-sl-stats";
export interface StatuslineStats {
    readonly el: HTMLElement;
    setShown(on: boolean): void;
    trim(): void;
    dispose(): void;
}
export declare function mountStatuslineStats(cell: unknown): StatuslineStats | null;
