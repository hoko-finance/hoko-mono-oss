/**
 * The docked playbook column's width (#2084), kept per device in
 * localStorage like the floating box (playbook-float-rect.ts): a laptop and
 * a big monitor want different widths.
 *
 * The column takes its width from the chart beside it, so both have a
 * floor: below `PLAYBOOK_DOCK_MIN` the panel is a dropdown over a cramped
 * editor, and below `PLAYBOOK_DOCK_CHART_MIN` the chart is all axes and
 * toolbar with no candles between them. A chart area too narrow for both
 * doesn't get a column at all — the panel floats instead.
 */

/** Narrowest column: the panel's dropdown layout still fits a few words */
export const PLAYBOOK_DOCK_MIN = 280;
/**
 * Widest column: past this the list-beside-editor layout (from 32rem) has
 * all the room it uses, and every further pixel is taken from the chart
 */
export const PLAYBOOK_DOCK_MAX = 720;
/** First dock: wide enough for the dropdown layout, narrow enough to keep
 * the chart the main thing */
export const PLAYBOOK_DOCK_DEFAULT = 380;
/**
 * What the chart keeps beside the column: the left drawing bar (~40px),
 * the price axis (~64px), and room for a few dozen candles between them
 */
export const PLAYBOOK_DOCK_CHART_MIN = 420;
/** The gap between the chart and the column (Tailwind `gap-3`), which also
 * holds the resize grip */
export const PLAYBOOK_DOCK_GAP = 12;

export const PLAYBOOK_DOCK_KEY = 'hoko-playbook-dock:v1';

/** Whether a chart area this wide (chart + column) can hold the column */
export function dockFits(areaWidth: number): boolean {
  return (
    areaWidth >= PLAYBOOK_DOCK_MIN + PLAYBOOK_DOCK_GAP + PLAYBOOK_DOCK_CHART_MIN
  );
}

/**
 * The widest the column may be in an area this wide: the chart keeps its
 * minimum. Never under the column's own minimum (callers only dock when
 * `dockFits`)
 */
export function dockMaxWidth(areaWidth: number): number {
  return Math.max(
    PLAYBOOK_DOCK_MIN,
    Math.min(
      PLAYBOOK_DOCK_MAX,
      areaWidth - PLAYBOOK_DOCK_GAP - PLAYBOOK_DOCK_CHART_MIN,
    ),
  );
}

/**
 * The width to draw: the stored one pulled into [min, max for this area].
 * The stored value itself is left alone, so a window narrowed for a moment
 * doesn't shrink the column for good
 */
export function fitDockWidth(width: number, areaWidth: number): number {
  return Math.round(
    Math.min(Math.max(width, PLAYBOOK_DOCK_MIN), dockMaxWidth(areaWidth)),
  );
}

/** The stored width, or the default when there's none or it's malformed */
export function readPlaybookDockWidth(): number {
  try {
    const raw = localStorage.getItem(PLAYBOOK_DOCK_KEY);
    if (!raw) return PLAYBOOK_DOCK_DEFAULT;
    const v = JSON.parse(raw) as { width?: unknown };
    return typeof v.width === 'number' && Number.isFinite(v.width)
      ? v.width
      : PLAYBOOK_DOCK_DEFAULT;
  } catch {
    // Storage disabled (private mode, blocked cookies) or a corrupt value:
    // the default width is fine
    return PLAYBOOK_DOCK_DEFAULT;
  }
}

export function writePlaybookDockWidth(width: number): void {
  try {
    localStorage.setItem(
      PLAYBOOK_DOCK_KEY,
      JSON.stringify({ width: Math.round(width) }),
    );
  } catch {
    // Not kept across reloads, nothing else lost
  }
}
