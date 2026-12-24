// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PerpPanelPosition, type PerpTriggerPriceType } from '@hoko/schemas';
import { type PriceLevel } from '@/lib/chart-overlays';
import { type PositionCtx, type PositionRuleDraft } from '@/lib/position-tpsl-rules';
import type { OrderLineDraw } from './order-layer';
export type DragLeg = 'tp' | 'sl';
export declare const DRAG_TP_BUTTON = "drag-tp";
export declare const DRAG_SL_BUTTON = "drag-sl";
export declare function legOfButton(id: string): DragLeg | undefined;
export declare function positionHasLeg(levels: readonly Pick<PriceLevel, 'who' | 'kind'>[], who: string, leg: DragLeg): boolean;
export declare function decorateDragButtons(lines: readonly OrderLineDraw[], opts: {
    hovered: string | undefined;
    always: boolean;
    canDrag: (who: string) => boolean;
    hasLeg?: (who: string, leg: DragLeg) => boolean;
}): OrderLineDraw[];
export declare function dragDirectionError(long: boolean, leg: DragLeg, price: number, refPrice: number | undefined): DragLeg | undefined;
export interface DragZone {
    from: number;
    to: number;
    tone: 'up' | 'down';
    loss?: {
        from: number;
        to: number;
    };
    over?: {
        from: number;
        to: number;
    };
}
export declare function dragValidZone(long: boolean, leg: DragLeg, refPrice: number | undefined, liquidationPrice?: number, entryPrice?: number): DragZone | undefined;
export declare function tpClosesAtLoss(long: boolean, entryPrice: number, price: number): boolean;
export declare function directionHint(long: boolean, leg: DragLeg): string;
export interface DragTrackPrices {
    lastPrice?: string | undefined;
    indexPrice?: string | undefined;
}
export type ChartPosition = PerpPanelPosition & DragTrackPrices;
export declare function withTrackPrices(positions: readonly PerpPanelPosition[], tracks: Record<PerpTriggerPriceType, number>): ChartPosition[];
export interface DragPosition extends DragTrackPrices {
    side: 'long' | 'short';
    entryPrice: string;
    quantity: string;
    marginUsed?: string | undefined;
    markPrice?: string | undefined;
    liquidationPrice?: string | undefined;
    exchange: string;
}
export declare function dropRefusal(p: Pick<DragPosition, 'side' | 'markPrice' | 'liquidationPrice'> & DragTrackPrices, leg: DragLeg, price: number, src?: PerpTriggerPriceType): string | undefined;
export declare function positionDragZone(p: Pick<DragPosition, 'side' | 'markPrice' | 'liquidationPrice'> & DragTrackPrices & {
    entryPrice?: string | undefined;
}, leg: DragLeg, src?: PerpTriggerPriceType): DragZone | undefined;
export declare function dragPreviewLine(args: {
    who: string;
    leg: DragLeg;
    price: number;
    position: DragPosition;
    tick: string | undefined;
    opposite?: readonly number[];
    feeRate?: number | undefined;
}): OrderLineDraw;
export declare function dragLineKey(who: string, leg: DragLeg): string;
export declare function refPriceOf(p: {
    markPrice?: string | undefined;
} & DragTrackPrices, src?: PerpTriggerPriceType): number | undefined;
export declare function newLegSource(leg: DragLeg): PerpTriggerPriceType;
export declare function dragOutDraft(leg: DragLeg, trigger: string, ctx: PositionCtx): PositionRuleDraft;
export interface PlacingLine {
    who: string;
    leg: DragLeg;
    price: number;
    before: readonly string[];
    since: number;
}
export declare function placingLineDraw(p: PlacingLine, tick: string | undefined): OrderLineDraw;
export declare function settlePlacing(placing: readonly PlacingLine[], protection: readonly Pick<PriceLevel, 'key' | 'kind' | 'who' | 'price'>[], positionsWho: ReadonlySet<string>, tick: string | undefined, now: number): readonly PlacingLine[];
