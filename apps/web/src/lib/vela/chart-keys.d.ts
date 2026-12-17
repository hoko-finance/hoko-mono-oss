// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { KeyBindingDescriptor, ResolvedBinding } from '@luxalgo/vela/ui';
import { type DrawingTemplates, type TemplateSettings } from './drawing-templates';
import { type ShortcutOverrides } from './shortcut-overrides';
export { isChordSpec, resolveShortcutOverrides, type ShortcutOverrides, sameShortcutOverrides, } from './shortcut-overrides';
export declare const VELA_KEY: {
    readonly screenshot: 'chart.screenshot';
    readonly trendline: 'drawings.trendline';
    readonly hline: 'drawings.hline-cursor';
    readonly vline: 'drawings.vline-cursor';
    readonly undo: 'history.undo';
    readonly redo: 'history.redo';
    readonly help: 'help.shortcuts';
};
export declare const HOKO_KEY: {
    readonly crossline: 'hoko.tool-crossline';
    readonly fib: 'hoko.tool-fib-retracement';
    readonly rectangle: 'hoko.tool-rectangle';
    readonly invert: 'hoko.invert-scale';
    readonly symbolSearch: 'hoko.symbol-search';
    readonly addAlert: 'hoko.price-alert-add';
    readonly playbook: 'hoko.trade-playbook-toggle';
};
export declare const HOKO_DEFAULT_KEYS: Readonly<Record<string, readonly string[]>>;
export declare const LOCKED_KEYS: ReadonlySet<string>;
export declare function effectiveOverride(id: string, overrides: ShortcutOverrides): readonly string[] | null;
export interface Chord {
    ctrl: boolean;
    meta: boolean;
    alt: boolean;
    shift: boolean;
    key: string;
}
export declare function parseChord(spec: string, mac: boolean): Chord;
export declare function sameChord(a: string, b: string, mac: boolean): boolean;
export declare function displayChord(spec: string, mac: boolean): string;
export declare function chordCaps(spec: string, mac: boolean): string[];
export type KeyLike = Pick<KeyboardEvent, 'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>;
export declare function chordFromEvent(ev: KeyLike, mac: boolean): string | null;
export declare function reservedChord(spec: string, mac: boolean): 'chart' | 'browser' | 'system' | null;
export declare function conflictsOf(bindings: readonly ResolvedBinding[], id: string, spec: string, mac: boolean): ResolvedBinding[];
export declare function isMacPlatform(): boolean;
export interface ChartKeymap {
    register(desc: KeyBindingDescriptor): () => void;
    rebind(id: string, keys: string | string[] | null): void;
    bindings(i18n?: unknown): ResolvedBinding[];
    handleKeydown(ev: KeyboardEvent): boolean;
}
export declare function applyOverrides(keymap: Pick<ChartKeymap, 'rebind'>, overrides: ShortcutOverrides, previous?: ReadonlySet<string>): Set<string>;
export declare function defaultKeysOf(keymap: Pick<ChartKeymap, 'rebind' | 'bindings'>, id: string, overrides: ShortcutOverrides): readonly string[];
export declare function installOptionKeyFix(keymap: Pick<ChartKeymap, 'handleKeydown'>, root: Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>, mac?: boolean): () => void;
export declare function optionFixed(ev: KeyboardEvent): KeyboardEvent | null;
export interface TvKeysWorkspace {
    readonly keymap: Pick<ChartKeymap, 'register'>;
    readonly active: {
        readonly chart: {
            readonly drawings: {
                setTool(type: string | null): void;
            };
            readonly renderer: {
                get(key: string): unknown;
                set(key: string, value: unknown): void;
            };
        };
    };
}
export declare function registerTvKeys(ws: TvKeysWorkspace, opts?: {
    onSymbolSearch?: () => void;
    onAddAlert?: () => void;
    onTogglePlaybook?: () => void;
}): () => void;
export declare const TOOL_HINT_BINDINGS: readonly (readonly [string, string])[];
export declare function toolHints(bindings: readonly ResolvedBinding[]): Record<string, string>;
export declare function pushToolHints(ws: object, hints: Record<string, string>): void;
export interface ShortcutsWorkspace {
    readonly keymap: Pick<ChartKeymap, 'rebind' | 'bindings'>;
    readonly i18n?: unknown;
}
export declare function bindShortcutPrefs(ws: ShortcutsWorkspace, onApplied?: () => void): () => void;
export declare const TOOL_PREFIX = "hoko.tool.";
export declare const TIMEFRAME_PREFIX = "hoko.timeframe.";
export declare const STYLE_PREFIX = "hoko.style.";
export declare const MODE_KEY: {
    readonly magnet: 'hoko.magnet';
    readonly stay: 'hoko.stay-drawing';
    readonly measure: 'hoko.measure';
    readonly eraser: 'hoko.eraser';
};
export interface ActionsWorkspace {
    readonly keymap: Pick<ChartKeymap, 'register'>;
    readonly i18n?: unknown;
    readonly active: {
        readonly chart: {
            readonly drawings: {
                setTool(type: string | null): void;
                getSnapMode(): 'off' | 'weak' | 'strong';
                setSnapMode(mode: 'off' | 'weak' | 'strong'): void;
                getStayMode(): boolean;
                setStayMode(on: boolean): void;
                setMode(mode: 'measure' | 'eraser' | null): void;
            };
            readonly renderer: {
                set(key: string, value: unknown): void;
            };
        };
    };
}
export declare function registerUnboundActions(ws: ActionsWorkspace, opts?: {
    timeframes?: readonly string[];
    onTimeframe?: (tf: string) => void;
}): () => void;
export declare const TEMPLATE_PREFIX = "hoko.template.";
export declare function templateKeyId(type: string, name: string): string;
export interface TemplatesWorkspace {
    readonly keymap: Pick<ChartKeymap, 'register'>;
    cells(): readonly {
        readonly id: string;
        readonly chart: TemplateChart;
    }[];
    on(event: 'cell:created', cb: () => void): () => void;
    readonly active: {
        readonly chart: TemplateChart;
    };
}
export interface TemplateChart {
    on(event: 'drawing:selected', cb: (e: {
        ids: readonly string[];
    }) => void): () => void;
    readonly drawings: {
        all(): readonly ({
            id: string;
            type: string;
        } & object)[];
        update(id: string, patch: object): unknown;
        setTool(type: string | null): unknown;
        toolDefaults(): Record<string, unknown>;
        setToolDefaults(map: Record<string, unknown>): unknown;
    };
}
export declare function bindTemplateActions(ws: TemplatesWorkspace, i18n?: unknown, opts?: {
    place?: (chart: TemplateChart, type: string, settings: TemplateSettings) => boolean;
}): () => void;
export declare function templateKeysDropped(before: DrawingTemplates, after: DrawingTemplates, overrides: ShortcutOverrides): ShortcutOverrides | null;
export declare function watchStyleMenuRemovals(root?: Document): () => void;
