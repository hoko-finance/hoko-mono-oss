// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ReversalPattern } from './ma-fan';
import { type Bar } from './study-math';
export type Side = 1 | -1;
export type EntryMode = 'auto' | 'second' | 'both' | 'none';
export type CountMode = 'legs' | 'bars';
export type Outcome = 'reached' | 'failed' | 'expired' | 'open';
export type Skip = 'signal' | 'risk' | 'open';
export declare const MAX_COUNT = 3;
export interface BarCountingParams {
    emaLength: number;
    lookback: number;
    countMode: CountMode;
    entries: EntryMode;
    signalFilter: boolean;
    maxRiskAtr: number;
    minReward: number;
    maxHold: number;
}
export declare const DEFAULT_BAR_COUNTING: BarCountingParams;
export type SignalKind = ReversalPattern | 'body';
export interface CountMark {
    bar: number;
    side: Side;
    n: number;
    signal: SignalKind | null;
    trendBar: boolean;
    newExtreme: boolean;
    trade?: number;
    skip?: Skip;
}
export interface Trade {
    bar: number;
    side: Side;
    n: number;
    entry: number;
    stop: number;
    target: number;
    outcome: Outcome;
    endBar?: number;
}
export interface BarCountingResult {
    ema: number[];
    marks: CountMark[];
    trades: Trade[];
}
export declare function signalKind(bars: readonly Bar[], i: number, side: Side, atr: number): SignalKind | null;
export declare function computeBarCounting(bars: readonly Bar[], p: BarCountingParams, closed?: number): BarCountingResult;
