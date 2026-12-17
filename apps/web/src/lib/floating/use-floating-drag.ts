import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { type Bounds, clampFloatPos, type Pos, type Size } from './geometry';
import { floatViewportBounds } from './viewport';

/**
 * Below this many pixels of travel a press on the handle is a click, not a
 * drag: a press and release without movement doesn't write the stored
 * position (for the quick-order popover each write is one account sync)
 */
const DRAG_SLOP = 3;

export interface FloatingDragOptions {
  /**
   * The floating element. Its offset size is what gets clamped, unless
   * `size` is given; until it's mounted the wanted position is used as is
   */
  elRef: RefObject<HTMLElement | null>;
  /**
   * The element whose top-left is the coordinate origin, read on every
   * render (the quick-order popover stores positions relative to the chart
   * container, so it follows the chart as the page scrolls). Omitted: the
   * viewport is the origin
   */
  anchor?: () => HTMLElement | null | undefined;
  /** The committed position; null = never dragged, `fallback` decides */
  stored: Pos | null;
  /** Where a never-dragged window goes, in the same coordinates */
  fallback: (anchor: HTMLElement | null | undefined) => Pos;
  /**
   * A drag ended having moved: the clamped position to store. Called once
   * per drag (on release), never per frame
   */
  onCommit: (pos: Pos) => void;
  /** The window's size when the caller already knows it (a resizable one) */
  size?: Size;
}

export interface FloatingDrag {
  /** Where the window is now, clamped, in the origin's coordinates */
  pos: Pos;
  /** The origin's top-left in the viewport: add it to `pos` for `fixed` */
  origin: Pos;
  /**
   * The draggable area in the origin's coordinates: the viewport between the
   * top bar and the status bar
   */
  bounds: Required<Bounds>;
  /** A drag is in progress */
  dragging: boolean;
  /** Spread onto the drag handle */
  handle: {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
  };
  /**
   * Re-measure and re-clamp on the next render: for size changes the hook
   * can't see (the quick-order popover collapsing to its icon)
   */
  relayout: () => void;
}

/**
 * Dragging a `position: fixed` window by a handle (shared by the quick-order
 * popover and the trade playbook window): pointer capture, a few pixels of
 * slop before it counts, the position clamped into the visible area on
 * every render (so a window resize, a chart expand or a page scroll pulls
 * it back), and the store written only on release — one drag is dozens of
 * frames.
 *
 * The clamped value is what's committed: storing an out-of-bounds number
 * would make the window actually appear there next time in a larger window.
 */
export function useFloatingDrag(o: FloatingDragOptions): FloatingDrag {
  /**
   * Position while dragging (only written to the store on release: one drag
   * is dozens of writes, no need)
   */
  const [dragPos, setDragPos] = useState<Pos | null>(null);
  /**
   * When the anchor's size / position or the window changes (window resize,
   * chart expand, page scroll), recompute and clamp — this only triggers a
   * re-render. Fixed positioning doesn't move with page scroll, so
   * recomputing on scroll keeps up with an anchor (capture phase: the thing
   * scrolling may be an inner container)
   */
  const [, relayout] = useReducer((n: number) => n + 1, 0);
  const anchorRef = useRef(o.anchor);
  anchorRef.current = o.anchor;
  useLayoutEffect(() => {
    const box = anchorRef.current?.();
    const ro = box ? new ResizeObserver(relayout) : null;
    if (box) ro?.observe(box);
    window.addEventListener('resize', relayout);
    window.addEventListener('scroll', relayout, {
      capture: true,
      passive: true,
    });
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', relayout);
      window.removeEventListener('scroll', relayout, { capture: true });
    };
  }, []);

  const box = o.anchor?.();
  const boxRect = box?.getBoundingClientRect();
  const origin = { x: boxRect?.left ?? 0, y: boxRect?.top ?? 0 };
  const view = floatViewportBounds();
  const bounds: Required<Bounds> = {
    left: view.left - origin.x,
    top: view.top - origin.y,
    width: view.width,
    height: view.height,
  };
  const el = o.elRef.current;
  const size =
    o.size ?? (el ? { width: el.offsetWidth, height: el.offsetHeight } : null);
  const want = dragPos ?? o.stored ?? o.fallback(box);
  // Not measurable yet (not mounted, or the anchor is gone): as wanted;
  // the layout effect's first relayout clamps it
  const pos =
    !size || (o.anchor && !box) ? want : clampFloatPos(want, bounds, size);

  const drag = useRef<{
    dx: number;
    dy: number;
    id: number;
    x0: number;
    y0: number;
    moved: boolean;
  } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = {
      dx: e.clientX - pos.x,
      dy: e.clientY - pos.y,
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      moved: false,
    };
    setDragPos(pos);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (Math.abs(e.clientX - d.x0) + Math.abs(e.clientY - d.y0) > DRAG_SLOP) {
      d.moved = true;
    }
    setDragPos({ x: e.clientX - d.dx, y: e.clientY - d.dy });
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    setDragPos(null);
    if (!d.moved) return;
    o.onCommit(pos);
  };
  return {
    pos,
    origin,
    bounds,
    dragging: dragPos !== null,
    handle: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
    },
    relayout,
  };
}
