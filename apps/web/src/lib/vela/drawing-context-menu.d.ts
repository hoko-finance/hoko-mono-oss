// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { PriceAlert } from '@hoko/schemas';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { type ChartKeymap } from './chart-keys';
import { type DrawingTemplates } from './drawing-templates';
import type { PositionOrderKind } from './position-order';
import type { PositionOrderItem } from './position-order-menu';
type Chart = VelaWorkspace['chart'];
export declare function openSettingsDialog(chart: Chart, cell: HTMLElement, id: string): void;
export declare function DrawingContextMenu({ ws, box, templates, keymap, i18n, refocus, alert, position, }: {
    ws: VelaWorkspace;
    box: HTMLElement;
    templates: DrawingTemplates;
    keymap?: Pick<ChartKeymap, 'bindings' | 'rebind'>;
    i18n?: unknown;
    refocus: () => void;
    alert?: {
        on(chart: Chart, drawingId: string): PriceAlert | undefined;
        open(chart: Chart, drawingId: string): void;
    };
    position?: {
        items(chart: Chart, drawingId: string): PositionOrderItem[] | undefined;
        pick(chart: Chart, drawingId: string, kind: PositionOrderKind): void;
    };
}): import("react").JSX.Element | null;
export {};
