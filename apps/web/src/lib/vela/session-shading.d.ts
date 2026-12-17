// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type TradFiSession, type Window } from '@hoko/market-hours';
export interface VelaSessionFields {
    timezone: string;
    session: string;
    session_extended: string;
}
export declare function velaSessionFields(spec: TradFiSession, now: number): VelaSessionFields;
export declare function isOvernight(spec: TradFiSession, now: number): boolean;
export declare function calendarWindows(spec: TradFiSession, range: {
    from: number;
    to: number;
    session?: string;
}): Window[];
export interface ShadeZones {
    pre: Window[];
    post: Window[];
    extended: Window[];
    closed: Window[];
}
export declare function shadeZones(spec: TradFiSession, from: number, to: number): ShadeZones;
export declare const DEFAULT_CLOSED_SHADE = "rgba(128, 128, 128, 0.1)";
export type SessionShadeKey = 'premarketColor' | 'postmarketColor' | 'extendedColor' | 'closedColor';
export type SessionShades = Partial<Record<SessionShadeKey, string>>;
export interface ShadingCell {
    readonly chart: {
        readonly market: {
            readonly symbol?: string;
            readonly timeframe?: string;
            readonly session?: string;
        };
        getVisibleRange(): {
            from: number;
            to: number;
        } | null;
        on(event: 'load:end' | 'market:changed' | 'viewport:changed', fn: () => void): () => void;
        readonly renderer: {
            set(feature: string, value: unknown): unknown;
            applyConfig(config: unknown): unknown;
            setSettingsSections(sections: never): unknown;
        };
    };
}
export interface SessionShadingOptions {
    specOf(symbol: string): TradFiSession | null;
    shades(): SessionShades;
    onShadeChange(key: SessionShadeKey, color: string): void;
    now?: () => number;
}
export interface SessionShadingHandle {
    refresh(): void;
    dispose(): void;
}
export declare function attachSessionShading(cell: ShadingCell, opts: SessionShadingOptions): SessionShadingHandle;
export declare const ETH: 'extended';
export declare const TRADING_SESSION_SECTION = "trading-session";
export declare const SESSION_SELECT_SETTING = "trading-session.session";
export declare const CLOSED_COLOR_ROW = "closed-color";
