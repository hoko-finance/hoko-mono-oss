// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface Bar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
}
export declare const SOURCES: readonly ['Close', 'Open', 'High', 'Low', 'HL2', 'HLC3', 'OHLC4', 'HLCC4'];
export type Source = (typeof SOURCES)[number];
export declare function asSource(v: unknown): Source;
export declare function sourceValues(bars: readonly Bar[], source: Source): number[];
export declare function sma(v: readonly number[], len: number): number[];
export declare function ema(v: readonly number[], len: number): number[];
export declare function rma(v: readonly number[], len: number): number[];
export declare function rsi(v: readonly number[], len: number): number[];
export declare function atr(bars: readonly Bar[], len: number): number[];
export type MaType = 'EMA' | 'SMA';
export declare function movingAverage(v: readonly number[], len: number, type: MaType): number[];
export declare function pivots(v: readonly number[], left: number, right: number, kind: 'high' | 'low'): boolean[];
