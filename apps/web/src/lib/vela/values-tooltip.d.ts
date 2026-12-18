// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ValuesTooltipSettings } from '@/stores/ui';
import { type HoverRulerParams } from './hover-ruler';
import type { Bar } from './study-math';
export declare const LONG_PRESS_MS = 350;
export type Tone = 'up' | 'down' | 'plain';
export interface TooltipLine {
    label: string;
    value: string;
    tone: Tone;
    note?: string;
}
export interface TooltipGroup {
    name: string;
    rows: readonly {
        label: string;
        value: string;
        color: string;
    }[];
}
export interface ValuesTooltipModel {
    lines: TooltipLine[];
    groups: TooltipGroup[];
}
export interface ReadoutLike {
    ohlc: {
        o: string;
        h: string;
        l: string;
        c: string;
        vol?: string;
    } | null;
    groups: readonly TooltipGroup[];
}
export declare function turnoverOf(b: Bar): number | null;
export declare function groupDigits(text: string): string;
export declare function valuesTooltipModel(bars: readonly Bar[], idx: number, s: ValuesTooltipSettings, readout: ReadoutLike | null, atrSeries: readonly number[] | null): ValuesTooltipModel | null;
export interface InputDef {
    readonly key: string;
    readonly type?: string;
    readonly group?: string;
}
export declare function indicatorArgs(inputs: readonly InputDef[], values: Readonly<Record<string, unknown>>): string[];
interface GroupRenderer {
    scene?: {
        indicators?: Map<string, GroupModel>;
    };
    legendTitle?(model: GroupModel): string;
    dataWindowPricePane?(): unknown;
    readoutRowsFor?(model: GroupModel, idx: number, pricePane: unknown, surface: 'dataWindow'): TooltipGroup['rows'];
}
interface GroupModel {
    readonly inputs?: readonly InputDef[];
    readonly inputValues?: Readonly<Record<string, unknown>>;
}
export declare function namedIndicatorGroups(r: GroupRenderer, idx: number): TooltipGroup[] | null;
export declare function renderValuesCard(doc: Document, model: ValuesTooltipModel): Node;
export declare function marksParamsOf(s: ValuesTooltipSettings): HoverRulerParams;
export declare function ensureValuesMarksLayer(): void;
interface TooltipCell {
    readonly chart: unknown;
    readonly host: HTMLElement;
}
interface TooltipWorkspace {
    cells(): readonly TooltipCell[];
    cell(id: string): TooltipCell | null | undefined;
    on(event: 'cell:created' | 'cell:destroyed', cb: (e: {
        id: string;
    }) => void): () => void;
}
export declare function attachCellValuesTooltip(cell: TooltipCell): () => void;
export declare function attachValuesTooltip(ws: TooltipWorkspace): () => void;
export {};
