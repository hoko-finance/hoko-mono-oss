import { cn } from '@hoko/ui';
import { BookMarked, X } from 'lucide-react';
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useRef,
  useState,
} from 'react';
import { ActionHint } from '@/components/hint';
import { t } from '@/i18n';
import { PLAYBOOK_DOCK_MIN } from './playbook-dock-width';

/** One arrow key press on the resize grip */
const KEY_STEP = 16;

/**
 * The docked container of the trade playbook (#2084): a column on the right
 * of the chart area, in the page's flow, so the chart gives it the room
 * instead of being covered. Its left edge is a grip that drags the width
 * (or arrow keys on it); the width is the host's to store.
 *
 * The card is absolutely positioned inside the column: the column's height
 * is the chart's (the row's, when the chart isn't expanded), and the panel's
 * content — a long list, a long playbook — must scroll inside it rather
 * than grow the row under the order panel and book.
 */
export function PlaybookDock({
  width,
  maxWidth,
  onResize,
  onClose,
  actions,
  slotRef,
}: {
  /** Already fitted to the area (`fitDockWidth`) */
  width: number;
  /** The most the area allows now (the chart keeps its minimum) */
  maxWidth: number;
  /** A finished drag / key press: the new width, to store */
  onResize: (width: number) => void;
  onClose: () => void;
  /** Title bar buttons before the close (the switch to the window) */
  actions?: ReactNode;
  /** Where the host moves the panel's DOM in */
  slotRef: Ref<HTMLDivElement>;
}) {
  /** The width while the grip is held; stored only on release */
  const [live, setLive] = useState<number | null>(null);
  const drag = useRef<{ x: number; w: number } | null>(null);
  const shown = live ?? width;
  const clamp = (w: number) =>
    Math.round(Math.min(Math.max(w, PLAYBOOK_DOCK_MIN), maxWidth));
  // The column grows leftward: moving the pointer left widens it
  const widthAt = (clientX: number) => {
    const d = drag.current;
    return d ? clamp(d.w + d.x - clientX) : shown;
  };

  const onGripDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // No text selection, no focus moving out of the editor
    e.preventDefault();
    // Captured: the pointer crosses the chart (and TradingView's iframe,
    // which would swallow the moves) while the column follows it
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, w: shown };
    setLive(shown);
  };
  const onGripMove = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current) setLive(widthAt(e.clientX));
  };
  const onGripUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const w = widthAt(e.clientX);
    drag.current = null;
    setLive(null);
    if (w !== width) onResize(w);
  };
  const onGripKey = (e: KeyboardEvent<HTMLDivElement>) => {
    // The column grows leftward, so ← widens it
    const keyed: Record<string, number> = {
      ArrowLeft: shown + KEY_STEP,
      ArrowRight: shown - KEY_STEP,
      Home: PLAYBOOK_DOCK_MIN,
      End: maxWidth,
    };
    const next = keyed[e.key] ?? null;
    if (next === null) return;
    e.preventDefault();
    const w = clamp(next);
    if (w !== width) onResize(w);
  };

  return (
    <div
      data-playbook-dock=''
      className={cn('relative shrink-0', live !== null && 'select-none')}
      style={{ width: shown }}
    >
      <section
        aria-label={t('trade-playbook-title')}
        className='absolute inset-0 flex flex-col overflow-hidden rounded-lg border border-input bg-card'
      >
        <div className='flex shrink-0 items-center gap-1.5 border-border border-b px-2 py-1.5 text-muted-foreground'>
          <BookMarked size={12} aria-hidden />
          <span className='min-w-0 flex-1 truncate text-foreground text-xs'>
            {t('trade-playbook-title')}
          </span>
          {actions}
          <ActionHint text={t('trade-playbook-close')}>
            <button
              type='button'
              aria-label={t('trade-playbook-close')}
              onClick={onClose}
              className='tap-area rounded p-0.5 hover:bg-accent hover:text-foreground'
            >
              <X size={14} />
            </button>
          </ActionHint>
        </div>
        <div ref={slotRef} className='flex min-h-0 flex-1 flex-col' />
      </section>
      {/* In the gap left of the card, so it never covers the chart */}
      <ActionHint text={t('trade-playbook-dock-resize')} side='left'>
        {/* biome-ignore lint/a11y/useSemanticElements: an <hr> can't hold the pointer and key handlers of a draggable splitter; a focusable separator is the ARIA window splitter pattern */}
        <div
          role='separator'
          aria-orientation='vertical'
          aria-label={t('trade-playbook-dock-resize')}
          aria-valuemin={PLAYBOOK_DOCK_MIN}
          aria-valuemax={maxWidth}
          aria-valuenow={shown}
          tabIndex={0}
          onPointerDown={onGripDown}
          onPointerMove={onGripMove}
          onPointerUp={onGripUp}
          onPointerCancel={onGripUp}
          onKeyDown={onGripKey}
          className='group absolute inset-y-0 -left-3 z-10 flex w-3 cursor-col-resize touch-none justify-center outline-none'
        >
          <span
            className={cn(
              'h-full w-0.5 rounded-full transition-colors group-hover:bg-primary/50 group-focus-visible:bg-primary',
              live !== null && 'bg-primary',
            )}
          />
        </div>
      </ActionHint>
    </div>
  );
}
