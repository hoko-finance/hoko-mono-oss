// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { Bar } from './study-math';
export declare const PAINT_WINDOW_MS = 250;
export interface PaintClock {
    now(): number;
    set(fn: () => void, ms: number): unknown;
    clear(handle: unknown): void;
}
export interface PaintThrottle {
    soon(): void;
    now(): void;
    cancel(): void;
}
export declare function createPaintThrottle(paint: () => void, opts?: {
    stale?: () => boolean;
    windowMs?: number;
    clock?: PaintClock;
}): PaintThrottle;
export interface BarsPrint {
    length: number;
    first: number;
    lastTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number | undefined;
}
export declare function barsPrint(bars: readonly Bar[]): BarsPrint;
export declare function outputCache<In, Out>(compute: (bars: readonly Bar[], inputs: In) => Out): (bars: readonly Bar[], inputs: In, reuse: boolean) => Out;
