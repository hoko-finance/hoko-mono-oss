// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type InputSchema, type InputValue, type LineStyle } from '@luxalgo/vela/plugin';
declare const PATCHED: unique symbol;
export interface ClassicSpec {
    type: string;
    inputs: InputSchema[];
    compute: (bars: readonly unknown[], inputs: Readonly<Record<string, InputValue>>, external?: unknown) => {
        plots: ClassicPlot[];
    };
    [PATCHED]?: true;
}
export interface ClassicPlot {
    key: string;
    width?: number;
    lineStyle?: LineStyle;
    [k: string]: unknown;
}
export declare const LINE_STYLES: readonly ['solid', 'dashed', 'dotted'];
interface LineSpec {
    plotKey: string;
    after: string;
    widthKey: string;
    styleKey: string;
    label?: string;
}
export declare const MA_LINES: Readonly<Record<string, readonly LineSpec[]>>;
export declare function lineWidthOf(v: InputValue | undefined): number;
export declare function lineStyleOf(v: InputValue | undefined): LineStyle;
export declare function withLineInputs(inputs: readonly InputSchema[], lines: readonly LineSpec[]): InputSchema[];
export declare function patchSpec(spec: ClassicSpec, lines: readonly LineSpec[]): void;
export declare function ensureMaLineStyles(): void;
export declare function primeMaLineStyles(build?: () => {
    destroy(): void;
}): void;
export {};
