// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type GridScope, type ViewStorage } from '../chart-view-state';
export interface CellMaximizeEvents {
    'cell:maximized': {
        id: string | null;
    };
    'layout:changed': {
        layout: string;
    };
}
export interface CellMaximizeWorkspace {
    cells(): readonly {
        readonly id: string;
    }[];
    readonly layout: {
        readonly cells: readonly unknown[];
    };
    readonly maximizedCell: string | null;
    maximizeCell(id: string | null): void;
    readonly active: {
        readonly id: string;
    };
    setActiveCell(id: string): void;
    on<K extends keyof CellMaximizeEvents>(event: K, cb: (e: CellMaximizeEvents[K]) => void): () => void;
}
export interface CellMaximizeMemory {
    restore(): void;
    quietly(fn: () => void): void;
    dispose(): void;
}
export declare function rememberMaximizedCell(ws: CellMaximizeWorkspace, storage?: ViewStorage | null, scope?: GridScope): CellMaximizeMemory;
export interface PaneMaximizeChart {
    readonly panes: {
        list(): readonly {
            readonly id: string;
            readonly maximized: boolean;
        }[];
        maximize(paneId: string | null): unknown;
    };
    on(event: 'pane:changed', cb: () => void): () => void;
}
export declare function rememberMaximizedPane(chart: PaneMaximizeChart, key: string, storage?: ViewStorage | null): () => void;
