// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { LayerLineKind, OrderLineDraw } from './order-layer';
export type TapMenuItem = 'close-all' | 'reverse' | 'add-tp' | 'add-sl' | 'split-tp' | 'edit-tpsl' | 'cancel-tpsl' | 'amend-plan' | 'cancel-plan';
export declare function tapMenuItems(kind: LayerLineKind, opts: {
    phase?: OrderLineDraw['phase'];
    stale: boolean;
    cancellable: boolean;
    hasLeg?: {
        tp: boolean;
        sl: boolean;
    };
    splittable?: boolean;
    editable?: boolean;
}): TapMenuItem[];
export declare function tapMenuOpens(items: readonly TapMenuItem[], hasEst: boolean): boolean;
