import type { Bounds, Rect, Size } from '@/lib/floating/geometry';

/**
 * The floating playbook window's box (#2083), kept per device in
 * localStorage: a laptop and a big monitor want different boxes, so unlike
 * the quick-order popover's position it doesn't follow the account.
 */

/**
 * The smallest the window may be resized to. At this size the panel still
 * works: the list collapses into a dropdown and the editor scrolls
 */
export const PLAYBOOK_FLOAT_MIN: Size = { width: 360, height: 280 };

/** First open: roomy enough for the list beside the editor */
const DEFAULT_SIZE: Size = { width: 640, height: 520 };
/** Gap kept from the area's right and top edges on first open */
const DEFAULT_MARGIN = 24;

export const PLAYBOOK_FLOAT_KEY = 'hoko-playbook-float:v1';

/**
 * The stored box, or null when there's none or it's malformed. The value is
 * only shape-checked here; fitting it to this viewport is the caller's
 * (`clampFloatRect`), since the viewport changes while it's open
 */
export function readPlaybookFloatRect(): Rect | null {
  try {
    const raw = localStorage.getItem(PLAYBOOK_FLOAT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Record<string, unknown>;
    const nums = [v.x, v.y, v.width, v.height];
    if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return null;
    }
    return {
      x: v.x as number,
      y: v.y as number,
      width: v.width as number,
      height: v.height as number,
    };
  } catch {
    // Storage disabled (private mode, blocked cookies) or a corrupt value:
    // the default box is fine
    return null;
  }
}

export function writePlaybookFloatRect(rect: Rect): void {
  try {
    localStorage.setItem(PLAYBOOK_FLOAT_KEY, JSON.stringify(rect));
  } catch {
    // Not kept across reloads, nothing else lost
  }
}

/**
 * Where the window opens the first time: near the top right of the area,
 * over the chart's price side rather than its toolbar on the left
 */
export function defaultPlaybookFloatRect(area: Required<Bounds>): Rect {
  const width = Math.min(DEFAULT_SIZE.width, area.width - 2 * DEFAULT_MARGIN);
  const height = Math.min(
    DEFAULT_SIZE.height,
    area.height - 2 * DEFAULT_MARGIN,
  );
  return {
    x: area.left + area.width - width - DEFAULT_MARGIN,
    y: area.top + DEFAULT_MARGIN,
    width,
    height,
  };
}
