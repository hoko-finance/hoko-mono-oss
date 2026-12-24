// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface DraggableOrderSource {
    orderId: string;
    side: 'buy' | 'sell';
    price?: string | undefined;
    quantity: string;
    type: 'market' | 'limit';
    hasExchangeId: boolean;
    chasing?: boolean | undefined;
    timeInForce?: string | undefined;
    ref: {
        exchange: string;
        symbol: string;
    };
    reduceOnly?: boolean | undefined;
    createdTs?: number | undefined;
    exchangeCreatedTs?: number | undefined;
    triggerLeg?: 'tp' | 'sl' | undefined;
}
export declare function isDraggableOrder(o: DraggableOrderSource): boolean;
export declare function truncPriceToTick(price: number, tick: string | undefined): string | undefined;
export declare function snapPriceToTick(price: number, tick: string | undefined): number | undefined;
export type LinePhase = 'dragging' | 'confirming' | 'amending' | 'canceling';
export interface LineUi {
    phase: LinePhase;
    price?: number;
    since: number;
    fromPrice?: number;
}
export type LineUiMap = ReadonlyMap<string, LineUi>;
export declare const IN_FLIGHT_TIMEOUT_MS = 20000;
export declare function settleLines(ui: LineUiMap, orders: readonly DraggableOrderSource[], now: number): LineUiMap;
export interface OrderLineModel {
    orderId: string;
    side: 'buy' | 'sell';
    quantity: string;
    price: number;
    actualPrice: number;
    phase: LinePhase | 'idle';
    interactive: boolean;
    reduceOnly: boolean;
    createdTs: number;
    triggerLeg?: 'tp' | 'sl';
}
export declare function orderLineModels(orders: readonly DraggableOrderSource[], ui: LineUiMap, opts?: {
    readOnly?: boolean;
}): OrderLineModel[];
export declare function releaseDrag(rawPrice: number, actualPrice: number, tick: string | undefined, now: number): LineUi | undefined;
export declare function startAmend(line: LineUi | undefined, actualPrice: number, sentPrice: string | undefined, now: number): LineUi | undefined;
export declare function startCancel(now: number): LineUi;
export declare function triggeredTpslInputs(positions: readonly {
    side: 'long' | 'short';
    triggeredTpsl?: readonly {
        leg: 'takeProfit' | 'stopLoss';
        orderId: string;
        price?: string | undefined;
        quantity: string;
        createdTs?: number | undefined;
    }[] | undefined;
}[]): OrderLineModel[];
export declare function triggeredOrderId(exchangeOrderId: string): string;
export declare function isTriggeredOrderId(id: string): boolean;
