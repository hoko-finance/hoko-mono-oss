// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ShapePoint } from '@luxalgo/vela/plugin';
export declare const ARROW_MARKER_TYPE = "hoko.arrowmarker";
export declare function arrowMarkerOutline(tail: ShapePoint, tip: ShapePoint): ShapePoint[];
export declare function arrowMarkerIcon(): string;
export declare function ensureArrowMarker(): void;
interface ToolDef {
    readonly type: string;
}
interface ToolSectionDef {
    readonly label: string;
    tools: ToolDef[];
}
interface ToolGroupDef {
    readonly id: string;
    tools: ToolDef[];
    sections?: ToolSectionDef[];
}
interface ToolbarDef {
    groups: ToolGroupDef[];
}
export declare function withArrowMarkerInArrows<T extends ToolbarDef>(def: T): T;
export declare function placeArrowMarker(ws: unknown): () => void;
export {};
