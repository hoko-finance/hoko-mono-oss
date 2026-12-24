// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { type PositionOrderKind, type PositionTool } from './position-order';
type Chart = VelaWorkspace['chart'];
export interface PositionOrderItem {
    kind: PositionOrderKind;
    label: string;
}
export interface PositionOrderEntry {
    items(tool: PositionTool, ref: number | undefined): PositionOrderItem[];
    pick(tool: PositionTool, kind: PositionOrderKind, touch: boolean, ref: number | undefined): void;
}
export declare const POSITION_ORDER_ACTION_ID = "hoko-position-order";
export declare function positionActionShows(d: {
    type: string;
}): boolean;
export declare function PositionOrderBarMenu({ ws, box, entry, refPrice, enabled, touchLayout, }: {
    ws: VelaWorkspace;
    box: HTMLElement;
    entry: (chart?: Chart) => PositionOrderEntry | undefined;
    refPrice: (chart: Chart) => number | undefined;
    enabled: () => boolean;
    touchLayout: boolean;
}): import("react").ReactPortal | null;
export {};
