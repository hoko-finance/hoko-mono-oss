// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export type ChartSession = 'regular' | 'extended';
export type SessionMode = 'none' | 'eth' | 'rth';
export declare const SESSION_MODES: readonly SessionMode[];
export declare function sessionSource(source: string): string;
export declare function tickerOfSymbol(symbol: string | undefined): string;
export declare function isSessionSymbol(symbol: string | undefined): boolean;
export declare function modeOfMarket(m: {
    symbol?: string | undefined;
    session?: string | undefined;
}): SessionMode;
export declare function velaSessionOf(mode: SessionMode): ChartSession;
export declare function sourceOfMode(source: string, mode: SessionMode): string;
export declare function resolveSessionMode(stored: unknown): SessionMode;
export type StoredSession = 'regular' | 'eth' | 'none';
export declare function storedSessionOf(mode: SessionMode): StoredSession;
export interface SessionCell {
    readonly id: string;
    readonly session: string;
    setSession(session: ChartSession): void;
    readonly chart: {
        readonly market: {
            readonly symbol?: string | undefined;
            readonly session?: string | undefined;
        };
        setMarket(next: object): Promise<void>;
    };
}
export declare function cellModeOf(cell: Pick<SessionCell, 'chart'>): SessionMode;
export interface SessionHookOptions {
    source: string | ((cell: SessionCell) => string);
    depthOf(cell: SessionCell, mode: SessionMode): number | undefined;
    onSwitched(cell: SessionCell, mode: SessionMode): void;
    locked?(cell: SessionCell): boolean;
    onLocked?(cell: SessionCell): void;
}
export declare function switchCellMode(cell: object, mode: SessionMode): void;
export declare function hookCellSession(cell: SessionCell, opts: SessionHookOptions): () => void;
export declare function cellSessionSaves(save: () => void, defer?: (fn: () => void) => void): {
    replay(fn: () => void): void;
    switched(): void;
};
export declare function savedCellSession(saved: unknown, current: SessionMode, currentSession: unknown, replayHeld: boolean): {
    switchTo: SessionMode | null;
    rehydrate: ChartSession;
};
