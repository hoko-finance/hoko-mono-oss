// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type RthBucket, type TradFiSession } from '@hoko/market-hours';
import type { TimeframeSpec } from './timeframes';
export interface RthAxis {
    bucketAt(t: number): RthBucket | undefined;
    endOf(start: number): number | undefined;
    inSession(t: number): boolean;
}
export declare function rthAxis(tf: TimeframeSpec, spec: TradFiSession, from: number, to: number): RthAxis;
export interface RthFillPlace {
    time: number;
    offSession: boolean;
}
export declare function rthFillPlacer(barTimes: readonly number[], axis: RthAxis, live: boolean): (ts: number) => RthFillPlace | undefined;
export type CountdownPlan = {
    kind: 'keep';
} | {
    kind: 'hide';
} | {
    kind: 'shift';
    time: number;
};
export declare function rthCountdownPlan(end: number | undefined, lastTime: number, barMs: number, now: number): CountdownPlan;
export type OffSessionPhase = 'pre' | 'post' | 'overnight' | 'off';
export declare function offSessionPhase(spec: TradFiSession, now: number): OffSessionPhase | null;
export interface LatestTick {
    ts: number;
    close: number;
}
export declare function offSessionTag(spec: TradFiSession, latest: LatestTick | undefined, now: number): {
    price: number;
    phase: OffSessionPhase;
} | null;
export declare function tradeRefPrice(last: {
    time: number;
    close: number;
} | undefined, latest: LatestTick | undefined): number | undefined;
