// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare function measureTipContent(doc: Document, name: string, mac: boolean): HTMLElement;
export type MakeMeasureTip = (button: HTMLElement, content: () => Node) => {
    destroy(): void;
};
export declare function attachMeasureTip(ws: unknown, makeTip?: MakeMeasureTip): () => void;
