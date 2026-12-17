// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { RemoteChartStore } from './chart-persistence';
export declare const QUICK_TRADE_KEY = "quicktrade:v1";
export interface QuickTradePrefs {
    enabled: boolean;
    pos: {
        x: number;
        y: number;
    } | null;
    minimized: boolean;
}
export declare const DEFAULT_QUICK_TRADE_PREFS: QuickTradePrefs;
export declare function resolveQuickTradePrefs(stored: unknown): QuickTradePrefs;
export declare const useQuickTradePrefsStore: import("zustand").UseBoundStore<Omit<import("zustand").StoreApi<{
    prefs: QuickTradePrefs;
    setEnabled: (on: boolean) => void;
    setPos: (pos: {
        x: number;
        y: number;
    }) => void;
    setMinimized: (minimized: boolean) => void;
}>, "persist" | "setState"> & {
    setState(partial: Partial<{
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }> | ((state: {
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }) => Partial<{
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }> | {
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }) | {
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }, replace?: false | undefined): unknown;
    setState(state: ((state: {
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }) => {
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }) | {
        prefs: QuickTradePrefs;
        setEnabled: (on: boolean) => void;
        setPos: (pos: {
            x: number;
            y: number;
        }) => void;
        setMinimized: (minimized: boolean) => void;
    }, replace: true): unknown;
    persist: {
        setOptions: (options: Partial<import("zustand/middleware").PersistOptions<{
            prefs: QuickTradePrefs;
            setEnabled: (on: boolean) => void;
            setPos: (pos: {
                x: number;
                y: number;
            }) => void;
            setMinimized: (minimized: boolean) => void;
        }, {
            prefs: QuickTradePrefs;
            setEnabled: (on: boolean) => void;
            setPos: (pos: {
                x: number;
                y: number;
            }) => void;
            setMinimized: (minimized: boolean) => void;
        }, unknown>>) => void;
        clearStorage: () => void;
        rehydrate: () => Promise<void> | void;
        hasHydrated: () => boolean;
        onHydrate: (fn: (state: {
            prefs: QuickTradePrefs;
            setEnabled: (on: boolean) => void;
            setPos: (pos: {
                x: number;
                y: number;
            }) => void;
            setMinimized: (minimized: boolean) => void;
        }) => void) => () => void;
        onFinishHydration: (fn: (state: {
            prefs: QuickTradePrefs;
            setEnabled: (on: boolean) => void;
            setPos: (pos: {
                x: number;
                y: number;
            }) => void;
            setMinimized: (minimized: boolean) => void;
        }) => void) => () => void;
        getOptions: () => Partial<import("zustand/middleware").PersistOptions<{
            prefs: QuickTradePrefs;
            setEnabled: (on: boolean) => void;
            setPos: (pos: {
                x: number;
                y: number;
            }) => void;
            setMinimized: (minimized: boolean) => void;
        }, {
            prefs: QuickTradePrefs;
            setEnabled: (on: boolean) => void;
            setPos: (pos: {
                x: number;
                y: number;
            }) => void;
            setMinimized: (minimized: boolean) => void;
        }, unknown>>;
    };
}>;
export interface QuickTradePrefsHost {
    get(): QuickTradePrefs;
    set(prefs: QuickTradePrefs): void;
    onChange(cb: (prefs: QuickTradePrefs) => void): () => void;
}
export declare class QuickTradePrefsSync {
    private readonly host;
    private readonly remote;
    private applying;
    private touched;
    private disposed;
    private readonly off;
    constructor(host: QuickTradePrefsHost, remote: RemoteChartStore);
    pull(): Promise<void>;
    flush(keepalive: boolean): void;
    dispose(): void;
}
