// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ChartCellSessionsDoc, type ChartLayoutCell, type ChartLayoutDoc, type ChartLayoutSyncSwitches } from '@hoko/schemas';
import type { KeyValueStore, RemoteChartStore } from './chart-persistence';
export declare const LAYOUT_KEY = "layout:v1";
export declare const SESSIONS_KEY = "sessions:v1";
export type LayoutCell = ChartLayoutCell & {
    session?: 'regular' | 'eth';
};
export type LayoutDoc = Omit<ChartLayoutDoc, 'cells'> & {
    cells: Record<string, LayoutCell>;
};
export declare const SINGLE_LAYOUT: LayoutDoc;
export declare const MIN_TRACK_FRAC = 0.1;
export declare function clampTracks(weights: readonly number[]): number[];
export type LayoutSync = Required<ChartLayoutSyncSwitches>;
export declare function layoutSyncOf(doc: Pick<ChartLayoutDoc, 'sync'> | null | undefined): LayoutSync;
export declare function layoutSyncEntry(sync: LayoutSync): ChartLayoutSyncSwitches | undefined;
export declare function storedCellSession(v: unknown): {
    session?: 'regular' | 'eth';
};
export declare function resolveCellSessions(v: unknown): ChartCellSessionsDoc;
export declare function splitLayoutDoc(doc: LayoutDoc): {
    layout: ChartLayoutDoc;
    sessions: ChartCellSessionsDoc;
};
export declare function resolveLayoutDoc(v: unknown, sessions?: unknown): LayoutDoc | null;
export declare function sameLayoutDoc(a: LayoutDoc | null, b: LayoutDoc | null): boolean;
export declare class ChartLayoutState {
    private readonly cache;
    private doc;
    private readonly listeners;
    constructor(cache: KeyValueStore | null);
    readonly get: () => LayoutDoc;
    set(doc: LayoutDoc): void;
    readonly subscribe: (cb: (doc: LayoutDoc) => void) => (() => void);
}
export declare function sharedChartLayoutState(scope: string, cache: KeyValueStore | null): ChartLayoutState;
export interface LayoutHost {
    get(): LayoutDoc;
    set(doc: LayoutDoc): void;
    onChange(cb: (doc: LayoutDoc) => void): () => void;
}
export declare class ChartLayoutSync {
    private readonly host;
    private readonly remote;
    private readonly opts;
    private applying;
    private touched;
    private disposed;
    private readonly off;
    private sessionsSent;
    constructor(host: LayoutHost, remote: RemoteChartStore, opts?: {
        readOnly?: boolean;
    });
    private write;
    pull(): Promise<void>;
    flush(keepalive: boolean): void;
    dispose(): void;
}
