// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { type ChartKeymap } from './chart-keys';
import { type DrawingTemplates } from './drawing-templates';
type Chart = VelaWorkspace['chart'];
export declare function inVelaOrder(map: DrawingTemplates): DrawingTemplates;
export declare const TEMPLATE_ACTION_ID = "hoko-drawing-template";
export declare function factorySettingsOf(type: string, paneId: string): import("./drawing-templates").TemplateSettings | null;
type DrawingDoc = ReturnType<Chart['drawings']['all']>[number];
export declare function applyDefaultTemplate(chart: Chart, doc: DrawingDoc, factory?: import("./drawing-templates").TemplateSettings | null): void;
export interface OpenMenu {
    id: string;
    type: string;
    host: HTMLElement;
    anchor: HTMLElement;
    left: number;
    top: number;
}
export declare function barButtonLeft(pop: HTMLElement, btn: HTMLElement): number;
export declare function DrawingTemplateMenu({ chart, box, templates, keymap, i18n, }: {
    chart: Chart;
    box: HTMLElement;
    templates: DrawingTemplates;
    keymap?: Pick<ChartKeymap, 'bindings' | 'rebind'>;
    i18n?: unknown;
}): import("react").ReactPortal | null;
export declare function TemplateList({ chart, menu, templates, all, onClose, keys, naming: startNaming, }: {
    chart: Chart;
    menu: OpenMenu;
    templates: DrawingTemplates[string];
    all: DrawingTemplates;
    onClose: () => void;
    keys?: {
        keymap: Pick<ChartKeymap, 'bindings' | 'rebind'>;
        i18n: unknown;
    };
    naming?: boolean;
}): import("react").JSX.Element;
export {};
