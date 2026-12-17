// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type Bar, type MaType } from './study-math';
export interface MaFanParams {
    maType: MaType;
    lengths: [number, number, number];
    useThird: boolean;
    useFourth: boolean;
    fourth: number;
    expandBars: number;
    minSpreadPct: number;
    trendFilter: boolean;
    flatAtr: number;
    pivotBars: number;
    touchAtr: number;
    pierceAtr: number;
    dipBars: number;
    validBars: number;
    riseAtr: number;
    crossSlopeLow: number;
    crossSlopeHigh: number;
    roomAtr: number;
    breakoutBars: number;
    downBars: number;
    nextRoom: boolean;
    point1: boolean;
    point2: boolean;
    point3: boolean;
}
export declare const DEFAULT_MA_FAN: MaFanParams;
export interface FanSignal {
    bar: number;
    side: 'bull' | 'bear';
    spread: number;
}
export type PointKind = 1 | 2 | 3;
export type ReversalPattern = 'pinbar' | 'engulfing' | 'piercing' | 'star' | 'harami';
export interface TradePoint {
    bar: number;
    side: 'buy' | 'sell';
    kind: PointKind;
    level: number;
    from: number;
    early?: {
        pattern: ReversalPattern;
        volume: boolean;
    };
    volumeShape?: boolean;
    cross?: CrossInfo;
    pullback?: PullbackInfo;
}
export interface PullbackInfo {
    slope: number;
    low: number;
    confirm: ReversalPattern | 'turn';
    ceiling: number;
    room: number;
    waited: boolean;
    noVolume?: boolean;
    pattern?: ReversalPattern;
}
export interface CrossInfo {
    mode: 'reversal' | 'trend';
    slope: number;
    ceiling: number | null;
    room: number | null;
    waited: boolean;
    noVolume?: boolean;
    pattern?: ReversalPattern;
}
export interface MaFanResult {
    averages: number[][];
    signals: FanSignal[];
    points: TradePoint[];
}
export type FanState = -2 | -1 | 0 | 1 | 2;
export declare function fanLengths(p: MaFanParams): number[];
export declare function computeMaFan(bars: readonly Bar[], p: MaFanParams): MaFanResult;
export declare function reversalCandle(bars: readonly Bar[], i: number, side: 1 | -1, atrAt: number): ReversalPattern | null;
export declare function fanLatest(bars: readonly Bar[], p: MaFanParams): {
    state: FanState;
    spread: number;
} | null;
