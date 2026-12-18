// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export type VisibilityKind = 'indicators' | 'drawings';
export type KindState = 'empty' | 'shown' | 'hidden';
export type VisibilitySnapshot = Readonly<Record<VisibilityKind, KindState>>;
export type LockState = 'empty' | 'unlocked' | 'locked';
export interface RemovalCounts {
    readonly drawings: number;
    readonly unlockedDrawings: number;
    readonly indicators: number;
}
export interface VisibilityChart {
    indicators(): readonly {
        readonly id: string;
        readonly nativeType?: string | undefined;
        readonly visible: boolean;
        setVisible(visible: boolean): void;
        remove(): void;
    }[];
    readonly drawings: {
        all(): readonly {
            readonly id: string;
            readonly visible: boolean;
            readonly locked: boolean;
        }[];
        updateMany(patches: ReadonlyArray<{
            id: string;
            patch: {
                visible?: boolean;
                locked?: boolean;
            };
        }>): unknown;
        removeMany(ids: readonly string[]): unknown;
        undo(): unknown;
        redo(): unknown;
    };
}
export interface HistoryStep {
    undo(): void;
    redo(): void;
}
export interface CellHistory {
    silently(fn: () => void): void;
    push(step: HistoryStep): void;
}
export interface VisibilityCell {
    readonly id: string;
    readonly chart: VisibilityChart;
    readonly history?: CellHistory | undefined;
}
export interface DrawingLinks {
    peers(cellId: string, drawingId: string): readonly (readonly [string, string])[];
    quietly(fn: () => void): boolean;
    mirrorFrom(cellId: string): void;
}
export declare class ChartVisibility {
    private cells;
    private internal;
    private links;
    private snap;
    private countSnap;
    private lockSnap;
    private readonly listeners;
    attach(cells: () => readonly VisibilityCell[], internal: ReadonlySet<string>, listen: (onChange: () => void) => () => void, links?: DrawingLinks): () => void;
    readonly subscribe: (cb: () => void) => (() => void);
    readonly snapshot: () => VisibilitySnapshot;
    readonly counts: () => RemovalCounts;
    readonly lockState: () => LockState;
    set(kind: VisibilityKind, visible: boolean): void;
    removeDrawings(includeLocked: boolean): number;
    toggleDrawingsLocked(): boolean | null;
    lockDrawings(locked: boolean): boolean;
    private setDrawingsLocked;
    removeIndicators(): number;
    indicatorsOn(chart: VisibilityChart): number;
    removeIndicatorsOn(chart: VisibilityChart): number;
    private userIndicators;
    private drawingPlan;
    private linkedSteps;
    private removeLoudly;
    private refresh;
}
