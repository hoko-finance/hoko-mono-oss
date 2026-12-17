// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface Quote {
    bid: number | null;
    ask: number | null;
}
type Level = readonly [string, string, ...unknown[]] | readonly string[];
export declare function bestQuoteOf(book: {
    bids: readonly Level[];
    asks: readonly Level[];
}): Quote | null;
export declare function quoteKeyOf(exchange: string, simulated: boolean, symbol: string): string;
interface QuoteState {
    key: string | null;
    quote: Quote | null;
}
export declare const usePerpQuoteStore: import("zustand").UseBoundStore<import("zustand").StoreApi<QuoteState>>;
export declare function publishPerpQuote(key: string | null, quote: Quote | null): void;
export interface BidAskChart {
    renderer: {
        set(feature: string, value: unknown): unknown;
        getConfig(): unknown;
        onConfigChanged(cb: () => void): () => void;
    };
    on(event: 'load:end' | 'replay:start' | 'replay:end', cb: () => void): () => void;
}
export interface BidAskShown {
    labels: boolean;
    lines: boolean;
}
export interface BidAskBinding {
    setShown(shown: BidAskShown): void;
    dispose(): void;
}
export declare function shownInConfig(config: unknown): BidAskShown | null;
export declare function bindBidAsk(chart: BidAskChart, opts: {
    shown: BidAskShown;
    quoteKey: () => string | null;
    onToggle: (shown: BidAskShown) => void;
    store?: typeof usePerpQuoteStore;
}): BidAskBinding;
export {};
