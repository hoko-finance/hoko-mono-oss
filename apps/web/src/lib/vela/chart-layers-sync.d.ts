// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PerpChartLayers } from '@/stores/ui';
import type { RemoteChartStore } from './chart-persistence';
export declare const LAYERS_KEY = "layers:v1";
export interface LayersHost {
    get(): PerpChartLayers;
    set(layers: PerpChartLayers): void;
    onChange(cb: (layers: PerpChartLayers) => void): () => void;
}
export declare class ChartLayersSync {
    private readonly host;
    private readonly remote;
    private applying;
    private touched;
    private disposed;
    private readonly off;
    constructor(host: LayersHost, remote: RemoteChartStore);
    pull(): Promise<void>;
    flush(keepalive: boolean): void;
    dispose(): void;
}
