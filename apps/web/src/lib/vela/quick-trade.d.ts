// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { clampFloatPos } from '@/lib/floating/geometry';
import { type PerpOrderQtyParams } from '@/lib/perp-order-qty';
export declare const QUICK_TRADE_PERCENTS: readonly [25, 50, 75, 100];
export declare const QUICK_TRADE_COST_AMOUNTS: readonly [10, 50, 100];
export declare const QUICK_TRADE_LOSS_AMOUNTS: readonly [10, 20, 50];
export declare function quickTradeCostPresets(available: number): {
    amounts: {
        value: number;
        overAvailable: boolean;
    }[];
    percents: number[];
};
export type QuickQty = {
    kind: 'pct';
    pct: number;
} | {
    kind: 'input';
    value: string;
};
export declare function quickTradeQty(q: QuickQty, side: 'buy' | 'sell', maxFor: (side: 'buy' | 'sell') => number, params: Omit<PerpOrderQtyParams, 'value'>): number;
export declare const QUICK_TRADE_STALE_MS = 15000;
export declare function quickTradeBookStale(book: {
    ts: number;
} | undefined, now: number): boolean;
export declare function quickTradeTouchPrice(book: {
    bids: [string, string][];
    asks: [string, string][];
} | undefined, side: 'buy' | 'sell'): number | undefined;
export declare const clampQuickTradePos: typeof clampFloatPos;
