// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PerpChartPrefs } from '@/stores/ui';
import type { RemoteChartStore } from './chart-persistence';
export declare const PREFS_KEY = "prefs:v1";
export interface PrefsHost {
    get(): PerpChartPrefs;
    set(prefs: PerpChartPrefs): void;
    onChange(cb: (prefs: PerpChartPrefs) => void): () => void;
}
export interface PrefsMigration {
    done(): boolean;
    mark(): void;
}
export declare const PREFS_MIGRATED_KEY = "hoko-vela-prefs-migrated:v1";
export declare class ChartPrefsSync {
    private readonly host;
    private readonly remote;
    private readonly migration;
    private applying;
    private touched;
    private disposed;
    private readonly off;
    constructor(host: PrefsHost, remote: RemoteChartStore, migration: PrefsMigration);
    pull(): Promise<void>;
    flush(keepalive: boolean): void;
    dispose(): void;
    private apply;
}
