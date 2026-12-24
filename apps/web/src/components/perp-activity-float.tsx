import { cn } from '@hoko/ui';
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useRef,
  useState,
} from 'react';
import { t } from '@/i18n';
import {
  readActivityHeight,
  writeActivityHeight,
} from '@/lib/chart-view-state';
import { DOCK_MIN_HEIGHT, useActivityDock } from '@/lib/vela/activity-dock';

/** One arrow key press on the resize grip */
const KEY_STEP = 16;

/**
 * The perps page's orders / positions list, in the page's flow or floating
 * over the expanded chart (where: lib/vela/activity-dock.ts). One element
 * for both, only its styles change, so the list inside is never remounted.
 *
 * The top edge is a grip for the height (pointer, or arrow keys on it),
 * remembered on this device. The height being dragged lives here and not in
 * the page: `children` keeps its identity, so a drag re-renders neither the
 * chart nor the list.
 */
export function PerpActivityFloat({
  stage,
  frame,
  className,
  children,
}: {
  /** Float over this chart area; null = in the flow */
  stage: HTMLElement | null;
  /** The positioned ancestor of this element */
  frame: HTMLElement | null;
  /** In the flow only */
  className: string;
  children: ReactNode;
}) {
  const [height, setHeight] = useState(readActivityHeight);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ y: number; h: number } | null>(null);
  const dock = useActivityDock(stage, frame, height);

  const clamp = (h: number) =>
    dock
      ? Math.round(
          Math.min(
            Math.max(h, Math.min(DOCK_MIN_HEIGHT, dock.maxHeight)),
            dock.maxHeight,
          ),
        )
      : h;

  const onGripDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !dock) return;
    e.preventDefault();
    // Captured: the pointer crosses the chart, which would take the moves
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, h: dock.height };
    setDragging(true);
  };
  const onGripMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    // Anchored at the bottom: moving the pointer up makes it taller
    if (d) setHeight(clamp(d.h + d.y - e.clientY));
  };
  const onGripUp = () => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    if (height !== null) writeActivityHeight(height);
  };
  const onGripKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!dock) return;
    const keyed: Record<string, number> = {
      ArrowUp: dock.height + KEY_STEP,
      ArrowDown: dock.height - KEY_STEP,
      Home: DOCK_MIN_HEIGHT,
      End: dock.maxHeight,
    };
    const next = keyed[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const h = clamp(next);
    setHeight(h);
    writeActivityHeight(h);
  };

  return (
    // z-20: above the chart's own layers, below menus and the quick trade
    // window
    <div
      style={
        dock
          ? {
              left: dock.left,
              top: dock.top,
              width: dock.width,
              height: dock.height,
            }
          : undefined
      }
      className={
        dock ? cn('absolute z-20', dragging && 'select-none') : className
      }
    >
      {children}
      {dock ? (
        // biome-ignore lint/a11y/useSemanticElements: an <hr> can't hold the pointer and key handlers of a draggable splitter; a focusable separator is the ARIA window splitter pattern
        <div
          role='separator'
          aria-orientation='horizontal'
          aria-label={t('perp-chart-resize-activity')}
          aria-valuemin={Math.min(DOCK_MIN_HEIGHT, dock.maxHeight)}
          aria-valuemax={dock.maxHeight}
          aria-valuenow={dock.height}
          tabIndex={0}
          onPointerDown={onGripDown}
          onPointerMove={onGripMove}
          onPointerUp={onGripUp}
          onPointerCancel={onGripUp}
          onKeyDown={onGripKey}
          className='group absolute inset-x-0 -top-1.5 flex h-3 cursor-row-resize touch-none items-center justify-center outline-none'
        >
          <span
            className={cn(
              'h-1 w-10 rounded-full bg-muted-foreground/60 transition-colors group-hover:bg-primary group-focus-visible:bg-primary',
              dragging && 'bg-primary',
            )}
          />
        </div>
      ) : null}
    </div>
  );
}
