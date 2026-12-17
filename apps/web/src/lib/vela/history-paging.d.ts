// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const PAGE_TRIGGER_BARS = 10;
export declare const PAGE_RETRY_MS = 5000;
export declare const MAX_BARS = 20000;
export declare function deepenDepth(loaded: number, page: number, current: number | undefined): number;
export declare function pagingKey(symbol: string | undefined, timeframe: string | undefined, session?: string | undefined): string;
export type HistoryCompleteReason = 'depth' | 'genesis' | 'aborted';
export declare class HistoryPaging {
    private busy;
    private done;
    private retryAt;
    private loadedBars;
    private oldest;
    private key;
    get loaded(): number;
    edge(from: number): number | null;
    retryIn(now: number): number | null;
    begin(from: number, stepMs: number, now: number, lookback?: number): boolean;
    complete(e: {
        reason: HistoryCompleteReason;
        oldestTime: number;
        barsLoaded: number;
    }, key: string, now: number, failedAt: number): boolean;
    release(now: number): void;
    resync(oldest: number, loaded: number): void;
    marketChanged(key: string): void;
}
