// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaTheme } from '@luxalgo/vela';
export declare const THEME_SURFACES: readonly [{
    readonly background: '#ffffff';
    readonly text: '#4b5865';
    readonly lines: readonly ['#e2e8ed'];
}, {
    readonly background: '#161d26';
    readonly text: '#a3aebb';
    readonly lines: readonly ['#283240'];
}, {
    readonly background: '#ffffff';
    readonly text: '#1e293b';
    readonly lines: readonly ['#cccccc', '#d4dae3'];
}, {
    readonly background: '#151619';
    readonly text: '#b2b5be';
    readonly lines: readonly ['#20222c', '#2a2b30'];
}];
type Surface = Pick<VelaTheme, 'background' | 'textColor' | 'gridColor' | 'borderColor'>;
export declare function themeSurfacePatch(config: unknown, now: Surface): {
    layout: {
        background?: string | undefined;
        textColor?: string | undefined;
    };
    grid: {
        vertLines?: {
            color: string;
        } | undefined;
        horzLines?: {
            color: string;
        } | undefined;
    };
    priceScale?: {
        borderColor: string;
    } | undefined;
    panes?: {
        separatorColor: string;
    } | undefined;
} | null;
export declare function followThemeSurface(port: {
    getConfig(): unknown;
    applyConfig(config: unknown): unknown;
}, now: Surface): void;
export {};
