import { cn } from '@hoko/ui';
import { X } from 'lucide-react';
import {
  type CSSProperties,
  createContext,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
} from 'react';
import { createPortal } from 'react-dom';
import { t } from '@/i18n';

/**
 * Content class names for "whole-body scroll" dialogs. **Top padding is not
 * optional**: on small screens the grab bar at the top pushes content down
 * (mt-3.5 + mb-1); wide screens don't have it, and the ✕ is absolutely
 * positioned and takes no space — if a caller writes only `pb-4`, the title
 * sits flush against the card's top border, level with the ✕ (that's how it
 * used to be: the per-lot management dialog got its own `mt-4` patch while
 * the other dialogs stayed flush). So the string is kept here in the shell,
 * making new dialogs right by default.
 *
 * "Fixed header/footer" dialogs have their own header bar (`border-b` +
 * `py-3.5`) and don't use this.
 */
export const MODAL_BODY =
  'overflow-y-auto px-4 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))] md:px-5 md:pt-4 md:pb-4';

/**
 * Three-part class names for "fixed header/footer, scrolling middle"
 * dialogs. Horizontal padding is identical to `MODAL_BODY` — when a dialog
 * switches to this layout, its content shouldn't shift sideways.
 *
 * When to use this instead of `MODAL_BODY`: when body length is **driven by
 * data** (a list of strategies, a list of orders). With whole-window scroll,
 * enough content pushes the bottom "取消 / 确认" (Cancel / Confirm) row out
 * of the viewport and users must scroll to the bottom to see the button
 * they need; the instrument and tabs at the top scroll away too, and
 * halfway down they no longer know which tab they're in.
 *
 * The shell (ModalSheet's panel) is itself `flex flex-col max-h-[88svh]`,
 * so the middle part's `min-h-0 flex-1` stays inert until content fills it
 * and then takes over scrolling — no need to give the panel a fixed height.
 */
export const MODAL_HEAD = 'shrink-0 px-4 pt-1 md:px-5 md:pt-4';
export const MODAL_SCROLL =
  'min-h-0 flex-1 overflow-y-auto px-4 scrollbar-styled md:px-5';
export const MODAL_FOOT =
  'shrink-0 border-t border-input px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-5';

/**
 * Right edges that line up across head, scrolling middle and foot (#1830).
 * On mouse devices the site-wide scrollbar is a permanent thin bar that
 * takes width (index.css, `pointer: fine`), so a scrolling middle's content
 * ends a bar's width left of the head's search box / tab row and the foot's
 * button — the shortcuts list looked a notch narrower than its search box.
 * Add `MODAL_GUTTER_SCROLL` to the middle and `MODAL_GUTTER` to the parts
 * around it: each reserves one gutter of the same (styled, thin) width,
 * whether or not the list overflows right now, so nothing shifts when a
 * search shortens it. `overflow-hidden` is what lets a non-scrolling part
 * have a gutter at all. Touch scrollbars are overlays: the gutter is 0 and
 * nothing changes there. Opt-in rather than baked into MODAL_*: every other
 * dialog would gain a permanent strip on the right
 */
export const MODAL_GUTTER =
  'overflow-hidden [scrollbar-gutter:stable] scrollbar-styled';
export const MODAL_GUTTER_SCROLL = '[scrollbar-gutter:stable]';

/** Open sheets holding the body scroll lock, and the value to put back */
let scrollLocks = 0;
let unlockedOverflow = '';

/**
 * Lock body scroll; returns the release. Counted, not "remember the previous
 * value and put it back": sheets nest (the TP/SL editor opens its "将要做的变更"
 * (Changes to make) confirm inside itself), and when the request succeeds
 * both unmount together — React runs the outer one's cleanup first, so the
 * inner one, which had remembered the outer one's `hidden`, put `hidden` back
 * last and the whole page stayed unscrollable with no dialog open
 * (2026-10-25). Only the first lock reads the value, only the last release
 * writes it back, in whatever order they close
 */
export function lockBodyScroll(): () => void {
  const body = document.body;
  if (scrollLocks++ === 0) {
    unlockedOverflow = body.style.overflow;
    body.style.overflow = 'hidden';
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--scrollLocks === 0) body.style.overflow = unlockedOverflow;
  };
}

/**
 * Open sheets, oldest first: Esc on a `dismissible` sheet only closes it when
 * it is the top one — a form opened over a menu must not lose the menu (or
 * itself) underneath on one key
 */
const openSheets: object[] = [];

/**
 * A Radix layer opened from inside a sheet — a Select's list, a Popover, an
 * AlertDialog — is portaled to body, outside the panel, and owns Esc and the
 * next press outside it. Our window-capture Esc runs before Radix sees the
 * key, so without this an Esc meant to close a Select in a dismissible sheet
 * closed the whole sheet with it (#1817, the trade settings dialog)
 */
function radixLayerOpen(): boolean {
  return (
    document.querySelector(
      '[data-radix-popper-content-wrapper], [role="alertdialog"]',
    ) !== null
  );
}

/**
 * Where nested sheets portal to, instead of body: the small-screen chart
 * page's fake landscape (#628) rotates its panel -90° with CSS, and a sheet
 * portaled to body is laid out against the unrotated viewport — it shows up
 * sideways to a user holding the phone turned. Portaled into the rotated
 * panel, its `fixed inset-0` is contained by the panel (a transformed
 * ancestor is the containing block of `fixed`), so it rotates with it.
 * Provided only while fake rotation is on; null everywhere else = body.
 */
export const ModalSheetHost = createContext<HTMLElement | null>(null);

/**
 * App-wide dialog/Sheet shell: a bottom-up Sheet on small screens, a
 * centered dialog on wide screens.
 *
 * The backdrop is **not click-to-close by default**: behind these dialogs is
 * usually a form the user just filled or an ack not yet read; closing by
 * mis-tap costs far more than the convenience of "tap blank space to
 * close". The exits are the top-right ✕ and the bottom buttons. While a
 * request is in progress (closable=false) even ✕ is disabled, so users
 * don't think the action was canceled. Pure action menus with nothing typed
 * in them (the chart's tap-label menus) opt in with `dismissible`: tapping
 * outside or Esc closes them (2026-11-13, user request).
 *
 * The shell handles only positioning / backdrop / animation / scroll lock
 * and ✕; inner padding and scroll areas are left to callers: some dialogs
 * scroll as a whole, some need "fixed header/footer, scrolling middle".
 *
 * **Always portaled to body**, never rendered in place. `fixed inset-0`
 * only solves "where it's drawn", not "what it inherits from": in the DOM
 * the dialog is still a child of the call site, so
 *   · a dialog opened from a table cell inherits `text-right` /
 *     `text-[11px]` — "逐笔管理止盈止损" (Per-lot TP/SL management) came out
 *     entirely right-aligned with the title running into the ✕;
 *   · if any ancestor has `transform`/`filter`/`contain`, the containing
 *     block of `fixed` becomes that ancestor, pinning the dialog inside half
 *     a cell;
 *   · an ancestor's `overflow: hidden` and stacking context can also clip it
 *     or push it under the backdrop.
 * None of this should be dodged by each caller — wherever a dialog opens
 * from, it must look the same.
 */
export function ModalSheet({
  onClose,
  closable = true,
  /**
   * Class names appended to the panel, usually to set the wide-screen width
   * (e.g. md:w-105)
   */
  className = '',
  /**
   * Don't draw the grab bar and top-right ✕: for "full-page" Sheets (the
   * small-screen perp chart page, #609), which have their own back button
   * and bottom buttons; stacking a ✕ on top shows the same exit twice.
   * With this, exits are entirely the caller's responsibility — don't
   * forget to provide one.
   */
  bare = false,
  /**
   * Inline panel style: for sizes that must be measured in JS (width/height
   * of the small-screen chart page's fake landscape, #635)
   */
  style,
  /**
   * Tapping the backdrop or pressing Esc closes it (when `closable`). Only
   * for menus with nothing to lose — never a form or an ack (see above)
   */
  dismissible = false,
  children,
}: {
  onClose: () => void;
  closable?: boolean;
  dismissible?: boolean;
  className?: string;
  bare?: boolean;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const host = useContext(ModalSheetHost);
  // Lock background scroll while open: a background scrolling along under
  // a small-screen Sheet is disorienting
  useEffect(lockBodyScroll, []);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closableRef = useRef(closable);
  closableRef.current = closable;
  useEffect(() => {
    const token = {};
    openSheets.push(token);
    // Window capture phase, ahead of the page's "Esc restores the expanded
    // chart" and of Vela: `preventDefault` marks it consumed so the page
    // leaves the chart as it is (esc-passthrough.ts only lets unconsumed Esc
    // through, #1086)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (openSheets[openSheets.length - 1] !== token) return;
      // Left unconsumed: Radix closes its own layer on the same key
      if (radixLayerOpen()) return;
      e.preventDefault();
      if (closableRef.current) onCloseRef.current();
    };
    if (dismissible) window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      openSheets.splice(openSheets.indexOf(token), 1);
    };
  }, [dismissible]);
  /**
   * The backdrop closes only on a press that also started on it: a touch tap
   * on a chart price tag opens a menu on pointer-up, and the click the
   * browser synthesizes right after lands on the new backdrop — closing on
   * any click would shut the menu the instant it opened (iPad / phones)
   */
  const pressedBackdrop = useRef(false);
  const backdropProps = dismissible
    ? {
        onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
          // A press that closes an open Select / Popover isn't also a
          // press on the sheet's backdrop
          pressedBackdrop.current =
            e.target === e.currentTarget && !radixLayerOpen();
        },
        onClick: (e: MouseEvent<HTMLDivElement>) => {
          const own = pressedBackdrop.current && e.target === e.currentTarget;
          pressedBackdrop.current = false;
          if (own && closable) onClose();
        },
      }
    : {};
  // text-left is a second safeguard beyond the portal: text direction
  // shouldn't depend on where the dialog opens from
  return createPortal(
    <div className='fixed inset-0 z-50 flex items-end justify-center text-left md:items-center'>
      <div
        className='fade-in absolute inset-0 animate-in bg-black/70 duration-200'
        // Esc is the keyboard path (window listener above)
        {...backdropProps}
      />
      <div
        // cn rather than a template string: callers override position /
        // size (the small-screen chart page's fake landscape, #628); which of
        // two same-priority classes wins depends on generated CSS order, not
        // order in the class list — only tailwind-merge dropping the earlier
        // conflicting one is deterministic
        className={cn(
          'max-md:slide-in-from-bottom md:zoom-in-95 relative flex max-h-[88svh] w-full animate-in flex-col rounded-t-[18px] border border-input bg-card duration-200 md:rounded-lg',
          // In a rotated host svh is the physical (portrait) height, taller
          // than the sideways panel; and the media queries still see a
          // phone-wide viewport, so a full-width bottom sheet would span the
          // whole long side
          host && 'max-h-[88%] max-w-md',
          className,
        )}
        style={style}
      >
        {bare ? null : (
          <div className='mx-auto mt-3.5 mb-1 h-1 w-9 shrink-0 rounded-full bg-input md:hidden' />
        )}
        {bare ? null : (
          <button
            type='button'
            aria-label={t('order-close')}
            onClick={onClose}
            disabled={!closable}
            /* Padding enlarges it to 40×40 instead of using tap-area: this ✕
             is itself absolute, and tap-area would add position:relative to
             the host. The right/top offsets each subtract the extra padding,
             so the icon lands exactly where it did before */
            className='absolute top-1 right-1 z-10 rounded p-3 text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40'
          >
            <X size={16} />
          </button>
        )}
        {children}
      </div>
    </div>,
    host ?? document.body,
  );
}
