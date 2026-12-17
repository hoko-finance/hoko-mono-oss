// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaEventMap } from '@luxalgo/vela';
export interface ReplayBounds {
    first: number;
    last: number;
}
type ReplayEvents = Pick<VelaEventMap, 'replay:start' | 'replay:step' | 'replay:play' | 'replay:pause' | 'replay:end' | 'drawing:created' | 'drawing:removed'>;
export interface ReplayChart {
    replay: {
        start(opts: {
            from: number;
        }): Promise<void>;
        step(): boolean;
        play(intervalMs?: number): unknown;
        pause(): unknown;
        stop(): unknown;
        readonly state: {
            active: boolean;
            playing: boolean;
            cursorTime: number | null;
            remaining: number;
        };
        readonly bounds: ReplayBounds | null;
    };
    getVisibleRange(): {
        from: number;
        to: number;
    } | null;
    setVisibleRange(range: {
        from: number;
        to: number;
    }): void;
    on<K extends keyof ReplayEvents>(event: K, cb: (e: ReplayEvents[K]) => void): () => void;
}
export declare const REPLAY_SPEEDS: readonly [{
    readonly id: '0.1x';
    readonly ms: 10000;
}, {
    readonly id: '0.3x';
    readonly ms: 3333;
}, {
    readonly id: '0.5x';
    readonly ms: 2000;
}, {
    readonly id: '1x';
    readonly ms: 1000;
}, {
    readonly id: '3x';
    readonly ms: 333;
}, {
    readonly id: '5x';
    readonly ms: 200;
}, {
    readonly id: '10x';
    readonly ms: 100;
}];
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number]['id'];
export declare const DEFAULT_REPLAY_SPEED: ReplaySpeed;
export declare function replayIntervalMs(speed: ReplaySpeed): number;
export declare const EARLIEST_REPLAY_FROM = 0;
export declare const RANDOM_MIN_AHEAD = 50;
export declare function randomReplayFrom(bounds: ReplayBounds, barMs: number, rand: number, minAhead?: number): number;
export declare const VELA_RIGHT_MARGIN_BARS = 10;
export declare const REPLAY_FILL_EXTRA_BARS = 300;
export declare function replayCutAt(from: number, first: number, screenBars: number, barMs: number): number;
export declare function visibleBarCount(range: {
    from: number;
    to: number;
}, barMs: number): number;
export declare function replayFillFrom(from: number, first: number, screenBars: number, barMs: number, extra?: number): number | null;
export type PagingRoute = 'wait' | 'replay' | 'market';
export declare function pagingRoute(session: Pick<ReplaySnapshot, 'active' | 'loading'> | null, velaReplaying: boolean): PagingRoute;
export declare class ReplayDrawingLog {
    private ids;
    get recording(): boolean;
    begin(): void;
    created(id: string): void;
    removed(id: string): void;
    end(): string[];
}
export interface ReplaySnapshot {
    open: boolean;
    picking: boolean;
    loading: boolean;
    covering: boolean;
    active: boolean;
    playing: boolean;
    ended: boolean;
    cursorTime: number | null;
    remaining: number;
    first: number | null;
    main: boolean;
    speed: ReplaySpeed;
}
export declare const CLOSED_REPLAY: ReplaySnapshot;
export declare function replayLocksTrading(s: ReplaySnapshot): boolean;
export interface ReplayLeftover {
    key: string;
    ids: string[];
}
export interface ReplayAttachOptions {
    barMs: () => number;
    drawingsKey: () => string | null;
    stillThere: (key: string, ids: readonly string[]) => readonly string[];
    onLeftover: (left: ReplayLeftover) => void;
    random?: () => number;
}
export interface ReplayCellOptions {
    barMs: () => number;
}
export declare class ChartReplay {
    private main;
    private opts;
    private readonly cells;
    private current;
    private bound;
    private snap;
    private readonly listeners;
    private readonly log;
    private logKey;
    private keepOpen;
    private seq;
    readonly subscribe: (fn: () => void) => (() => void);
    readonly snapshot: () => ReplaySnapshot;
    tradingLocked(): boolean;
    target(): ReplayChart | null;
    isTarget(chart: ReplayChart): boolean;
    attach(chart: ReplayChart, opts: ReplayAttachOptions): () => void;
    addCell(chart: ReplayChart, opts: ReplayCellOptions): () => void;
    focus(chart: ReplayChart): void;
    private follow;
    private currentCell;
    private cell;
    private open;
    toggle(): void;
    beginPick(): void;
    cancelPick(): void;
    startAt(from: number): Promise<void>;
    loadOlder(bars: number): Promise<boolean>;
    private fillFrom;
    startEarliest(): Promise<void>;
    startRandom(): boolean;
    togglePlay(): void;
    step(): boolean;
    setSpeed(speed: ReplaySpeed): void;
    backToLive(): void;
    exit(): void;
    private close;
    private beginLog;
    private endLog;
    private set;
    private emit;
}
export {};
