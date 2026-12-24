// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const CELL_CONTROLS_REVEAL_MS = 4000;
export interface CellControlsLike {
    setNear(near: boolean): void;
    suspended?: boolean;
    near?: boolean;
}
export declare function cellControlsOf(cell: object): CellControlsLike | undefined;
export interface CellControlsRevealOptions {
    enabled(): boolean;
    claimed?(e: PointerEvent): boolean;
    holdMs?: number;
}
export interface CellControlsReveal {
    attachCell(host: HTMLElement, controls: CellControlsLike): () => void;
    dispose(): void;
}
export declare function createCellControlsReveal(win: Window, opts: CellControlsRevealOptions): CellControlsReveal;
