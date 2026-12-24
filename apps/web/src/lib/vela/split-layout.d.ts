// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { msg } from '@luxalgo/vela/plugin';
import type { KeyBindingDescriptor } from '@luxalgo/vela/ui';
import { type CellSeed, type LayoutDefinition, type WorkspaceState } from '@luxalgo/vela/workspace';
import { type ChartGrid } from './chart-grids';
import { type LayoutCell, type LayoutDoc, type LayoutSync } from './chart-layout-sync';
import { type PersistTarget } from './chart-persistence';
export { CHART_GRIDS, type ChartGrid, isChartGrid } from './chart-grids';
export declare const MAIN_CELL = "main";
export interface SplitCell<C = unknown> {
    readonly id: string;
    readonly chart: C;
}
export interface SplitWorkspace<C = unknown> {
    cell(id: string): SplitCell<C> | undefined;
    cells(): readonly SplitCell<C>[];
    readonly active: SplitCell<C>;
    setActiveCell(id: string | null): void;
    setLayout(layout: LayoutDefinition): void;
}
export interface GridWorkspace<C = unknown> extends SplitWorkspace<C> {
    swapCells(a: string, b: string): void;
}
export declare function velaLayoutId(id: ChartGrid): string;
export declare function velaLayout(id: ChartGrid): LayoutDefinition;
export declare function registerChartLayouts(): void;
export declare function mainCell<T>(ws: {
    cell(id: string): T | undefined;
}): T;
export declare function applyChartGrid(ws: GridWorkspace, id: ChartGrid): void;
export declare const MAXIMIZE_CELL_KEY_ID = "hoko.cell-maximize";
export interface MaximizeWorkspace {
    cells(): readonly {
        readonly id: string;
    }[];
    readonly active: {
        readonly id: string;
    };
    readonly maximizedCell: string | null;
    maximizeCell(id: string | null): void;
    readonly keymap: {
        register(desc: KeyBindingDescriptor): () => void;
    };
}
export declare function registerMaximizeKey(ws: MaximizeWorkspace): () => void;
export declare const FULLSCREEN_KEY_ID = "chart.fullscreen";
export interface FullscreenWorkspace {
    readonly fullscreen: boolean;
    setFullscreen(on: boolean): void;
    toast(message: string, kind: 'info'): void;
    readonly i18n: {
        t(message: ReturnType<typeof msg>): string;
    };
    readonly keymap: MaximizeWorkspace['keymap'] & {
        unregister(id: string): void;
    };
}
export declare function shareFullscreenKey(ws: FullscreenWorkspace): () => void;
export interface CellDrawings {
    toJSON(): unknown;
    fromJSON(doc: unknown): void;
}
export interface DrawingsLinkWorkspace<C extends {
    drawings: CellDrawings;
}> extends SplitWorkspace<C> {
    readonly sync: {
        set(kind: 'drawings', setting: boolean): void;
    };
}
export declare function mirrorMainDrawings<C extends {
    drawings: CellDrawings;
}>(ws: DrawingsLinkWorkspace<C>): void;
export interface MirrorWorkspace<C extends {
    drawings: CellDrawings;
}> {
    cell(id: string): SplitCell<C> | undefined;
    cells(): readonly SplitCell<C>[];
    readonly sync: {
        set(kind: 'drawings', setting: boolean): void;
    };
}
export declare function mirrorDrawingsFrom<C extends {
    drawings: CellDrawings;
}>(ws: MirrorWorkspace<C>, sourceId: string): void;
interface ShowOnDrawing {
    id: string;
    showOn?: readonly string[] | undefined;
}
export interface ShowOnDrawings {
    all(): readonly ShowOnDrawing[];
    update(id: string, patch: {
        showOn?: string[] | undefined;
    }): unknown;
}
export declare function drawingLinkAccess<C extends {
    drawings: CellDrawings;
}>(ws: MirrorWorkspace<C>, onMainReplaced?: () => void): {
    peers(cellId: string, drawingId: string): [string, string][];
    quietly(fn: () => void): boolean;
    mirrorFrom(cellId: string): void;
};
export declare function syncShowOn<C extends {
    drawings: ShowOnDrawings;
}>(ws: SplitWorkspace<C>, cell: SplitCell<C>, drawingId: string): void;
export declare function alignShowOn<C extends {
    drawings: ShowOnDrawings;
}>(ws: SplitWorkspace<C>): void;
export declare function lockDrawingsSync(ws: {
    readonly sync: {
        set(kind: string, setting: unknown): void;
    };
}): void;
export interface MainCellWorkspace<C extends {
    drawings: CellDrawings;
}> extends DrawingsLinkWorkspace<C> {
    getState(): WorkspaceState;
    cell(id: string): (SplitCell<C> & {
        rehydrate(cs: object): void;
        readonly session?: string;
    }) | undefined;
}
export declare function mainCellPersistTarget<C extends {
    drawings: CellDrawings;
}>(ws: MainCellWorkspace<C>, internals: Pick<PersistTarget, 'indicatorIds' | 'internalPresent'>): PersistTarget;
export declare function layoutDocOf(st: WorkspaceState, grid: ChartGrid, internal: ReadonlySet<string>): LayoutDoc | null;
export declare function declaredCells(doc: LayoutDoc, seed: (saved: LayoutCell) => CellSeed): Record<string, CellSeed>;
export interface ArrangeWorkspace<C> extends GridWorkspace<C> {
    getState(): WorkspaceState;
}
export declare function arrangeCells<C>(ws: ArrangeWorkspace<C>, doc: LayoutDoc, applyCell: (cell: SplitCell<C>, saved: LayoutCell) => void): void;
export type LinkSetting = boolean | Readonly<Record<string, string>>;
export interface LayoutSyncWorkspace {
    cells(): readonly {
        readonly id: string;
    }[];
    readonly sync: {
        set(kind: 'crosshair' | 'viewport', setting: LinkSetting | false): void;
        get(kind: 'crosshair' | 'viewport'): LinkSetting | undefined;
    };
}
export declare function viewportLink(on: boolean, cellIds: readonly string[], replaying: string | null): LinkSetting | false;
export declare function applyLayoutSync(ws: LayoutSyncWorkspace, sync: LayoutSync, replaying: string | null): void;
