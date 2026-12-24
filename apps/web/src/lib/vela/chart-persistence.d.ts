// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ExchangeId } from '@hoko/schemas';
import type { WorkspaceState } from '@luxalgo/vela/workspace';
type ChartDoc = WorkspaceState['charts'][number];
export type NativeEntry = NonNullable<ChartDoc['indicators']>['natives'][number];
export interface DrawingsDoc {
    version: 1;
    drawings: unknown[];
}
export declare const EMPTY_DRAWINGS: DrawingsDoc;
export declare const INDICATORS_KEY = "hoko-vela-indicators:v1";
export declare const OPTION_INDICATORS_KEY = "hoko-vela-option-indicators:v1";
export declare function drawingsKey(simulated: boolean, symbol: string): string;
export declare function drawingsKeyScope(key: string): {
    env: 'demo' | 'live';
    symbol: string;
} | undefined;
export declare function drawingsKeyV1(exchange: ExchangeId, simulated: boolean, symbol: string): string;
export declare function drawingsV1Sources(key: string, first?: ExchangeId): string[];
export declare function mergeDrawings(docs: readonly DrawingsDoc[]): DrawingsDoc;
export type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export declare function browserStore(): KeyValueStore | null;
export declare function remoteKeyOf(key: string): string;
export declare function scopedStore(store: KeyValueStore, scope: string, paperOnLiveHost?: boolean): KeyValueStore;
export interface RemoteChartStore {
    read(keys: readonly string[]): Promise<Map<string, unknown>>;
    write(key: string, value: unknown, opts?: {
        keepalive?: boolean;
    }): void;
    pending(key: string): boolean;
    flush(opts?: {
        keepalive?: boolean;
    }): void;
}
export declare function readDrawings(store: KeyValueStore, key: string): DrawingsDoc | null;
export declare function writeDrawings(store: KeyValueStore, key: string, doc: unknown): void;
export declare function userNatives(natives: readonly NativeEntry[], internal: ReadonlySet<string>): NativeEntry[];
export declare function readIndicators(store: KeyValueStore, internal: ReadonlySet<string>, key?: string): NativeEntry[] | null;
export declare function writeIndicators(store: KeyValueStore, natives: readonly NativeEntry[], internal: ReadonlySet<string>, key?: string): void;
export declare function refusedDefaults(natives: readonly NativeEntry[], pending: readonly string[]): string[];
export interface PersistTarget {
    getState(): WorkspaceState;
    applyState(doc: unknown): void;
    drawings: {
        toJSON(): unknown;
        fromJSON(doc: unknown): void;
    };
    indicatorIds(): string[];
    internalPresent(): string[];
    pendingNatives?(): string[];
}
export declare class ChartPersistence {
    private readonly target;
    private readonly store;
    private readonly internal;
    private key;
    private restored;
    private dirty;
    private muted;
    private baseline;
    private owedDefaults;
    private edits;
    private shown;
    private readonly remote;
    private readonly legacy;
    private readonly exchange;
    private readonly indKey;
    private readonly withDrawings;
    constructor(target: PersistTarget, store: KeyValueStore | null, internal: ReadonlySet<string>, opts?: {
        remote?: RemoteChartStore | null;
        legacy?: KeyValueStore | null;
        exchange?: ExchangeId;
        indicatorsKey?: string;
        drawings?: boolean;
    });
    private ownDrawings;
    private localV1;
    private localDrawings;
    private localIndicators;
    private dropLegacy;
    restore(key: string): void;
    private apply;
    private pull;
    private migrateFromV1;
    private cache;
    markDirty(): void;
    indicatorAdded(id: string, type?: string): void;
    save(opts?: {
        keepalive?: boolean;
    }): void;
    switchKey(next: string): void;
    get currentKey(): string | null;
    get userEditing(): boolean;
    dropDrawings(key: string, ids: readonly string[]): void;
    savedDrawingIds(key: string): ReadonlySet<string>;
    private savedDoc;
    private silently;
}
export {};
