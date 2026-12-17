import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from 'react';
import {
  type Bounds,
  type Rect,
  type ResizeDir,
  resizeCursor,
  resizeRect,
  type Size,
} from './geometry';

export interface FloatingResizeOptions {
  /** The box as shown now (already clamped), the start of a resize */
  rect: Rect;
  /** Where the moving edge must stop, in the same coordinates as `rect` */
  bounds: Bounds;
  /** The smallest the box may become */
  min: Size;
  /** A resize ended having changed the box: the box to store */
  onCommit: (rect: Rect) => void;
}

export interface FloatingResize {
  /** The box mid-resize; null when no resize is in progress */
  live: Rect | null;
  /** Props for grip `dir`: pointer handlers and its cursor */
  grip: (dir: ResizeDir) => {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
    style: CSSProperties;
  };
}

/**
 * Resizing a floating window from its four edges and four corners. Like
 * `useFloatingDrag`: pointer capture on the grip, the live box in state, the
 * store written once on release. The geometry (opposite edge fixed, the
 * minimum, the area) is `resizeRect`'s.
 */
export function useFloatingResize(o: FloatingResizeOptions): FloatingResize {
  const [live, setLive] = useState<Rect | null>(null);
  const active = useRef<{
    dir: ResizeDir;
    id: number;
    x0: number;
    y0: number;
    start: Rect;
    last: Rect;
  } | null>(null);
  const grip = (dir: ResizeDir) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      // The grips sit on the window's border: a press here must not reach
      // the window body (or the chart under it)
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      active.current = {
        dir,
        id: e.pointerId,
        x0: e.clientX,
        y0: e.clientY,
        start: o.rect,
        last: o.rect,
      };
      setLive(o.rect);
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const a = active.current;
      if (!a || a.id !== e.pointerId) return;
      a.last = resizeRect(
        a.start,
        a.dir,
        e.clientX - a.x0,
        e.clientY - a.y0,
        o.bounds,
        o.min,
      );
      setLive(a.last);
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      const a = active.current;
      if (!a || a.id !== e.pointerId) return;
      active.current = null;
      setLive(null);
      const { start, last } = a;
      if (
        last.x !== start.x ||
        last.y !== start.y ||
        last.width !== start.width ||
        last.height !== start.height
      ) {
        o.onCommit(last);
      }
    },
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => {
      const a = active.current;
      if (!a || a.id !== e.pointerId) return;
      // A cancelled gesture (the OS took the pointer) keeps what was dragged
      // so far rather than snapping back mid-air
      active.current = null;
      setLive(null);
      o.onCommit(a.last);
    },
    style: { cursor: resizeCursor(dir) },
  });
  return { live, grip };
}
