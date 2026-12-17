// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export type RowSpan = readonly [number, number];
export interface RthChunk {
    before: number | undefined;
    limit: number;
    lo: number;
    hi: number;
}
export declare function planRthChunks(spans: readonly RowSpan[], step: number, now: number, pageRows: number): RthChunk[];
export declare function coveredFrom(chunks: readonly RthChunk[], max: number): number;
