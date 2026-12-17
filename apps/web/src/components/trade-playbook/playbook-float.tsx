import { cn } from '@hoko/ui';
import { BookMarked, GripVertical, X } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActionHint } from '@/components/hint';
import { t } from '@/i18n';
import {
  clampFloatRect,
  RESIZE_DIRS,
  type Rect,
  type ResizeDir,
} from '@/lib/floating/geometry';
import { useFloatingDrag } from '@/lib/floating/use-floating-drag';
import { useFloatingResize } from '@/lib/floating/use-floating-resize';
import { floatViewportBounds } from '@/lib/floating/viewport';
import {
  defaultPlaybookFloatRect,
  PLAYBOOK_FLOAT_MIN,
  readPlaybookFloatRect,
  writePlaybookFloatRect,
} from './playbook-float-rect';

/**
 * Where each grip sits: a thin strip along each edge, a square on each
 * corner, half outside the border so the window's content keeps its full
 * area. Corners come after edges in RESIZE_DIRS, so they're on top where
 * they overlap
 */
const GRIP_CLASS: Record<ResizeDir, string> = {
  n: '-top-1 inset-x-2 h-2',
  s: '-bottom-1 inset-x-2 h-2',
  e: '-right-1 inset-y-2 w-2',
  w: '-left-1 inset-y-2 w-2',
  ne: '-top-1 -right-1 size-3',
  nw: '-top-1 -left-1 size-3',
  se: '-bottom-1 -right-1 size-3',
  sw: '-bottom-1 -left-1 size-3',
};

/**
 * The desktop container of the trade playbook (#2083): a window floating
 * over the page, dragged by its title bar and resized from any edge or
 * corner, its box kept per device. It doesn't belong to the chart — the
 * coordinates are the viewport's, so it stays put while the chart changes
 * layout under it.
 *
 * Portaled to body at `z-30`, with the chart's quick-order popover: above
 * the chart canvas, below the app's dialogs and Radix layers (z-50) and
 * Vela's own menus, so a menu opened from the chart is never hidden behind
 * it. Pointer, wheel and context-menu events stop at the window (React
 * synthetic stop, for the reason given on QuickTradeOverlay), and it covers
 * only its own box: the chart around it stays live.
 */
export function PlaybookFloat({
  onClose,
  actions,
  children,
}: {
  onClose: () => void;
  /**
   * Title bar buttons before the close (#2084: the switch to the docked
   * column). Each must stop its own pointerdown, as the close button does,
   * or a press on it starts a drag of the window
   */
  actions?: ReactNode;
  /** The panel (PlaybookPanel), or the slot it's moved into */
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [stored, setStored] = useState<Rect | null>(readPlaybookFloatRect);
  const area = floatViewportBounds();
  /**
   * The box for this viewport: the stored one (or the default) fitted —
   * a stored size under the minimum, or larger than this window, is pulled
   * back rather than trusted
   */
  const fitted = clampFloatRect(
    stored ?? defaultPlaybookFloatRect(area),
    area,
    PLAYBOOK_FLOAT_MIN,
  );
  const size = { width: fitted.width, height: fitted.height };
  const commit = (rect: Rect) => {
    setStored(rect);
    writePlaybookFloatRect(rect);
  };
  const drag = useFloatingDrag({
    elRef: rootRef,
    stored: { x: fitted.x, y: fitted.y },
    fallback: () => ({ x: fitted.x, y: fitted.y }),
    size,
    onCommit: (pos) => commit({ ...pos, ...size }),
  });
  const shown: Rect = { ...drag.pos, ...size };
  const resize = useFloatingResize({
    rect: shown,
    bounds: drag.bounds,
    min: PLAYBOOK_FLOAT_MIN,
    onCommit: commit,
  });
  const box = resize.live ?? shown;

  return createPortal(
    <div
      ref={rootRef}
      role='dialog'
      aria-label={t('trade-playbook-title')}
      data-playbook-float=''
      onPointerDown={stopBubble}
      onWheel={stopBubble}
      onContextMenu={stopBubble}
      className={cn(
        'fixed z-30 flex flex-col rounded-md border border-input bg-card shadow-lg',
        // While a grip or the title bar holds the pointer, text under it
        // mustn't get selected
        (drag.dragging || resize.live) && 'select-none',
      )}
      style={{
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height,
      }}
    >
      <div
        {...drag.handle}
        className='flex shrink-0 cursor-grab touch-none select-none items-center gap-1.5 border-border border-b px-2 py-1.5 text-muted-foreground active:cursor-grabbing'
      >
        <ActionHint text={t('trade-playbook-drag')}>
          <span aria-hidden className='text-faint'>
            <GripVertical size={12} />
          </span>
        </ActionHint>
        <BookMarked size={12} aria-hidden />
        <span className='min-w-0 flex-1 truncate text-foreground text-xs'>
          {t('trade-playbook-title')}
        </span>
        {actions}
        <ActionHint text={t('trade-playbook-close')}>
          <button
            type='button'
            aria-label={t('trade-playbook-close')}
            // Not a drag: the press belongs to the button
            onPointerDown={stopBubble}
            onClick={onClose}
            className='tap-area rounded p-0.5 hover:bg-accent hover:text-foreground'
          >
            <X size={14} />
          </button>
        </ActionHint>
      </div>
      {children}
      {RESIZE_DIRS.map((dir) => (
        <div
          key={dir}
          aria-hidden
          data-resize={dir}
          {...resize.grip(dir)}
          className={cn('absolute z-10 touch-none', GRIP_CLASS[dir])}
        />
      ))}
    </div>,
    document.body,
  );
}

function stopBubble(e: { stopPropagation(): void }) {
  e.stopPropagation();
}
