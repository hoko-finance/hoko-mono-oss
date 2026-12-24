// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type QuickQty } from './quick-trade';
import { type QuickTradeForm } from './quick-trade-bridge';
export type QuickSizingOrder = {
    kind: 'market';
} | {
    kind: 'limit';
    price: number;
} | {
    kind: 'stop';
    trigger: number;
};
export declare function useQuickTradeSizing({ exchange, symbol, qty, order, minFallback, enabled, }: {
    exchange: QuickTradeForm['exchange'] | undefined;
    symbol: string;
    qty: QuickQty;
    order: QuickSizingOrder;
    minFallback?: boolean;
    enabled?: boolean;
}): {
    form: QuickTradeForm | undefined;
    inst: NoInfer<{
        ref: {
            exchange: "binance" | "bitget" | "bybit" | "deribit" | "hyperliquid" | "okx";
            marketType: "option" | "perp" | "spot";
            symbol: string;
        };
        rawSymbol: string;
        base: string;
        quote: string;
        settle: string;
        status: "delisted" | "live" | "suspended";
        assetClass?: "bond" | "commodity" | "crypto" | "equity" | "fx" | undefined;
        tickSize: string;
        tickSizeSteps?: {
            abovePrice: string;
            tickSize: string;
        }[] | undefined;
        lotSize: string;
        minTradeSize: string;
        contractMultiplier: string;
        minNotional?: string | undefined;
        option?: {
            underlying: "BTC" | "ETH" | "HYPE" | "SOL" | "XRP";
            settle: "coin" | "usd";
            strike: string;
            expiryTs: number;
            type: "call" | "put";
        } | undefined;
        perp?: {
            inverse: boolean;
            maxLeverage: number;
            priceBand?: {
                buy: number;
                sell: number;
            } | undefined;
        } | undefined;
    }> | undefined;
    base: string;
    quote: string;
    simulated: boolean | undefined;
    account: {
        id: string;
        exchange: "binance" | "bitget" | "bybit" | "deribit" | "hyperliquid" | "okx";
        label?: string | undefined;
        status: "active" | "invalid" | "unbound";
        simulated: boolean;
        apiKeyMasked?: string | undefined;
        check?: {
            valid: boolean;
            reason?: {
                code?: string | undefined;
                message?: string | undefined;
                detail?: string | undefined;
                ipRejected?: boolean | undefined;
                egressIps?: string[] | undefined;
            } | undefined;
            permissions: {
                read: boolean;
                trade: boolean;
                withdraw: boolean;
                transfer?: boolean | undefined;
                manageAccount?: boolean | undefined;
            };
            ipWhitelisted: "unknown" | boolean;
            ipWhitelist?: {
                entries: string[];
                complete: boolean;
            } | undefined;
            accountId?: string | undefined;
            accountKind?: "master" | "sub" | undefined;
            masterAccountId?: string | undefined;
            brokerAffiliation?: "none" | "other" | "self" | "unknown" | undefined;
            channelCode?: string | undefined;
            accountMode?: "classic" | "uta" | undefined;
            unknownScopes?: string[] | undefined;
        } | undefined;
        authFault?: {
            code: "invalid_key" | "ip_rejected";
            since: number;
        } | undefined;
    } | undefined;
    accountId: string | undefined;
    available: number;
    lotSize: number;
    minSize: number;
    contractMultiplier: number;
    qtyDp: number;
    lastPrice: number;
    refPrice: number;
    leverage: import("../perp-order-qty").PerpLeveragePair;
    marginMode: "cross" | "isolated";
    qtyUnit: import("../perp-qty-unit").PerpQtyUnit;
    stopPct: import("@/lib/perp-loss-sizing").StopPct;
    lossFeeRate: number | undefined;
    maxFor: (side: 'buy' | 'sell') => number;
    qtyFor: (side: 'buy' | 'sell') => number;
    usesMin: boolean;
    commonBlock: string | undefined;
    sizeBlock: (side: 'buy' | 'sell') => string | undefined;
    accountReady: boolean;
    maxOpenReady: boolean;
};
