// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ExchangeId, OrderBook, PerpMarginMode, TpslTemplate } from '@hoko/schemas';
import { type ReactNode } from 'react';
import type { PerpLeveragePair } from '@/lib/perp-order-qty';
import type { PerpQtyUnit } from '@/lib/perp-qty-unit';
export interface QuickTradeForm {
    exchange: ExchangeId;
    symbol: string;
    base: string;
    lastPrice: number;
    markPrice: number;
    book: OrderBook | undefined;
    qtyUnit: PerpQtyUnit;
    qtyUnits: readonly PerpQtyUnit[];
    setQtyUnit: (unit: PerpQtyUnit) => void;
    marginMode: PerpMarginMode;
    leverage: PerpLeveragePair;
    leverageSynced: boolean;
    template: TpslTemplate | undefined;
    templatesUnready: 'pending' | 'error' | undefined;
    templateBlocked: string | undefined;
}
export declare const useQuickTradeBridge: import("zustand").UseBoundStore<import("zustand").StoreApi<{
    form: QuickTradeForm | undefined;
}>>;
export declare function usePublishQuickTradeForm(form: QuickTradeForm | undefined): void;
export declare function QuickTradeFormProvider({ form, children, }: {
    form: QuickTradeForm | undefined;
    children: ReactNode;
}): import("react").FunctionComponentElement<import("react").ProviderProps<{
    form: QuickTradeForm | undefined;
} | null>>;
export declare function useQuickTradeForm(): QuickTradeForm | undefined;
