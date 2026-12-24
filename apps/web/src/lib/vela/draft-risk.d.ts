// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type StopPct } from '@/lib/perp-loss-sizing';
import { type QtyGrid } from '@/lib/perp-protection-set';
import type { ResolvedDraftRisk } from '@/lib/trade-prefs';
import { type DraftTpsl } from './draft-tpsl';
import type { DragLeg, DragZone } from './tpsl-drag';
export interface DraftRiskSizing {
    lossAmount: number;
    lossUnit?: true;
}
export declare function isFirstDraftLeg(tpsl: DraftTpsl | undefined): boolean;
export declare function pairedDraftLeg(args: {
    prefs: Pick<ResolvedDraftRisk, 'mode' | 'rewardRisk'> & {
        costPct: StopPct;
    };
    side: 'buy' | 'sell';
    leg: DragLeg;
    price: number;
    anchor: number;
    leverage: number;
    tick: string | undefined;
}): {
    leg: DragLeg;
    price: number;
} | undefined;
export declare function riskSizedQty(args: {
    side: 'buy' | 'sell';
    lossAmount: number;
    anchor: number;
    sl: number;
    grid: QtyGrid;
    feeRate?: number | undefined;
}): string;
export declare function draftLiquidationPrice(side: 'buy' | 'sell', anchor: number, leverage: number): number | undefined;
export declare function slBeyondLiquidation(side: 'buy' | 'sell', sl: number, liquidation: number | undefined): boolean;
export interface DraftRiskState {
    qty?: string;
    beyondLiq: boolean;
    liquidation: number | undefined;
}
export declare function draftRiskState(args: {
    side: 'buy' | 'sell';
    anchor: number;
    tpsl: DraftTpsl | undefined;
    sizing: DraftRiskSizing | undefined;
    leverage: number;
    grid: QtyGrid | undefined;
    feeRate?: number | undefined;
}): DraftRiskState;
export declare function draftRiskBlock(args: {
    state: DraftRiskState;
    marginMode: 'cross' | 'isolated';
    minSize: number;
    maxQty: number;
    base: string;
}): string | undefined;
export declare function riskSizeText(qty: string, lossAmount: number, names: {
    base: string;
    quote: string;
}): string;
export declare function draftMargin(qty: number | string | undefined, anchor: number, leverage: number): number | undefined;
export declare function marginText(margin: number, quote: string): string;
export declare function exceedsMaxOpen(qty: number | string, maxQty: number): boolean;
export declare function overMarginBand(args: {
    side: 'buy' | 'sell';
    anchor: number;
    lossAmount: number;
    maxQty: number;
    lotSize: number;
    feeRate?: number | undefined;
}): {
    from: number;
    to: number;
} | undefined;
export declare function withOverBand(zone: DragZone | undefined, band: {
    from: number;
    to: number;
} | undefined): DragZone | undefined;
export declare function marginShortText(args: {
    margin: number | undefined;
    available: number | undefined;
    maxQty: number;
    names: {
        base: string;
        quote: string;
    };
}): string;
export declare function beyondLiqText(liquidation: number, tick: string | undefined, marginMode: 'cross' | 'isolated'): string;
export declare function riskZone(leg: DragLeg, price: number, anchor: number): DragZone;
export declare function draftRiskRewardText(side: 'buy' | 'sell', anchor: number, tp: number, sl: number): string;
export declare function lossUnitDraftLegs(args: {
    side: 'buy' | 'sell';
    anchor: number;
    leverage: number;
    stopPct: StopPct;
    rewardRisk: number;
    tick: string | undefined;
}): {
    sl: number;
    tp: number;
} | undefined;
