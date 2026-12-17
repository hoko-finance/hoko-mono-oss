import { ArrowUp } from 'lucide-react';
import { useEffect, useState } from 'react';
import { t } from '@/i18n';

/**
 * Floating "回到顶部" (Back to top) button (mounted on all three pages: option
 * novice/pro and perps).
 *
 * All three are long pages that **don't fit on one screen**: the order panel
 * and chart on top, then the open orders/positions table below; by the time
 * you've paged to the history tabs you're several screens from the top — and
 * the top is where you switch contracts, change direction and place the next
 * order. Without this button the only way back is scrolling all the way up.
 *
 * Anchored bottom-right: on small screens it sits above the bottom tab bar
 * **and also clears the option panel's sticky pill** (which sits at
 * `--tabbar-h + 0.625rem`, see option-activity-panel), so the two are stacked
 * vertically without overlapping; wide screens have no tab bar and fall back to
 * the usual `bottom-6`. `z-30` is below the pill (z-40) and the dialog overlay
 * (z-50) — it's the least important floating layer on this screen, anything
 * may cover it.
 *
 * **Small screens show it only while the user is scrolling back up** (#1931):
 * the position / order cards are full width with a full-width button row at
 * the bottom, so a button parked in the corner sat on some card's "市价全平"
 * (Market close all) at almost every scroll position — a near miss on the way
 * back up lands on a close. No corner is free of card buttons, so instead the
 * button gets out of the way whenever the page is at rest, which is exactly
 * when the user is aiming at a card button. Scrolling up (the "take me back
 * up" gesture) brings it out; scrolling down hides it at once, and it hides
 * `IDLE_HIDE_MS` after the scrolling stops. Wide screens keep it up the whole
 * time: their tables keep the actions in a column away from the corner, and a
 * mouse doesn't miss by a finger's width.
 */

/**
 * Show the button only after scrolling this far: appearing within the first
 * screen it would obstruct more than it saves
 */
const SHOW_AFTER_PX = 400;

/**
 * Small screens: how long the button lingers after the upward scroll stops.
 * Long enough to reach it with a thumb after a flick, short enough that it's
 * gone by the time the user starts on the card they stopped at
 */
export const IDLE_HIDE_MS = 2000;

/** Same breakpoint as the `md:` classes on the button */
const WIDE_QUERY = '(min-width: 768px)';

/**
 * Whether the button shows right after a scroll event (`shown` = before it).
 * Pure so the rule is pinned in a test: the preview browser doesn't dispatch
 * scroll events by itself, so this can't be watched there (apps/web
 * AGENTS.md).
 *
 * An event that didn't move the page keeps the state as it was: browsers do
 * fire those (verified: a programmatic scroll is followed by one more scroll
 * event at the same position), and reading "no movement" as "at rest → hide"
 * took the button away the instant it appeared. Coming to rest is the idle
 * timer's job, not this function's.
 */
export function scrollTopShown(args: {
  wide: boolean;
  y: number;
  lastY: number;
  shown: boolean;
}): boolean {
  if (args.y <= SHOW_AFTER_PX) return false;
  if (args.wide) return true;
  if (args.y === args.lastY) return args.shown;
  return args.y < args.lastY;
}

/**
 * Scroll directly, then a fallback jump: smooth scrolling **doesn't scroll at
 * all** in headless/reduced-motion environments (same as the
 * scrollToOptionActivity comment; verified in practice), so if it's still
 * midway a bit later, set scrollTop to zero directly.
 */
function scrollToTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => {
    if (window.scrollY > 0) window.scrollTo(0, 0);
  }, 600);
}

export function ScrollTopButton() {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const wide = window.matchMedia(WIDE_QUERY);
    let lastY = window.scrollY;
    let current = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const set = (next: boolean) => {
      current = next;
      setShown(next);
    };
    const onScroll = () => {
      const y = window.scrollY;
      const moved = y !== lastY;
      const next = scrollTopShown({
        wide: wide.matches,
        y,
        lastY,
        shown: current,
      });
      lastY = y;
      // A no-movement event neither shows nor restarts the idle countdown
      if (!moved && next === current) return;
      clearTimeout(idle);
      set(next);
      if (next && !wide.matches) {
        idle = setTimeout(() => set(false), IDLE_HIDE_MS);
      }
    };
    // Crossing the breakpoint (rotating a tablet, resizing) switches the
    // rule; on the way to small it starts hidden, like a fresh mount
    const onBreakpoint = () => {
      clearTimeout(idle);
      set(wide.matches && window.scrollY > SHOW_AFTER_PX);
    };
    // Compute once up front: when arriving from another page with a scroll
    // position, there's no first scroll event to wait for (small screens stay
    // hidden until the user scrolls up)
    onBreakpoint();
    window.addEventListener('scroll', onScroll, { passive: true });
    wide.addEventListener('change', onBreakpoint);
    return () => {
      clearTimeout(idle);
      window.removeEventListener('scroll', onScroll);
      wide.removeEventListener('change', onBreakpoint);
    };
  }, []);

  if (!shown) return null;

  return (
    <button
      type='button'
      onClick={scrollToTop}
      aria-label={t('shell-back-top')}
      className='fixed right-4 bottom-[calc(var(--tabbar-h)+3.25rem)] z-30 flex size-11 items-center justify-center rounded-full border border-input bg-card/95 text-muted-foreground shadow-lg backdrop-blur hover:text-foreground md:right-6 md:bottom-[calc(var(--statusbar-h)+1.5rem)] md:size-10'
    >
      <ArrowUp className='size-4' aria-hidden='true' />
    </button>
  );
}
