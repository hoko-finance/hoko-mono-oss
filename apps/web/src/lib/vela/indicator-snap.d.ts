// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface SnapTarget {
    time?: number;
    price?: number;
}
interface SeriesLike {
    readonly points?: readonly ({
        time: number;
        value: number;
    } | null)[];
    readonly visible?: boolean;
}
export interface SnapModel {
    readonly id: string;
    readonly paneId?: string | null;
    readonly native?: {
        readonly type: string;
    } | null;
    readonly series: readonly SeriesLike[];
}
export declare function indicatorSnapTargets(models: Iterable<SnapModel>, paneId: string, time: number, skip: (model: SnapModel) => boolean): SnapTarget[];
export interface SnapChart {
    readonly drawings: {
        addSnapSource?(source: (q: {
            paneId: string;
            time: number;
            price: number;
        }) => SnapTarget[]): () => void;
    };
    indicators(): readonly {
        id: string;
        visible: boolean;
    }[];
}
export declare function attachIndicatorSnap(chart: SnapChart, internal: ReadonlySet<string>, enabled: () => boolean): () => void;
export declare function extendMagnetFlyout(ws: unknown, row: HTMLElement): () => void;
export {};
