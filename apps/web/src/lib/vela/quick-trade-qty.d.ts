// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PerpQtyUnit, type PerpQtyUnitContext } from '@/lib/perp-qty-unit';
import type { QuickQty } from './quick-trade';
export declare const EMPTY_QUICK_QTY: QuickQty;
interface QuickTradeQtyState {
    symbol: string | undefined;
    qty: QuickQty;
    unit?: PerpQtyUnit | undefined;
    set: (symbol: string, qty: QuickQty, unit?: PerpQtyUnit) => void;
}
export declare const useQuickTradeQtyStore: import("zustand").UseBoundStore<import("zustand").StoreApi<QuickTradeQtyState>>;
export declare function quickQtyFor(state: Pick<QuickTradeQtyState, 'symbol' | 'qty' | 'unit'>, symbol: string, unit?: PerpQtyUnit): QuickQty;
export declare function hasQuickQty(q: QuickQty): boolean;
export declare function useQuickTradeQty(symbol: string): [QuickQty, (qty: QuickQty) => void];
export declare function pickableQuickQty(q: QuickQty, unit: PerpQtyUnit | undefined): QuickQty;
export declare function usePickQuickQty(symbol: string, shown: boolean): QuickQty;
export declare function pickLossAmount(q: QuickQty, unit: PerpQtyUnit | undefined, fallback: number, shown?: boolean): number | undefined;
export declare function usePickLossAmount(symbol: string, shown: boolean): number | undefined;
export declare function usePickLossUnit(shown: boolean): boolean;
export declare function pickPopoverShown(available: boolean, prefs: {
    enabled: boolean;
    minimized: boolean;
}): boolean;
export declare function quickQtyText(q: QuickQty, unit: PerpQtyUnit, names: {
    base: string;
    quote: string;
}, minSize?: string): string;
export declare function quickQtyOfBase(baseQty: number, unit: PerpQtyUnit, ctx: PerpQtyUnitContext, lotSize: number): QuickQty | undefined;
export {};
