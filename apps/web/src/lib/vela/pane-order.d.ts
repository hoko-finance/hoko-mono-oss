// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { WorkspaceState } from '@luxalgo/vela/workspace';
export interface PaneOrderChart {
    indicators(): ReadonlyArray<{
        id: string;
        nativeType?: string;
    }>;
    panes: {
        list(): ReadonlyArray<{
            order: number;
            indicators: ReadonlyArray<{
                id: string;
            }>;
        }>;
    };
}
type Entry = string | {
    type: string;
};
export declare function nativesInPaneOrder<E extends Entry>(natives: readonly E[], chart: PaneOrderChart): readonly E[];
export declare function statePaneOrdered(st: WorkspaceState, chartOf: (cellId: string) => PaneOrderChart | undefined): WorkspaceState;
export interface PersistingWorkspace {
    getState(): WorkspaceState;
    cell(id: string): {
        chart: PaneOrderChart;
    } | undefined;
}
export declare function persistPaneOrder(ws: PersistingWorkspace): () => void;
interface PaneLike {
    id: string;
    kind: 'price' | 'study';
    indicators: ReadonlyArray<{
        id: string;
    }>;
}
export declare function ledgerPaneOrder(indicatorIds: readonly string[], panes: readonly PaneLike[]): string[] | null;
export declare function idsInLedgerOrder(handles: ReadonlyArray<{
    id: string;
    nativeType?: string;
}>, types: readonly string[]): string[];
export declare function ledgerTypes(natives: unknown): string[] | undefined;
export interface LedgerPaneChart {
    indicators(): ReadonlyArray<{
        id: string;
        nativeType?: string;
    }>;
    panes: {
        list(): readonly PaneLike[];
    };
    on(event: 'pane:changed' | 'pane:moved' | 'indicator:moved', cb: () => void): () => void;
}
export declare function paneReorderOf(chart: unknown): ((order: string[]) => void) | undefined;
export declare const LEDGER_PANE_FOLLOW_MS = 20000;
export interface LedgerPaneFollower {
    follow(types?: readonly string[]): void;
    dispose(): void;
}
export declare function createLedgerPaneFollower(chart: LedgerPaneChart, reorder?: ((order: string[]) => void) | undefined, opts?: {
    windowMs?: number;
    now?: () => number;
}): LedgerPaneFollower;
export {};
