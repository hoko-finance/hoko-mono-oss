// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { NativeIndicatorContext } from '@luxalgo/vela';
import type { Bar } from './study-math';
export declare const MTF_BARS = 200;
export declare const MTF_REFRESH_MS = 60000;
export declare const CLOSE_SETTLE_MS = 30000;
export declare const SOURCE_GRACE_MS = 60000;
export declare const MAX_4H_BARS = 1500;
type Fetch = NonNullable<NativeIndicatorContext['fetchSeries']>;
export interface Slot {
    bars: Bar[] | null;
    status: 'loading' | 'ok' | 'missing';
    at: number;
}
export interface WantOptions {
    bars?: number;
    pace?: 'minute' | 'close';
}
export declare function closeDue(bars: readonly Bar[], tfMs: number, at: number): number;
export declare function extendFrom4h(rows: readonly Bar[], fourHour: readonly Bar[], tf: string): Bar[] | null;
export declare function withTail(rows: readonly Bar[], fourHour: readonly Bar[], tf: string): Bar[];
export declare class MtfFeed {
    private readonly member;
    private source;
    constructor(symbol: string, fetch: Fetch | undefined, onChange: () => void, session?: string);
    want(tfs: readonly string[], opts?: WantOptions): void;
    start(): void;
    pause(): void;
    stop(): void;
    row(tf: string): Slot | undefined;
    summary<T>(tf: string, key: string, compute: (bars: readonly Bar[], at: number) => T): T | undefined;
}
export {};
