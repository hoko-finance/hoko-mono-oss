// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { TipAnchor } from './order-interaction';
export interface LineTip {
    text: string;
    anchor: TipAnchor;
}
export declare function LineTooltip({ tip }: {
    tip: LineTip | undefined;
}): import("react").ReactPortal | null;
