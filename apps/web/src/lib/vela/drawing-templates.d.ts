// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface TemplateSettings {
    style?: Record<string, unknown>;
    text?: Record<string, unknown>;
    props?: Record<string, unknown>;
}
export declare function lookProps(type: string | undefined, props: Record<string, unknown> | undefined): Record<string, unknown> | undefined;
export interface DrawingTemplate {
    name: string;
    settings: TemplateSettings;
}
export type DrawingTemplates = Record<string, DrawingTemplate[]>;
export declare const TEMPLATE_NAME_MAX = 60;
export declare const MAX_TEMPLATES_PER_TOOL = 20;
export declare const MAX_TEMPLATE_TOOLS = 40;
export declare function resolveDrawingTemplates(stored: unknown): DrawingTemplates;
export declare function sameDrawingTemplates(a: DrawingTemplates, b: DrawingTemplates): boolean;
export declare function stableJson(v: unknown): string;
export declare function orderLike(v: unknown, ref: unknown): unknown;
export declare function withTemplate(map: DrawingTemplates, type: string, name: string, settings: TemplateSettings): DrawingTemplates;
export declare function withoutTemplate(map: DrawingTemplates, type: string, name: string): DrawingTemplates;
export interface TemplateTarget {
    type?: string;
    anchors?: readonly {
        time: number;
        price: number;
    }[];
    style: object;
    text?: object;
    props?: Record<string, unknown>;
}
export declare function templateSettingsOf(d: TemplateTarget): TemplateSettings;
export type TemplatePatch<D extends TemplateTarget> = Partial<Pick<D, 'style' | 'text' | 'props'>> & {
    anchors?: {
        time: number;
        price: number;
    }[];
};
export declare function templatePatch<D extends TemplateTarget>(d: D, s: TemplateSettings): TemplatePatch<D>;
export declare function resetPatch<D extends TemplateTarget>(d: D, fresh: TemplateTarget): Partial<Pick<D, 'style' | 'text' | 'props'>>;
export declare function matchesTemplate(d: TemplateTarget, s: TemplateSettings): boolean;
export declare function templateColor(s: TemplateSettings): string | undefined;
