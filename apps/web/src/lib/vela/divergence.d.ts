// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type Bar, type MaType, type Source } from './study-math';
export type PriceMode = 'wick' | 'close';
export type PivotBase = 'price' | 'oscillator';
export type MacdMode = 'dif' | 'hist' | 'separate' | 'both';
export interface DivergenceParams {
    lookback: number;
    left: number;
    right: number;
    minGap: number;
    maxGap: number;
    priceMode: PriceMode;
    pivotBase: PivotBase;
    showRegular: boolean;
    showHidden: boolean;
    useMacd: boolean;
    macdSource: Source;
    fast: number;
    slow: number;
    signal: number;
    maType: MaType;
    macdMode: MacdMode;
    zeroFilter: boolean;
    useRsi: boolean;
    rsiSource: Source;
    rsiLength: number;
    zoneFilter: boolean;
    overbought: number;
    oversold: number;
    showConfluence: boolean;
    confluenceWindow: number;
    showEarly: boolean;
}
export declare const DEFAULT_DIVERGENCE: DivergenceParams;
export type Side = 'bull' | 'bear';
export type DivSource = 'dif' | 'hist' | 'difHist' | 'rsi';
export type Channel = 'dif' | 'hist' | 'rsi';
export interface DivLine {
    from: number;
    to: number;
    fromPrice: number;
    toPrice: number;
    side: Side;
    channel: Channel;
    hidden: boolean;
}
export interface DivMark {
    source: DivSource;
    hidden: boolean;
}
export interface DivLabel {
    bar: number;
    side: Side;
    confluence: boolean;
    marks: DivMark[];
    channel: Channel;
}
export interface EarlyWarning {
    bar: number;
    side: Side;
    price: number;
    macd: 'dif' | 'hist' | 'difHist' | null;
    rsi: boolean;
    from: number;
    fromPrice: number;
}
export interface DivergenceResult {
    lines: DivLine[];
    labels: DivLabel[];
    early: EarlyWarning[];
}
export interface Oscillators {
    dif: number[];
    hist: number[];
    rsi: number[];
}
export declare function oscillators(bars: readonly Bar[], p: DivergenceParams): Oscillators;
export declare function computeDivergences(bars: readonly Bar[], p: DivergenceParams, given?: Oscillators): DivergenceResult;
