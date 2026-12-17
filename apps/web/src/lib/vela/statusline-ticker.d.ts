// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
interface TickerCell {
    chart: {
        market: {
            symbol?: string;
        };
    };
}
export declare function attachStatuslineTicker(cell: TickerCell, label: (symbol: string) => string | undefined): () => void;
export declare function attachStatuslineVenue(cell: TickerCell, label: (provider: string) => string | undefined): () => void;
export {};
