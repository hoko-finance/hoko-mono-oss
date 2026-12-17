// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { Bar } from './study-math';
export type DayBoundary = 'utc' | 'utc8' | 'local';
export declare function dayKey(time: number, boundary: DayBoundary): number;
export interface BarCountMark {
    bar: number;
    count: number;
}
export declare function barCountMarks(bars: readonly Bar[], every: number, boundary: DayBoundary): BarCountMark[];
