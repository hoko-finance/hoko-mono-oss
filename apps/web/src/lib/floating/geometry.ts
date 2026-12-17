/**
 * Geometry of the app's floating windows (the chart quick-order popover,
 * #1040; the trade playbook window, #2083): where a drag may go, how an edge
 * or corner drag resizes, and how a stored box is pulled back into view.
 * Pure functions, so the rules are tested without a DOM; the hooks in this
 * folder only feed them pointer deltas and the measured viewport.
 */

export interface Pos {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export type Rect = Pos & Size;

/**
 * The area a window may occupy. `left` / `top` default to 0 (the
 * coordinate origin): when coordinates are relative to an anchor (the chart
 * container) the area can start left of / above it, so they can be negative
 */
export interface Bounds {
  left?: number;
  top?: number;
  width: number;
  height: number;
}

/**
 * Clamps a window's top-left into `bounds`: a stored position may have been
 * dragged on another device or at another window width, and used as is it
 * might land entirely outside the visible area — a window that can't be
 * seen or closed. When the area is smaller than the window, it sticks to the
 * top left (the title bar, which holds the close button, stays reachable).
 */
export function clampFloatPos(pos: Pos, bounds: Bounds, size: Size): Pos {
  const minX = bounds.left ?? 0;
  const minY = bounds.top ?? 0;
  const maxX = Math.max(minX, minX + bounds.width - size.width);
  const maxY = Math.max(minY, minY + bounds.height - size.height);
  return {
    x: Math.min(Math.max(minX, Math.round(pos.x)), maxX),
    y: Math.min(Math.max(minY, Math.round(pos.y)), maxY),
  };
}

/**
 * A size no smaller than `min` and no larger than `bounds`. When the area
 * itself is smaller than `min` the minimum wins: below it the window's
 * content stops being usable, and `clampFloatPos` then pins it top-left
 */
export function clampFloatSize(size: Size, bounds: Bounds, min: Size): Size {
  const bound = (v: number, lo: number, hi: number) =>
    Math.round(Math.max(lo, Math.min(v, hi)));
  return {
    width: bound(size.width, min.width, bounds.width),
    height: bound(size.height, min.height, bounds.height),
  };
}

/**
 * A stored box made valid for this viewport: size between `min` and the
 * area, then the position pulled inside. Stored boxes come from another
 * window size or device, or from an older build with other limits
 */
export function clampFloatRect(rect: Rect, bounds: Bounds, min: Size): Rect {
  const size = clampFloatSize(rect, bounds, min);
  return { ...clampFloatPos(rect, bounds, size), ...size };
}

/** The eight grips: four edges, four corners */
export type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const RESIZE_DIRS: readonly ResizeDir[] = [
  'n',
  's',
  'e',
  'w',
  'ne',
  'nw',
  'se',
  'sw',
];

/** The cursor that tells which way a grip pulls */
export function resizeCursor(dir: ResizeDir): string {
  switch (dir) {
    case 'n':
    case 's':
      return 'ns-resize';
    case 'e':
    case 'w':
      return 'ew-resize';
    case 'nw':
    case 'se':
      return 'nwse-resize';
    case 'ne':
    case 'sw':
      return 'nesw-resize';
  }
}

/**
 * The box after dragging grip `dir` by (`dx`, `dy`) from `start`.
 *
 * - The edge opposite the grip never moves: dragging the left or top edge
 *   moves the origin with it, so the window grows or shrinks toward the
 *   pointer rather than sliding.
 * - At `min` the edge stops: dragging further inward changes nothing, and
 *   the opposite edge still stays put (computing the width and then
 *   re-deriving the origin would push the window when the width is
 *   clamped).
 * - The moving edge also stops at the area's edge, so the window can't be
 *   pulled under the top bar or behind the status bar.
 *
 * Every delta is measured from `start` (the box at pointer-down), not
 * accumulated per frame: a pointer that overshoots and comes back lands
 * exactly where it is, with no drift from clamped frames.
 */
export function resizeRect(
  start: Rect,
  dir: ResizeDir,
  dx: number,
  dy: number,
  bounds: Bounds,
  min: Size,
): Rect {
  const areaLeft = bounds.left ?? 0;
  const areaTop = bounds.top ?? 0;
  const areaRight = areaLeft + bounds.width;
  const areaBottom = areaTop + bounds.height;
  let left = start.x;
  let top = start.y;
  let right = start.x + start.width;
  let bottom = start.y + start.height;
  if (dir.includes('e')) {
    // At least `min` wide even when that runs past the area (a viewport
    // narrower than the minimum): the minimum is the harder rule
    right = Math.min(Math.max(right + dx, left + min.width), areaRight);
    right = Math.max(right, left + min.width);
  } else if (dir.includes('w')) {
    left = Math.max(Math.min(left + dx, right - min.width), areaLeft);
    left = Math.min(left, right - min.width);
  }
  if (dir.includes('s')) {
    bottom = Math.min(Math.max(bottom + dy, top + min.height), areaBottom);
    bottom = Math.max(bottom, top + min.height);
  } else if (dir.includes('n')) {
    top = Math.max(Math.min(top + dy, bottom - min.height), areaTop);
    top = Math.min(top, bottom - min.height);
  }
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  };
}
