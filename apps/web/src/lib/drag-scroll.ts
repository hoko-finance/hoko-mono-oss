import { useEffect, useState } from 'react';

/**
 * Past this many pixels a press is a drag, not a click: a hand resting on a
 * mouse jitters a pixel or two while clicking a tab or an arrow
 */
export const DRAG_SCROLL_SLOP_PX = 4;

/**
 * Mouse drag-to-scroll for a horizontal scroller.
 *
 * Why: mouse users have no horizontal scroll gesture (the wheel doesn't move
 * a horizontal track), so the arrows were their only way along the ticker
 * stats / tab bars — one page per click, and they had to aim at an arrow.
 * Grabbing the content and dragging is what they try first.
 *
 * Mouse only (`pointerType === 'mouse'`): touch and pen already scroll the
 * track natively, and taking over their pointer stream would fight that.
 *
 * A press only becomes a drag past `DRAG_SCROLL_SLOP_PX`; until then nothing
 * is captured or prevented, so clicks on tabs / buttons inside behave as
 * before. After a real drag the click that the browser fires on release is
 * swallowed (capture phase), otherwise letting go over a tab would switch to
 * it.
 *
 * `scroll-snap` is suspended while dragging: with `snap-mandatory` every
 * `scrollLeft` write would be snapped straight back to the nearest card and
 * the track wouldn't follow the hand. It's restored on release, and the
 * browser then settles on the nearest snap point.
 *
 * Returns whether a drag is in progress (for the `grabbing` cursor).
 */
export function useDragScroll(el: HTMLElement | null, enabled = true) {
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!el || !enabled) return;
    let press: {
      id: number;
      x: number;
      left: number;
      active: boolean;
      snap: string;
      select: string;
    } | null = null;
    let swallowClick = false;

    const end = () => {
      if (!press) return;
      if (press.active) {
        el.style.scrollSnapType = press.snap;
        el.style.userSelect = press.select;
        if (el.hasPointerCapture(press.id)) el.releasePointerCapture(press.id);
        setDragging(false);
      }
      press = null;
    };

    const down = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      // Nothing to scroll: leave the press entirely alone
      if (el.scrollWidth - el.clientWidth <= 1) return;
      swallowClick = false;
      press = {
        id: e.pointerId,
        x: e.clientX,
        left: el.scrollLeft,
        active: false,
        snap: el.style.scrollSnapType,
        select: el.style.userSelect,
      };
    };

    const move = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.id) return;
      // The button was released outside the window: no pointerup arrives
      if ((e.buttons & 1) === 0) return end();
      const dx = e.clientX - press.x;
      if (!press.active) {
        if (Math.abs(dx) < DRAG_SCROLL_SLOP_PX) return;
        press.active = true;
        el.setPointerCapture(press.id);
        el.style.scrollSnapType = 'none';
        el.style.userSelect = 'none';
        window.getSelection()?.removeAllRanges();
        setDragging(true);
      }
      e.preventDefault();
      el.scrollLeft = press.left - dx;
    };

    const up = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.id) return;
      swallowClick = press.active;
      end();
    };

    const click = (e: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
    };

    // Native drag of a link / image inside would hijack the gesture
    const dragstart = (e: DragEvent) => {
      if (press) e.preventDefault();
    };

    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
    el.addEventListener('click', click, true);
    el.addEventListener('dragstart', dragstart);
    return () => {
      end();
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', end);
      el.removeEventListener('lostpointercapture', end);
      el.removeEventListener('click', click, true);
      el.removeEventListener('dragstart', dragstart);
    };
  }, [el, enabled]);

  return dragging;
}

/**
 * Cursor classes for a drag-scrollable track: `grab` only while there is
 * something to scroll (a hand over a track that can't move would be a lie),
 * and only for fine pointers — touch has no cursor and pen doesn't drag
 * through this path. Buttons inside keep their own pointer cursor.
 */
export function dragScrollCursor(scrollable: boolean, dragging: boolean) {
  if (dragging) return 'cursor-grabbing **:cursor-grabbing!';
  return scrollable ? 'pointer-fine:cursor-grab' : '';
}
