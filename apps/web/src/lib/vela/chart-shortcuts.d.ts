// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ChartKeymap } from './chart-keys';
export interface ShortcutsKeymap {
    handleKeydown(ev: KeyboardEvent): boolean;
}
export interface ShortcutsWorkspace {
    keymap: Pick<ChartKeymap, 'bindings' | 'rebind'>;
    i18n: unknown;
}
export interface ShortcutsAttachExtras {
    i18n?: unknown;
    refocus?: () => void;
}
export declare class ChartShortcuts {
    private keymap;
    private ws;
    private refocusChart;
    private opener;
    private readonly listeners;
    attach(keymap: ShortcutsKeymap & Partial<ShortcutsWorkspace['keymap']>, extras?: ShortcutsAttachExtras): () => void;
    readonly workspace: () => ShortcutsWorkspace | null;
    setOpener(open: () => void): () => void;
    openInSettings(): boolean;
    refocus(): void;
    readonly attached: () => boolean;
    readonly subscribe: (cb: () => void) => (() => void);
    private emit;
    open(): boolean;
}
