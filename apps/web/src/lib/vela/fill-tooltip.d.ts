// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare function enhanceFillTooltips(root: HTMLElement): () => void;
export declare function parseFillTooltip(text: string): {
    head: string;
    rows: [time: string, size: string, price: string][];
    tail: string[];
} | undefined;
