// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type Zone as MarketZone, type Segment, type Session, type SessionDays } from '@hoko/market-hours';
import type { DayBoundary } from './bar-count';
export { DAY_MS, isWeekend, knownZone, parseSession, type Segment, type Session, type SessionDays, } from '@hoko/market-hours';
export type MarketId = 'us' | 'jp' | 'kr' | 'hk' | 'cn' | 'uk' | 'de';
export interface MarketHours {
    zone: string;
    segments: readonly Segment[];
}
export declare const MARKETS: Readonly<Record<MarketId, MarketHours>>;
export declare const MARKET_IDS: MarketId[];
export type Zone = MarketZone | {
    kind: 'local';
};
export declare function boundaryZone(boundary: DayBoundary): Zone;
export declare function wallTime(zone: Zone, day: number, minutes: number): number;
export declare function civilDay(zone: Zone, t: number): number;
export declare function dayStarts(zone: Zone, from: number, to: number): number[];
export declare function sessionsIn(zone: Zone, segments: readonly Segment[], weekdaysOnly: boolean, from: number, to: number, days?: SessionDays): Session[];
