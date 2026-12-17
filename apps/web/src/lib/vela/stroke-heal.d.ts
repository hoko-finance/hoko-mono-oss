// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const STROKE_HEAL_MS = 5000;
export declare const PLOT_CANVAS_SELECTOR = "canvas[dir=\"ltr\"]";
export declare function healCanvasStrokes(root: Pick<ParentNode, 'querySelectorAll'>): void;
type HealDeps = {
    doc?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
    win?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
    setInterval?: (fn: () => void, ms: number) => unknown;
    clearInterval?: (id: unknown) => void;
};
export declare function installStrokeHeal(root: Pick<ParentNode, 'querySelectorAll'>, deps?: HealDeps): () => void;
export {};
