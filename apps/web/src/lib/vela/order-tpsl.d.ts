// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ActivityOrder } from '@hoko/schemas';
import { type CompactOpts } from '@/lib/chart-overlays';
import type { OrderLineDraw } from './order-layer';
import { type DraggableOrderSource } from './order-lines';
import { type DragLeg, type DragZone } from './tpsl-drag';
export declare const ORDER_TP_BUTTON = "order-tp";
export declare const ORDER_SL_BUTTON = "order-sl";
export declare function orderTpslSideOfButton(id: string): 'tp' | 'sl' | undefined;
type OrderLike = DraggableOrderSource & Pick<ActivityOrder, 'reduceOnly' | 'perpTpsl'> & Partial<Pick<ActivityOrder, 'status' | 'filledQuantity'>>;
export declare function orderTpslEligible(o: OrderLike): boolean;
export declare function hasOrderTpslLeg(o: OrderLike, side: 'tp' | 'sl'): boolean;
export declare function orderTpslButtons(orders: readonly OrderLike[]): {
    id: string;
    text: string;
    tone: 'up' | 'down';
}[] | undefined;
export declare function orderTpslRefusal(o: Pick<ActivityOrder, 'side' | 'price'>, leg: DragLeg, price: number): string | undefined;
export declare function orderTpslZone(o: Pick<ActivityOrder, 'side' | 'price'>, leg: DragLeg): DragZone | undefined;
export declare function orderTpslPreviewLine(o: Pick<ActivityOrder, 'side' | 'price'>, leg: DragLeg, price: number, tick: string | undefined): OrderLineDraw;
export declare const ORDER_TPSL_KEY_PREFIX = "order-tpsl:";
export declare function orderTpslLineKey(orderId: string, side: DragLeg, stage?: number): string;
export declare function parseOrderTpslLineKey(key: string): {
    orderId: string;
    side: DragLeg;
    stage?: number;
} | undefined;
type LegOrder = OrderLike & Pick<ActivityOrder, 'price'>;
type AttachedLeg = NonNullable<ActivityOrder['perpTpsl']>[number];
export declare function orderTpslDrawnLegs(o: Pick<ActivityOrder, 'perpTpsl'>): {
    side: DragLeg;
    leg: AttachedLeg;
    stage?: number;
}[];
export declare function orderTpslLegEditable(o: LegOrder): boolean;
export declare function orderTpslLegText(o: Pick<ActivityOrder, 'side' | 'price'>, side: DragLeg, price: number, tick: string | undefined, ratioPct?: string): string;
export interface OrderTpslLegUi {
    phase: 'dragging' | 'confirming' | 'amending' | 'canceling' | 'placing';
    price: number;
}
export declare function orderTpslLegLines(orders: readonly LegOrder[], ui: ReadonlyMap<string, OrderTpslLegUi>, tick: string | undefined, readOnly: boolean, opts?: CompactOpts): OrderLineDraw[];
export interface OrderTpslLegState extends OrderTpslLegUi {
    since: number;
    from?: string;
}
export declare const ORDER_TPSL_SETTLE_MS = 20000;
export declare function settleOrderTpslLegs(ui: ReadonlyMap<string, OrderTpslLegState>, orders: readonly Pick<ActivityOrder, 'orderId' | 'perpTpsl'>[], now: number): Map<string, OrderTpslLegState>;
export {};
