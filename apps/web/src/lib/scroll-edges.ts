import { useCallback, useEffect, useState } from 'react';
import { dragScrollCursor, useDragScroll } from './drag-scroll';

/**
 * "Is there more content at either end" + paging for a horizontal scroll
 * container.
 *
 * The page has two horizontal scrollers with different looks but identical
 * checks: the stats strip on the market page (StatStrip, fading arrows at both
 * ends) and the orders/positions table in the perp panel (ScrollXHints, one
 * round arrow left of the actions column). The check layer is factored out
 * here; each side only writes its own styling.
 *
 * Uses a callback ref (`setEl`) rather than `useRef`: assigning a ref object
 * doesn't trigger a re-render, so when the node changes (switching tabs
 * replaces the whole table) listeners stay on the old node; a callback ref
 * re-runs the effect on the new node.
 *
 * `drag`: mouse users can also grab the track and drag it (see
 * useDragScroll); `dragClass` carries the grab / grabbing cursor and goes on
 * the scroll container. Off for the order tables — dragging there would
 * steal text selection of order ids and prices.
 */
export function useScrollEdges({ drag = false }: { drag?: boolean } = {}) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [edge, setEdge] = useState({ left: false, right: false });

  useEffect(() => {
    if (!el) return;
    const sync = () => {
      // 1px tolerance: under zoom, scrollLeft and scrollWidth−clientWidth
      // differ by a fraction of a pixel, and a strict comparison would keep the
      // arrow visible forever after scrolling to the end
      const max = el.scrollWidth - el.clientWidth;
      setEdge({ left: el.scrollLeft > 1, right: el.scrollLeft < max - 1 });
    };
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    // Observe both container and content: the container width stays the same
    // while content widens (a stat value going from '—' to "64.3亿", the table
    // loading more rows); observing only the container leaves the arrows stale
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => {
      el.removeEventListener('scroll', sync);
      ro.disconnect();
    };
  }, [el]);

  /**
   * One page = 80% of the viewport width: one column of overlap so the eye can
   * pick up which column it just saw
   */
  const page = useCallback(
    (dir: 1 | -1) =>
      el?.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: 'smooth' }),
    [el],
  );

  const dragging = useDragScroll(el, drag);
  const dragClass = drag
    ? dragScrollCursor(edge.left || edge.right, dragging)
    : '';

  return { setEl, edge, page, dragClass };
}
