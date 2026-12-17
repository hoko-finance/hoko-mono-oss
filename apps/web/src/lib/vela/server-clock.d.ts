// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const clockFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export declare function readServerTime(get?: () => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
}>): Promise<number>;
export declare function ensureServerClock(): void;
