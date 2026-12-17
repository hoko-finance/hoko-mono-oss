// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type Bar } from './study-math';
export type PatternFamily = 'headShoulders' | 'triple' | 'double' | 'rounding' | 'flag' | 'triangle' | 'wedge' | 'rectangle' | 'broadening' | 'channel' | 'oneTwoThree' | 'twoB';
export type PatternKind = 'head-shoulders-top' | 'head-shoulders-bottom' | 'double-top' | 'double-bottom' | 'triple-top' | 'triple-bottom' | 'rounding-top' | 'rounding-bottom' | 'ascending-triangle' | 'descending-triangle' | 'symmetrical-triangle' | 'rising-wedge' | 'falling-wedge' | 'parabolic-rise' | 'parabolic-fall' | 'rectangle' | 'bull-flag' | 'bear-flag' | 'bull-pennant' | 'bear-pennant' | 'final-flag-top' | 'final-flag-bottom' | 'rising-channel' | 'falling-channel' | 'broadening' | '123-top' | '123-bottom' | '2b-top' | '2b-bottom';
export declare const PATTERN_KINDS: PatternKind[];
export declare const familyOf: (kind: PatternKind) => PatternFamily;
export type Bias = 'bull' | 'bear' | 'neutral';
export declare const biasOf: (kind: PatternKind) => Bias;
export interface Pt {
    bar: number;
    price: number;
}
export interface Pivot extends Pt {
    kind: 'high' | 'low';
}
export type PointRole = 'ls' | 'head' | 'rs' | 'a' | 'p1' | 'p2' | 'p3' | 'tA' | 'tB' | 'tC' | 'point';
export interface PatternPoint extends Pt {
    role: PointRole;
    event?: Event123;
    above?: boolean;
}
export type LineRole = 'upper' | 'lower' | 'neckline' | 'rim' | 'level';
export interface PatternLine {
    role: LineRole;
    from: Pt;
    to: Pt;
}
export interface Breakout {
    bar: number;
    dir: 'up' | 'down';
    price: number;
}
export interface Fakeout extends Breakout {
    edge: number;
}
export interface ChartPattern {
    kind: PatternKind;
    family: PatternFamily;
    bias: Bias;
    start: number;
    end: number;
    points: PatternPoint[];
    area?: Pt[];
    curve?: Pt[];
    curveStyle?: 'solid' | 'dashed';
    confirm?: number;
    lines: PatternLine[];
    anchor: Pt & {
        above: boolean;
    };
    breakout?: Breakout;
    fakeout?: Fakeout;
    flagVolume?: FlagVolume;
    finalWatch?: {
        price: number;
        bars: number;
    };
    target?: number;
    expired: boolean;
    weight: number;
    context?: PatternContext;
    trigger?: Trigger;
    superseded?: Pt;
    outcome?: Outcome;
    invalidLevel?: number;
    twoB?: TwoB;
    order123?: Order123;
    undo?: Trigger;
    undoBars?: number;
}
export interface TwoB {
    at: Pt;
    prior: Pt;
    pull: Pt;
    poke: number;
    back?: number;
    over: number;
    fade?: boolean;
}
export declare const FOLLOW_BARS = 20;
export interface Outcome {
    state: 'target' | 'held' | 'failed';
    bar: number;
    price: number;
    level: number;
}
export interface Trigger {
    up?: number;
    down?: number;
}
export type PatternRole = 'reversal' | 'continuation';
export interface PatternContext {
    trend: 'up' | 'down';
    role?: PatternRole;
}
export interface PatternParams {
    lookback: number;
    pivot: number;
    minSwing: number;
    tolerance: number;
    maxShown: number;
    kinds: Readonly<Record<PatternKind, boolean>>;
    potential: boolean;
    hideVoid: boolean;
}
export declare const DEFAULT_PATTERNS: PatternParams;
export declare function lineAt(a: Pt, b: Pt, x: number): number;
export declare function zigzag(bars: readonly Bar[], pivot: number, minSwing: number, atrs: readonly number[], from?: number): Pivot[];
export declare const FLAG_TREND_ATR = 5;
export type FlagVolume = 'shrinking' | 'unknown';
export declare const TWO_B_BARS = 3;
export declare const TWO_B_MIN_ATR = 0.1;
export declare const TREND_TOUCHES = 3;
export declare const TOUCH_ATR = 0.5;
export type Order123 = 'standard' | 'variant';
export type Event123 = 'break' | 'lowerHigh' | 'neck';
export declare const TWO_B_MAX_ATR = 1;
export interface PotentialPattern {
    kind: PatternKind;
    family: PatternFamily;
    bias: Bias;
    start: number;
    points: (Pt & {
        role: PointRole;
    })[];
    path: Pt[];
    projection: Pt[];
    neckline: PatternLine;
    confirm: number;
    invalid: number;
    divergence?: {
        state: 'formed' | 'if';
        prior: number;
        now: number;
        at: Pt;
    };
    anchor: Pt & {
        above: boolean;
    };
}
export declare function voidReason(p: ChartPattern): 'undone' | 'against' | 'expired' | 'superseded' | null;
export declare const PATTERN_UNLIMITED_MAX = 2000;
export declare function patternWindowStart(n: number, lookback: number): number;
export declare function computeChartPatterns(bars: readonly Bar[], p?: PatternParams): ChartPattern[];
export declare function analyzeChartPatterns(bars: readonly Bar[], p?: PatternParams): {
    patterns: ChartPattern[];
    potential: PotentialPattern[];
};
