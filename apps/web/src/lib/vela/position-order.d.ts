// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { DraftTpsl } from './draft-tpsl';
import type { PickOrder } from './pick-orders';
export interface PositionDrawingDoc {
    type: string;
    anchors: readonly {
        time: number;
        price: number;
    }[];
    props?: unknown;
}
export interface PositionTool {
    side: 'buy' | 'sell';
    entry: number;
    stop: number;
    target: number;
    lossAmount: number;
}
export declare const VELA_POSITION_DEFAULT_RR = 2;
export declare const VELA_POSITION_DEFAULT_BALANCE = 10000;
export declare const VELA_POSITION_DEFAULT_RISK_PCT = 1;
export declare const POSITION_TOOL_TYPE = "position";
export declare function isPositionTool(d: {
    type: string;
}): boolean;
export declare function positionToolOf(d: PositionDrawingDoc | undefined): PositionTool | undefined;
export type PositionOrderKind = 'limit' | 'stop' | 'market';
export declare function positionPickOrder(tool: Pick<PositionTool, 'side'>, kind: Exclude<PositionOrderKind, 'market'>): PickOrder;
export declare function onTickPrice(raw: number, tick: string | undefined): number;
export declare function chaseFraction(tool: Pick<PositionTool, 'side' | 'entry'>, price: number): number;
export declare function marketRefusal(tool: PositionTool, price: number | undefined, slippagePct: number): string | undefined;
export declare function positionOrderKinds(tool: PositionTool, ref: number | undefined, tick: string | undefined, slippagePct: number): PositionOrderKind[];
export declare function positionTpsl(tool: PositionTool, tick: string | undefined): DraftTpsl | undefined;
