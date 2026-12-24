// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const PANE_CONTROLS_REVEAL_MS = 4000;
export interface PaneView {
    id: string;
    kind: 'price' | 'study';
    top: number;
    height: number;
}
export interface PaneRendererLike {
    plot: HTMLElement;
    paneControls: {
        setHoverPane(paneId: string | null): void;
        suspended?: boolean;
    };
    paneControlViews(): readonly PaneView[];
}
export declare function paneRendererOf(chart: unknown): PaneRendererLike | undefined;
export declare function paneAt(views: readonly PaneView[], y: number): string | null;
export interface PaneControlsRevealOptions {
    claimed?(e: PointerEvent): boolean;
    holdMs?: number;
}
export interface PaneControlsReveal {
    attach(renderer: PaneRendererLike): () => void;
    dispose(): void;
}
export declare function createPaneControlsReveal(win: Window, opts?: PaneControlsRevealOptions): PaneControlsReveal;
