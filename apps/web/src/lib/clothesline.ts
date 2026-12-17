/**
 * Geometry for the desktop auto-hide top bar ("clothesline" nav,
 * components/clothesline-nav.tsx). Pure so it can be tested without a DOM.
 *
 * The rope is a parabola from the left window edge to the right one; cards
 * hang from it on clothespins. The five nav cards sit in the middle and the
 * tool cards (notifications / theme / account / pin) at the right end. When the window is too narrow for that, everything
 * becomes one centred row of smaller cards.
 */

/** Rope height at the window edges, px from the top */
export const ROPE_EDGE_Y = 20;
/** How far the middle sags below the edges */
export const ROPE_SAG = 20;
/** Where the rope passes through a clothespin, px from the pin's top */
export const PIN_GRIP = 10;

export const NAV_CARD_W = 100;
export const NAV_GAP = 28;
export const COMPACT_CARD_W = 84;
export const COMPACT_GAP = 16;
export const TOOL_SIZE = 44;
export const TOOL_GAP = 14;
/** Room left of the window's right edge (the rope fades out there) */
export const TOOL_INSET = 48;
/** Minimum space between the nav cluster and the tool cluster */
export const CLUSTER_GAP = 32;
/** Never start a row closer than this to the left edge */
const MIN_LEFT = 16;

/** Rope y at window x (the parabola through both edges and the sag) */
export function ropeY(x: number, width: number): number {
  if (width <= 0) return ROPE_EDGE_Y;
  const u = Math.min(1, Math.max(0, x / width));
  return ROPE_EDGE_Y + 4 * ROPE_SAG * u * (1 - u);
}

/** SVG path of the same parabola, a little past both edges */
export function ropePath(width: number): string {
  // A quadratic Bézier with its control point at twice the sag passes
  // through the sag at the midpoint, and its x is linear in t, so it is the
  // same curve as ropeY
  return `M -12 ${ROPE_EDGE_Y} Q ${width / 2} ${ROPE_EDGE_Y + 2 * ROPE_SAG} ${width + 12} ${ROPE_EDGE_Y}`;
}

export interface ClotheslineLayout {
  /** Width of a nav card */
  cardW: number;
  /** Centre x of each nav card */
  navX: number[];
  /** Centre x of each tool card */
  toolX: number[];
  /** Horizontal extent of everything hanging, for the hover hit area */
  left: number;
  right: number;
}

function span(count: number, size: number, gap: number): number {
  return count <= 0 ? 0 : count * size + (count - 1) * gap;
}

function centres(left: number, count: number, size: number, gap: number) {
  return Array.from(
    { length: count },
    (_, i) => left + i * (size + gap) + size / 2,
  );
}

export function clotheslineLayout(
  width: number,
  navCount: number,
  toolCount: number,
): ClotheslineLayout {
  const toolsSpan = span(toolCount, TOOL_SIZE, TOOL_GAP);
  const toolsLeft = width - TOOL_INSET - toolsSpan;
  const navSpan = span(navCount, NAV_CARD_W, NAV_GAP);
  const navLeft = width / 2 - navSpan / 2;
  const fits =
    navLeft >= MIN_LEFT &&
    (toolCount === 0 || navLeft + navSpan + CLUSTER_GAP <= toolsLeft);
  if (fits) {
    const navX = centres(navLeft, navCount, NAV_CARD_W, NAV_GAP);
    const toolX = centres(toolsLeft, toolCount, TOOL_SIZE, TOOL_GAP);
    return {
      cardW: NAV_CARD_W,
      navX,
      toolX,
      left: navLeft,
      right: toolCount > 0 ? toolsLeft + toolsSpan : navLeft + navSpan,
    };
  }
  // Narrow window: one centred row, smaller nav cards, tools right after
  const compactSpan = span(navCount, COMPACT_CARD_W, COMPACT_GAP);
  const total = compactSpan + (toolCount > 0 ? CLUSTER_GAP + toolsSpan : 0);
  const left = Math.max(MIN_LEFT, width / 2 - total / 2);
  const navX = centres(left, navCount, COMPACT_CARD_W, COMPACT_GAP);
  const toolX = centres(
    left + compactSpan + CLUSTER_GAP,
    toolCount,
    TOOL_SIZE,
    TOOL_GAP,
  );
  return { cardW: COMPACT_CARD_W, navX, toolX, left, right: left + total };
}

/**
 * The desktop flavour: a window wide enough for the desktop top bar (the md
 * breakpoint, below which the bottom tab bar takes over), and a mouse — it
 * opens on hover.
 *
 * In a browser tab too since #1767 (the user: no more PWA-only). It used to
 * require `(display-mode: standalone)`, on the grounds that a tab already
 * has the browser's own chrome above the page; the user wants the same
 * chart-first page in the browser, where the expanded chart is just as
 * cramped under the top bar and with the lists below it. The other two
 * conditions keep their reasons (no hover on touch, phones use the bottom
 * tab bar), so a phone in a browser is still out
 */
export const DESKTOP_AUTO_HIDE_QUERIES = [
  '(min-width: 768px)',
  '(hover: hover) and (pointer: fine)',
] as const;

export function isDesktopAutoHide(
  matches: (query: string) => boolean | undefined,
): boolean {
  return DESKTOP_AUTO_HIDE_QUERIES.every((q) => matches(q) === true);
}

/**
 * An iPad, by user agent. Since iPadOS 13 Safari claims to be a Mac; only the
 * touch-point count tells the two apart. iPhones (whose landscape width can
 * pass 768) and Android tablets are not iPads.
 */
export function isIpad(userAgent: string, maxTouchPoints: number): boolean {
  return (
    /iPad/.test(userAgent) ||
    (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
  );
}

/**
 * Which flavour of the auto-hide top bar applies, if any:
 * - `desktop`: the user can unpin the bar any time; the rope opens on hover.
 * - `ipad`: an iPad (#1743), the home-screen app or — since #1767 — a Safari
 *   tab. The bar only steps aside while a page asks (the expanded perps
 *   chart); the rope opens on a tap of the handle, since a finger can't
 *   hover. Decided by device, not by pointer: with a trackpad attached an
 *   iPad is still the iPad flavour, so the layout doesn't flip when the
 *   keyboard case is clipped on.
 *
 * Neither needs the installed app any more (#1767). What stays PWA-only is
 * what only exists there: the iOS status-bar band and viewport fix for a
 * `black-translucent` home-screen app (`use-standalone-viewport.ts`,
 * `.ios-status-band`) — Safari draws its own bar above a tab.
 */
export type TopBarAutoHideMode = 'desktop' | 'ipad';

export function topBarAutoHideMode(env: {
  matches: (query: string) => boolean | undefined;
  ipad: boolean;
}): TopBarAutoHideMode | null {
  if (env.ipad) {
    return env.matches('(min-width: 768px)') === true ? 'ipad' : null;
  }
  return isDesktopAutoHide(env.matches) ? 'desktop' : null;
}
