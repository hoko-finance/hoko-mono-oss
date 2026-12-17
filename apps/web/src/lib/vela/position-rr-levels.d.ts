// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const POSITION_TYPE = "position";
export declare const POSITION_ACCOUNT_PROPS: readonly string[];
export declare const RR_DECIMALS = 2;
export declare const RR_TOLERANCE = 0.006;
export type PositionSide = 'long' | 'short';
export declare function validRR(v: unknown): number | undefined;
export declare function validSide(v: unknown): PositionSide | undefined;
export declare function roundRR(v: number): number;
export declare function targetForRR(entry: number, stop: number, rr: number): number | undefined;
interface Anchor {
    time: number;
    price: number;
}
export declare function anchorsForRR(anchors: readonly Anchor[], rr: number): Anchor[] | undefined;
export {};
