// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const WS_TOOLBAR_CLASS = "vela-ws-toolbar";
export declare const DRAWING_TOOLBAR_CLASS = "vela-dtb";
export declare const COLLAPSE_CLASS = "vela-dtb-collapse";
export declare const TOOLBAR_SLOT_CLASS = "hoko-vela-dtb-slot";
export interface ToolbarSlot {
    readonly el: HTMLElement;
    detach(): void;
}
export declare function mountToolbarSlot(root: ParentNode): ToolbarSlot | null;
