// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { DrawingTable, TablePosition } from '@luxalgo/vela';
import { type FanState, type MaFanParams } from './ma-fan';
import type { Bar } from './study-math';
export declare const MTF_TIMEFRAMES: readonly ['5m', '15m', '30m', '1H', '2H', '4H', '6H', '8H', '12H', '1D', '3D', '1W'];
export declare const MTF_DEFAULT_SLOTS: readonly ['15m', '1H', '2H', '4H', '6H', '1D'];
export interface MtfSettings {
    show: boolean;
    position: TablePosition;
    divWindow: number;
    slots: readonly {
        tf: string;
        on: boolean;
    }[];
}
export type DivSummary = {
    side: 'bull' | 'bear';
    confluence: boolean;
    age: number;
} | null;
export interface TfSummary {
    fan: {
        state: FanState;
        spread: number;
    } | null;
    div: DivSummary;
    early: {
        bull: boolean;
        bear: boolean;
    };
}
export declare function summarizeTimeframe(bars: readonly Bar[], fan: MaFanParams, divWindow: number): TfSummary;
export type MtfRow = {
    tf: string;
    kind: 'off';
} | {
    tf: string;
    kind: 'loading';
} | {
    tf: string;
    kind: 'missing';
} | {
    tf: string;
    kind: 'ok';
    summary: TfSummary;
};
export declare function slotActive(slot: {
    tf: string;
    on: boolean;
}, chartTfMs: number): boolean;
export declare function chartTimeframeMs(velaTf: string): number;
export declare function withAlpha(color: string, opacity: number): string;
export declare function mtfTable(id: string, position: TablePosition, rows: readonly MtfRow[], colors: {
    bull: string;
    bear: string;
}): DrawingTable;
