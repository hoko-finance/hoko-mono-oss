import type { Bounds } from './geometry';

/**
 * Top edge of the area a floating window may occupy: the bottom edge of the
 * App top bar (sticky) — dragged under the top bar a window couldn't be
 * grabbed back. Without a top bar (tests, other shells) it's the viewport
 * top
 */
export function appHeaderBottom(): number {
  const header = document.querySelector('[data-app-header]');
  return Math.max(0, Math.round(header?.getBoundingClientRect().bottom ?? 0));
}

/**
 * Bottom edge of that area: the top of the desktop status bar (fixed,
 * #1852) — dropped behind it the bar would cover the window's buttons.
 * Hidden bar (small screens, display:none → zero rect) or none at all: the
 * viewport bottom
 */
export function appStatusBarTop(): number {
  const rect = document
    .querySelector('[data-app-statusbar]')
    ?.getBoundingClientRect();
  return rect && rect.height > 0 ? Math.round(rect.top) : window.innerHeight;
}

/**
 * The whole visible area between the top bar and the status bar, in
 * viewport coordinates. Width is `clientWidth` (excludes a page scrollbar,
 * which a window parked against the right edge would otherwise sit under)
 */
export function floatViewportBounds(): Required<Bounds> {
  const top = appHeaderBottom();
  return {
    left: 0,
    top,
    width: document.documentElement.clientWidth || window.innerWidth,
    height: Math.max(0, appStatusBarTop() - top),
  };
}
