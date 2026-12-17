// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface VelaIndicatorRow {
    name: string;
    aliases?: readonly string[];
    category?: string;
    native?: boolean;
    nativeType?: string;
    beta?: boolean;
    language?: string;
}
export type BuiltinCategory = 'moving-averages' | 'trend' | 'oscillators' | 'volatility' | 'volume' | 'other';
export type CatalogSection = 'favorites' | 'added' | 'all' | BuiltinCategory | 'hoko';
export declare const BUILTIN_CATEGORIES: readonly BuiltinCategory[];
export declare const INTERNAL_TYPES: ReadonlySet<string>;
export declare const HIDDEN_LIBRARY_TYPES: ReadonlySet<string>;
export declare function isHokoIndicator(row: Pick<VelaIndicatorRow, 'nativeType'>): boolean;
export declare function isMappedType(type: string): boolean;
export declare function categoryOf(row: VelaIndicatorRow): BuiltinCategory;
export interface LibraryItem {
    index: number;
    row: VelaIndicatorRow;
    category: BuiltinCategory | 'hoko';
    byHoko: boolean;
}
export interface AddedItem {
    index: number;
    row: VelaIndicatorRow;
    byHoko: boolean;
}
export interface Catalog {
    library: LibraryItem[];
    added: AddedItem[];
}
export declare function buildCatalog(library: readonly VelaIndicatorRow[], onChart: readonly VelaIndicatorRow[]): Catalog;
export declare function favoriteKey(row: VelaIndicatorRow): string | null;
export declare function favoriteItems(catalog: Catalog, favorites: readonly string[]): LibraryItem[];
export type IndicatorPlacement = 'on-chart' | 'pane';
export interface RowMeta {
    shortName?: string;
    placement?: IndicatorPlacement;
}
export declare function rowMetaOf(row: Pick<VelaIndicatorRow, 'name'>, desc: {
    shortTitle?: unknown;
    paneHint?: unknown;
} | undefined): RowMeta;
export declare function sectionItems(catalog: Catalog, section: Exclude<CatalogSection, 'added' | 'favorites'>): LibraryItem[];
export declare function matchesQuery(row: VelaIndicatorRow, query: string, locale?: string): boolean;
