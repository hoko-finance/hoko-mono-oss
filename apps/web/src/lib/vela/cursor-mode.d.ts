// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type CursorMode } from '@/stores/ui';
export interface CrosshairOverride {
    vertical?: boolean;
    horizontal?: boolean;
}
export declare function crosshairOverrideOf(mode: CursorMode): CrosshairOverride | null;
export declare function pointerCursorOf(mode: CursorMode): string;
export declare function applyCursorMode(chart: unknown, mode: CursorMode): void;
interface ModeWorkspace {
    cells(): readonly {
        readonly chart: unknown;
    }[];
    cell(id: string): {
        readonly chart: unknown;
    } | null | undefined;
    on(event: 'cell:created', cb: (e: {
        id: string;
    }) => void): () => void;
}
export declare function attachCursorModes(ws: ModeWorkspace): () => void;
export declare const CURSOR_SLOT_CLASS = "hoko-vela-cursor-slot";
export interface CursorSlot {
    readonly el: HTMLElement;
    isActive(): boolean;
    subscribe(cb: () => void): () => void;
    press(): void;
    detach(): void;
}
export declare function mountCursorSlot(root: ParentNode, ws: unknown): CursorSlot | null;
export {};
