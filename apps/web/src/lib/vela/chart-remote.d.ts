// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type KeyValueStore, type RemoteChartStore } from './chart-persistence';
export declare const STALL_MS = 5000;
export type ChartSyncState = 'idle' | 'syncing' | 'retry' | 'limit' | 'rejected';
export type ChartStatesPut = (remoteKey: string, value: unknown, keepalive: boolean) => Promise<Pick<Response, 'ok' | 'status'>>;
export interface SyncedRemoteChartStore extends RemoteChartStore {
    status(): ChartSyncState;
    subscribe(cb: () => void): () => void;
    retry(): void;
}
export declare function createRemoteChartStore(cache: KeyValueStore | null, deps?: {
    put?: ChartStatesPut;
    now?: () => number;
}): SyncedRemoteChartStore;
export declare function sharedRemoteChartStore(scope: string, cache: KeyValueStore | null): SyncedRemoteChartStore;
export declare function attachAutoRetry(store: Pick<SyncedRemoteChartStore, 'retry' | 'status'>, win: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>, doc?: Pick<Document, 'visibilityState'> & Pick<EventTarget, 'addEventListener' | 'removeEventListener'>): () => void;
