// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const CELL_CONTROL_BUTTON = "vela-cc-btn";
export interface CellControlTip {
    destroy(): void;
}
export type MakeTip = (button: HTMLElement, text: string) => CellControlTip;
export declare function attachCellControlTips(root: HTMLElement, makeTip?: MakeTip): () => void;
