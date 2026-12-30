// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type OrderLayerGeometry } from './order-layer';
import { type PickOrder, type PickSizeText, type PriceBand } from './pick-orders';
import { type TouchPickSource } from './touch-pick';
export declare const PEN_LINGER_MS = 4000;
export declare function AxisPlusButton({ chartKey, refPrice, tick, sizeText, band, touchSource, onPick, onDrawHline, onAddAlert, geometryOf, orders, }: {
    chartKey: string;
    geometryOf?: (chartKey: string) => OrderLayerGeometry | undefined;
    orders?: boolean;
    refPrice: () => number | undefined;
    tick: string | undefined;
    sizeText?: PickSizeText;
    band?: PriceBand;
    touchSource?: TouchPickSource | null;
    onPick: (order: PickOrder, price: number, touch: boolean) => void;
    onDrawHline?: (price: number) => void;
    onAddAlert?: (price: number) => void;
}): import("react").JSX.Element;
