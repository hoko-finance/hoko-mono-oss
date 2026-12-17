// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PickOrder, type PriceBand } from './pick-orders';
export interface DraftSlEstimate {
    loss: number;
    openFee: number;
    closeFee: number;
    slippage?: number;
    total: number;
    feeRate: number;
    feeDefault: boolean;
}
export declare function estimateDraftSlCost(p: {
    order: PickOrder;
    anchor: number;
    sl: number;
    qty: number | undefined;
    exchange: string;
    feeRate?: number | undefined;
    tick: string | undefined;
    slippagePct: number;
    band?: PriceBand | undefined;
}): DraftSlEstimate | undefined;
export interface DraftTpEstimate {
    profit: number;
    openFee: number;
    closeFee: number;
    slippage?: number;
    total: number;
    feeRate: number;
    feeDefault: boolean;
}
export declare function estimateDraftTpProfit(p: {
    order: PickOrder;
    anchor: number;
    tp: number;
    ratio: number;
    qty: number | undefined;
    exchange: string;
    feeRate?: number | undefined;
    tick: string | undefined;
    slippagePct: number;
    band?: PriceBand | undefined;
}): DraftTpEstimate | undefined;
