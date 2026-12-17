// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface ConnectorInput {
    kind: 'entry' | 'tp' | 'sl' | 'breakeven';
    ref: string;
    y: number;
    labelX0?: number | undefined;
}
export interface Connector {
    ref: string;
    x: number;
    segments: {
        y0: number;
        y1: number;
        tone: 'up' | 'down' | 'be';
        dashed?: boolean;
    }[];
    dots: {
        y: number;
        tone: 'up' | 'down' | 'entry' | 'be';
        hollow?: boolean;
    }[];
}
export declare const CONNECTOR_GAP_PX = 20;
export declare const CONNECTOR_STEP_PX = 8;
export declare const CONNECTOR_MIN_X = 8;
export declare function positionConnectors(inputs: readonly ConnectorInput[], bounds: {
    top: number;
    bottom: number;
}): Connector[];
export declare const BUTTONS_CONNECTOR_GAP_PX = 6;
export declare function buttonsRightEdge(labelX0: number, connectorX: number | undefined, total: number, gap: number): number;
