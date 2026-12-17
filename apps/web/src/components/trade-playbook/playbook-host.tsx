import { cn } from '@hoko/ui';
import { BookMarked, PanelRight, PictureInPicture2 } from 'lucide-react';
import {
  Component,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { ActionHint } from '@/components/hint';
import { MODAL_HEAD, ModalSheet } from '@/components/modal-sheet';
import { useMediaQuery } from '@/hooks/use-media-query';
import { t } from '@/i18n';
import {
  type PlaybookView,
  useTradePlaybookStore,
} from '@/stores/trade-playbook';
import { PlaybookDock } from './playbook-dock';
import {
  dockFits,
  dockMaxWidth,
  fitDockWidth,
  readPlaybookDockWidth,
  writePlaybookDockWidth,
} from './playbook-dock-width';
import { preloadPlaybookEditor } from './playbook-editor';
import { PlaybookFloat } from './playbook-float';
import {
  PlaybookPanel,
  type PlaybookPanelHandle,
  type PlaybookPanelProps,
} from './playbook-panel';

/**
 * The perps page's small-screen layout (no chart column; the chart is the
 * full-page sheet). The same breakpoint as that page's side-by-side layout:
 * the desktop host lives in the chart column, which exists exactly when
 * this doesn't match, so the two hosts are never mounted together — two
 * panels on one playbook would each run a saver and conflict with
 * themselves
 */
export const PLAYBOOK_SHEET_QUERY = '(max-width: 1023px)';

/**
 * The chart toolbar's playbook button (#2083; on the TradingView toolbar
 * too since #2084): opens and closes the panel through the store, so the
 * chart's key does the same thing. Hovering or focusing it starts fetching
 * the editor chunk, so the editor is usually there by the time the window
 * is
 */
export function PlaybookButton({ size }: { size: number }) {
  const open = useTradePlaybookStore((s) => s.open);
  const toggle = useTradePlaybookStore((s) => s.toggle);
  const label = open ? t('trade-playbook-close') : t('trade-playbook-open');
  return (
    <ActionHint text={label}>
      <button
        type='button'
        aria-label={label}
        aria-pressed={open}
        onClick={toggle}
        onPointerEnter={preloadPlaybookEditor}
        onFocus={preloadPlaybookEditor}
        className={cn('tap-area hover:text-foreground', open && 'text-primary')}
      >
        <BookMarked size={size} />
      </button>
    </ActionHint>
  );
}

/**
 * The panel on the small-screen chart page: a bottom sheet. Mounted by the
 * sheet chart's toolbar, so it lives exactly as long as the button that
 * can close it. Only below the desktop breakpoint (see
 * PLAYBOOK_SHEET_QUERY): a chart sheet left open while the window widens
 * hands over to the desktop host rather than showing a second panel
 */
export function PlaybookSheetHost() {
  const open = useTradePlaybookStore((s) => s.open);
  const setOpen = useTradePlaybookStore((s) => s.setOpen);
  const small = useMediaQuery(PLAYBOOK_SHEET_QUERY);
  /**
   * Held back until after the first commit. The playbook can already be
   * open when the chart sheet mounts (opened on a wide screen, then the
   * window narrowed): rendered in that same commit, its portal reaches
   * body before the chart sheet's own (children are placed first), and at
   * the same z-index the later one wins — the playbook would sit, open and
   * invisible, under the chart
   */
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!open || !small || !mounted) return null;
  // Not `dismissible`: a stray tap beside the sheet shouldn't end an
  // editing session (nothing is lost — closing saves — but the place in a
  // long playbook is)
  return (
    <ModalSheet
      onClose={() => setOpen(false)}
      className='h-[80svh] md:h-[70vh] md:w-160'
    >
      <div className={cn(MODAL_HEAD, 'pb-2')}>
        <h2 className='flex items-center gap-1.5 font-semibold text-sm'>
          <BookMarked size={14} aria-hidden />
          {t('trade-playbook-title')}
        </h2>
      </div>
      <PlaybookPanel className='min-h-0 flex-1 pb-[env(safe-area-inset-bottom)]' />
    </ModalSheet>
  );
}

/**
 * The desktop chart area with the playbook beside or over it (#2084). Wraps
 * the whole chart panel — basic chart (one cell or split) and TradingView
 * alike — so there's one column for the area, not one per cell.
 *
 * - `dock`: a column on the right, in the flow, the chart narrowed by it.
 *   Only when the area holds both (`dockFits`); otherwise the window, with
 *   no switch shown and the stored choice untouched, so widening the window
 *   (or expanding the chart) brings the column back.
 * - `float`: the floating window over the page.
 *
 * **Switching never remounts the panel.** React remounts a portal's whole
 * subtree when its container changes, which would drop the editor (its
 * Tiptap instance, undo history, caret, scroll). So the panel is portaled
 * once into a detached element made here, and that element is moved —
 * plain DOM, behind React's back — into whichever container shows now
 * (`PanelMount`). The move does drop the browser's focus and the scroll
 * boxes' offsets; `PanelMount` reads them before React touches the DOM
 * and puts them back after.
 */
export function PlaybookDesktopHost({
  children,
  className,
  panel,
}: {
  /** The chart panel */
  children: ReactNode;
  className?: string;
  /** Tests swap the editor and shorten the typing pause */
  panel?: Pick<PlaybookPanelProps, 'editor' | 'saveDelayMs'>;
}) {
  const open = useTradePlaybookStore((s) => s.open);
  const view = useTradePlaybookStore((s) => s.view);
  const setOpen = useTradePlaybookStore((s) => s.setOpen);
  const setView = useTradePlaybookStore((s) => s.setView);

  const frameRef = useRef<HTMLDivElement>(null);
  /** The chart area's width, column included (its own width doesn't move it) */
  const [areaWidth, setAreaWidth] = useState(0);
  // Measured before paint, so a dock remembered from last time opens as
  // the column, not as a window for one frame
  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const read = () =>
      setAreaWidth(Math.round(el.getBoundingClientRect().width));
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const canDock = dockFits(areaWidth);
  const where: PlaybookView | null = !open
    ? null
    : view === 'dock' && canDock
      ? 'dock'
      : 'float';

  const [storedWidth, setStoredWidth] = useState(readPlaybookDockWidth);
  const [node] = useState(() => {
    const el = document.createElement('div');
    // The panel's box inside either container's slot
    el.className = 'flex min-h-0 flex-1 flex-col';
    return el;
  });
  const slotRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<PlaybookPanelHandle>(null);

  /**
   * Set when the switch was pressed from the keyboard: the button pressed
   * goes away with its container, so focus moves to its counterpart in the
   * new one instead of falling to the page
   */
  const refocusToggle = useRef(false);
  const switchTo = (next: PlaybookView) => {
    // Nothing unmounts, but the issue's rule holds: a switch is a moment
    // the user expects their text to be safe
    panelRef.current?.flush();
    refocusToggle.current =
      document.activeElement instanceof HTMLElement &&
      document.activeElement.dataset.playbookViewToggle !== undefined;
    setView(next);
  };
  useEffect(() => {
    if (!where || !refocusToggle.current) return;
    refocusToggle.current = false;
    document.querySelector<HTMLElement>('[data-playbook-view-toggle]')?.focus();
  }, [where]);

  const close = () => setOpen(false);
  const toggle =
    where && canDock ? (
      <ViewToggle
        docked={where === 'dock'}
        onSwitch={() => switchTo(where === 'dock' ? 'float' : 'dock')}
      />
    ) : null;

  return (
    <>
      <div
        ref={frameRef}
        className={cn('flex h-full min-w-0 gap-3', className)}
      >
        {/* Always the first child, so the column coming and going never
            remounts the chart */}
        <div className='h-full min-w-0 flex-1'>{children}</div>
        {where === 'dock' ? (
          <PlaybookDock
            width={fitDockWidth(storedWidth, areaWidth)}
            maxWidth={dockMaxWidth(areaWidth)}
            onResize={(w) => {
              setStoredWidth(w);
              writePlaybookDockWidth(w);
            }}
            onClose={close}
            actions={toggle}
            slotRef={slotRef}
          />
        ) : null}
      </div>
      {where === 'float' ? (
        <PlaybookFloat onClose={close} actions={toggle}>
          <div ref={slotRef} className='flex min-h-0 flex-1 flex-col' />
        </PlaybookFloat>
      ) : null}
      {/* After the containers: its commit hooks run once their slot refs
          are set */}
      {open ? (
        <PanelMount
          node={node}
          slotRef={slotRef}
          onRestoreFocus={() => panelRef.current?.restoreFocus()}
        >
          <PlaybookPanel
            ref={panelRef}
            autoFocus
            className='min-h-0 flex-1'
            {...panel}
          />
        </PanelMount>
      ) : null}
    </>
  );
}

/**
 * The title bar switch: docked → pop out as a window (PictureInPicture2),
 * window → dock to the right (PanelRight)
 */
function ViewToggle({
  docked,
  onSwitch,
}: {
  docked: boolean;
  onSwitch: () => void;
}) {
  const label = docked ? t('trade-playbook-undock') : t('trade-playbook-dock');
  return (
    <ActionHint text={label}>
      <button
        type='button'
        aria-label={label}
        data-playbook-view-toggle=''
        // Not a drag of the window: the press belongs to the button
        onPointerDown={(e) => e.stopPropagation()}
        // Keep focus (and the caret) in the editor through the click, so
        // the move can put it back where it was
        onMouseDown={(e) => e.preventDefault()}
        onClick={onSwitch}
        className='tap-area rounded p-0.5 hover:bg-accent hover:text-foreground'
      >
        {docked ? <PictureInPicture2 size={14} /> : <PanelRight size={14} />}
      </button>
    </ActionHint>
  );
}

/** What moving the panel's DOM loses, read just before the move */
interface MoveSnapshot {
  /** The element that had focus, if it was inside the panel */
  active: HTMLElement | null;
  /** Scroll offsets of the panel's scroll boxes (reset by a detach) */
  scroll: [Element, number][];
}

function snapshotOf(node: HTMLElement): MoveSnapshot {
  const a = document.activeElement;
  return {
    active: a instanceof HTMLElement && node.contains(a) ? a : null,
    scroll: Array.from(
      node.querySelectorAll('.overflow-y-auto, .overflow-auto'),
    )
      .filter((el) => el.scrollTop > 0)
      .map((el) => [el, el.scrollTop]),
  };
}

/**
 * Renders the panel into the host's detached element and keeps that
 * element inside the current container's slot.
 *
 * A class for `getSnapshotBeforeUpdate`: it's the one hook that runs after
 * render but before React applies the commit's DOM changes — the last
 * moment the panel still sits, focused and scrolled, in the container
 * being removed. (A layout effect is too late: the old container is gone
 * by then and the browser has already dropped focus and scroll.) Every
 * host render passes through here, so a container change from any cause —
 * the switch, the window narrowing under the column, the chart being
 * expanded — is covered.
 */
class PanelMount extends Component<{
  node: HTMLElement;
  slotRef: RefObject<HTMLDivElement | null>;
  onRestoreFocus: () => void;
  children: ReactNode;
}> {
  private pending: MoveSnapshot | null = null;

  getSnapshotBeforeUpdate(): null {
    if (this.props.node.isConnected) {
      this.pending = snapshotOf(this.props.node);
    }
    return null;
  }

  componentDidMount(): void {
    this.place();
  }

  componentDidUpdate(): void {
    this.place();
  }

  private place(): void {
    const { node, slotRef, onRestoreFocus } = this.props;
    const slot = slotRef.current;
    const snap = this.pending;
    this.pending = null;
    if (!slot || node.parentNode === slot) return;
    slot.appendChild(node);
    if (!snap) return;
    for (const [el, top] of snap.scroll) el.scrollTop = top;
    const { active } = snap;
    if (!active) return;
    if (active.isContentEditable) {
      // The editor: ProseMirror restores its own selection
      onRestoreFocus();
    } else if (active.isConnected) {
      active.focus({ preventScroll: true });
    }
  }

  render(): ReactNode {
    return createPortal(this.props.children, this.props.node);
  }
}
