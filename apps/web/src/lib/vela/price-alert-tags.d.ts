// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { AlertChartScope } from '@/lib/price-alerts/chart';
import type { AlertTagCallbacks } from './chart-trading';
import type { OrderLineDraw } from './order-layer';
export declare function usePriceAlertTags({ exchange, env, symbol, tick, onEdit, }: AlertChartScope & {
    tick: string | undefined;
    onEdit: (alertId: string) => void;
}): {
    lines: OrderLineDraw[];
    callbacks: AlertTagCallbacks;
};
