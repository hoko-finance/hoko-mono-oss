// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type IndicatorHandle, type InputValue, type LegendIndicatorInfo, type WidgetContext } from '@luxalgo/vela';
export declare const COPY_ACTION_ID = "hoko-copy-indicator";
export declare const MULTI_CELL_ATTR = "data-hoko-multi-cell";
export interface CopySource {
    type: string;
    inputs: Readonly<Record<string, InputValue>>;
    props: Readonly<Record<string, InputValue>>;
}
type HandleLike = Pick<IndicatorHandle, 'id' | 'nativeType' | 'inputValues' | 'propValues'> & {
    setInputs?: IndicatorHandle['setInputs'];
    setProps?: IndicatorHandle['setProps'];
};
export interface ChartLike {
    indicators(): readonly HandleLike[];
    addNativeIndicator(type: string, opts: {
        inputs?: Record<string, InputValue>;
        props?: Record<string, InputValue>;
    }): unknown;
}
export interface CellLike<C extends ChartLike = ChartLike> {
    id: string;
    chart: C;
}
export declare function sourceOf(ind: Pick<LegendIndicatorInfo, 'nativeType'>, h: HandleLike): CopySource | null;
export declare function hasCopy(chart: ChartLike, src: CopySource): boolean;
export interface CopyTarget {
    cellId: string;
    slot: number;
    has: boolean;
}
export declare function copyTargets<C extends ChartLike>(cells: readonly CellLike<C>[], sourceCellId: string, src: CopySource): CopyTarget[];
export type CopyOutcome = 'added' | 'updated' | 'skipped';
export declare function copyInto(chart: ChartLike, src: CopySource, multiInstance: boolean): CopyOutcome;
export declare function isMultiInstance(type: string): boolean;
export type CopyHandler = (ctx: WidgetContext, indicator: LegendIndicatorInfo) => boolean;
export declare function addCopyHandler(h: CopyHandler): () => void;
export declare function ensureIndicatorCopyAction(): void;
export {};
