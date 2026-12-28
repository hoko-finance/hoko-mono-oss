// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { type FvgZone, fvgSpotsIn } from './fvg';
type Chart = VelaWorkspace['chart'];
interface Target {
    chart: Chart;
    id: string;
    zone: FvgZone;
    symbol: string;
    hidden: number;
    x: number;
    y: number;
}
interface Opened extends Target {
    seq: number;
}
export declare function useFvgTarget(ws: Pick<VelaWorkspace, 'cell'>, box: HTMLElement, spotsIn?: typeof fvgSpotsIn): {
    open: Opened | null;
    close: () => void;
};
export declare function FvgContextMenu({ ws, box, refocus, }: {
    ws: Pick<VelaWorkspace, 'cell'>;
    box: HTMLElement;
    refocus: () => void;
}): import("react").ReactPortal | null;
export {};
