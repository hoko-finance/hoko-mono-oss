// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type MessageKey } from '@/i18n';
import type { OrderLineDraw } from './order-layer';
export type PickKind = 'limit' | 'stop' | 'stop-limit';
export declare function isStopKind(kind: PickKind): boolean;
export interface PickOrder {
    side: 'buy' | 'sell';
    kind: PickKind;
}
export declare function pickOrdersAt(raw: number, ref: number | undefined, tick: number): PickOrder[];
export interface PriceBand {
    buy: number;
    sell: number;
}
export declare function stopLimitPrice(side: 'buy' | 'sell', trigger: number, slippagePct: number, tick: string | undefined, band?: PriceBand): string | undefined;
export declare function stopLimitCapped(side: 'buy' | 'sell', trigger: number, slippagePct: number, tick: string | undefined, band: PriceBand | undefined): boolean;
export declare function stopTriggerDirection(side: 'buy' | 'sell'): 'risesTo' | 'fallsTo';
export declare function samePickOrder(a: PickOrder, b: PickOrder): boolean;
export declare function pickOrderLabelKey(o: PickOrder): MessageKey;
export declare const ALL_PICK_ORDERS: readonly PickOrder[];
export declare function hlineText(raw: number, tick: string | undefined): string;
export type PickSizeText = string | ((order: PickOrder, price: number, limit?: number) => string | undefined);
export declare function pickOrderText(order: PickOrder, raw: number, tick: string | undefined, sizeText: PickSizeText | undefined, slippagePct: number, band?: PriceBand): string;
export declare const DRAFT_CONFIRM = "draft-confirm";
export declare const DRAFT_DISCARD = "draft-discard";
export declare function isDraftKey(key: string): boolean;
export declare function draftPickLine(order: PickOrder, price: string | number, text: string, phase: 'idle' | 'dragging' | 'placing', more?: NonNullable<OrderLineDraw['buttons']>, zone?: OrderLineDraw['zone']): OrderLineDraw;
export declare function draftMoveCheck(order: PickOrder, price: number, ref: number | undefined, tick: number): 'ok' | 'no-ref' | 'must-be-above' | 'must-be-below' | 'too-close';
export declare function pickRefusal(order: PickOrder, price: number, ref: number | undefined, tick: number): string | undefined;
export declare function pickRefusalLive(order: PickOrder, price: number, prices: {
    chart: number | undefined;
    last: number | undefined;
}, tick: number): string | undefined;
