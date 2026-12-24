// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { OrderLineDraw } from './order-layer';
export type PositionLinePhase = 'closing' | 'reversing';
export interface PositionLineUi {
    phase: PositionLinePhase;
    since: number;
    quantity: string;
    answered?: boolean;
}
export type PositionLineUiMap = ReadonlyMap<string, PositionLineUi>;
interface PositionLike {
    side: string;
    marginMode?: string | undefined;
    quantity: string;
}
export declare function settlePositionLines(ui: PositionLineUiMap, positions: readonly PositionLike[], now: number): PositionLineUiMap;
export declare function positionOfEntryKey(key: string): string | undefined;
export declare const REVERSE_BUTTON = "reverse";
export declare const BREAK_EVEN_BUTTON = "break-even";
export declare function decorateEntryLines(lines: readonly OrderLineDraw[], opts: {
    ui: PositionLineUiMap;
    hovered: string | undefined;
    canAct: boolean;
    tick: string | undefined;
    always?: boolean;
}): OrderLineDraw[];
export {};
