import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import {
  type ComponentProps,
  createContext,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import { cn } from '../lib/utils';

/**
 * Hover tooltip (shadcn tooltip structure + Hoko tokens).
 * For supplementary info such as "why this can't be clicked"; it carries no
 * actions.
 * Note: Radix's Trigger doesn't dispatch pointer events to disabled elements —
 * wrap a disabled trigger in a span (or control it yourself with
 * aria-disabled + pointer-events).
 *
 * ## Touch: a tap must open it
 * Radix itself **ignores touch entirely** — `onPointerMove` returns early on
 * `pointerType === 'touch'`, and `onClick` always calls `onClose`. So on
 * phones these ⓘ icons never respond to taps, and since phones have no hover,
 * the explanations effectively don't exist. Relying on focus doesn't work
 * either: its onFocus has `if (!isPointerDownRef.current)`, and on touch that
 * ref is exactly true.
 *
 * So Root is taken over as controlled here, and the touch click itself
 * toggles it. The order is `pointerdown → click → Radix's onClose`; the close
 * request Radix fires in the same tick is blocked by a short window. "Tap
 * again to dismiss" reads the open state **at pointerdown**, because Radix's
 * onPointerDown closes it first, and by click time reading state is too late.
 *
 * Closing still goes entirely through Radix: tapping elsewhere
 * (DismissableLayer), scrolling and Esc all work as before.
 * Callers no longer need their own touch patches — `tpsl-template-detail`
 * once hand-rolled one.
 *
 * ## When the trigger itself is an action: `tapToOpen={false}`
 * The "tap to open" scheme above only holds for **purely explanatory**
 * triggers (ⓘ, status badges, disabled-state reasons). When the trigger is a
 * button that actually does something (the edit pen next to a value, icon
 * buttons), one tap on touch is both "execute" and "open tooltip": the
 * action's dialog opens on top and the tooltip stays stuck there — nobody
 * closed it, there just was no second tap (Radix needs a pointerdown outside
 * to close). On such triggers the tooltip serves only mouse hover and the
 * touch path must be off; the accessible name comes from the button's own
 * `aria-label`, not from this tooltip.
 */

type TapHandlers = {
  onTriggerPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onTriggerPointerLeave: () => void;
  onTriggerClick: () => void;
};

const TooltipTapContext = createContext<TapHandlers | null>(null);

export function TooltipProvider({
  delayDuration = 150,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot='tooltip-provider'
      delayDuration={delayDuration}
      {...props}
    />
  );
}

export function Tooltip({
  open: openProp,
  defaultOpen,
  onOpenChange,
  tapToOpen = true,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Root> & {
  /**
   * Whether a tap on touch opens the tooltip. Pass false when the trigger
   * itself is an action button (see file header)
   */
  tapToOpen?: boolean;
}) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen ?? false);
  const open = openProp ?? uncontrolled;
  const openRef = useRef(open);
  openRef.current = open;

  /** For a short while after a touch open, ignore Radix's own close requests */
  const ignoreCloseUntil = useRef(0);
  /**
   * Pointer type of the last pointerdown + the open state at that moment
   * (initially treated as mouse: a keyboard-triggered click has no
   * pointerdown)
   */
  const lastPointer = useRef({ type: 'mouse', wasOpen: false });

  const setOpen = useCallback(
    (next: boolean) => {
      if (openProp === undefined) setUncontrolled(next);
      onOpenChange?.(next);
    },
    [openProp, onOpenChange],
  );

  /**
   * A mouse / pen press on the trigger closed the tooltip; no reopening until
   * the pointer leaves it. Radix does this itself (its onPointerDown closes
   * and only a fresh hover reopens), but skips it when the child already
   * prevented the pointerdown — and Radix's own Select / DropdownMenu
   * triggers do exactly that to keep focus. So a hint on an exchange picker
   * stayed up over the list it had just opened, and one still in its open
   * delay popped up over it a beat later (its timer isn't ours to clear)
   */
  const pressedClosed = useRef(false);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next && Date.now() < ignoreCloseUntil.current) return;
      if (next && pressedClosed.current) return;
      setOpen(next);
    },
    [setOpen],
  );

  const tap = useMemo<TapHandlers>(
    () => ({
      onTriggerPointerDown: (event) => {
        lastPointer.current = {
          type: event.pointerType,
          wasOpen: openRef.current,
        };
        // Touch toggles on click (below); a mouse press means "act", not "read"
        if (event.pointerType !== 'touch') {
          pressedClosed.current = true;
          if (openRef.current) setOpen(false);
        }
      },
      onTriggerPointerLeave: () => {
        pressedClosed.current = false;
      },
      onTriggerClick: () => {
        // Mouse is left to hover; clicks don't toggle — otherwise a click
        // closes the tooltip you're reading
        if (lastPointer.current.type === 'mouse') return;
        // This tap is meant to run the action, so don't open the tooltip
        // (Radix's own onClose closes it as usual)
        if (!tapToOpen) return;
        ignoreCloseUntil.current = Date.now() + 350;
        setOpen(!lastPointer.current.wasOpen);
      },
    }),
    [setOpen, tapToOpen],
  );

  // Bundles its own Provider: one-off usage needn't wrap the app root
  return (
    <TooltipProvider>
      <TooltipTapContext.Provider value={tap}>
        <TooltipPrimitive.Root
          data-slot='tooltip'
          open={open}
          onOpenChange={handleOpenChange}
          {...props}
        />
      </TooltipTapContext.Provider>
    </TooltipProvider>
  );
}

/**
 * Whether a focus on the trigger is one a person moved there with the
 * keyboard. Radix opens a tooltip on **any** focus that isn't part of a
 * pointer press, programmatic ones included. So a dialog that auto-focuses
 * its first focusable element opened that element's tooltip by itself:
 * the perp chart / trade settings sheets showed the first row's ? help on
 * every open (2026-11-06). The same thing happens when a dialog hands focus
 * back to its trigger on close. Browsers set `:focus-visible` on keyboard
 * focus and leave it off for focus moved by script after a mouse / touch
 * interaction, which is exactly the line here. Where the selector isn't
 * supported, keep Radix's behavior.
 */
function isKeyboardFocus(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

/**
 * Whether the event comes from a portaled descendant (a Select /
 * DropdownMenu list, a dialog opened from the trigger) rather than from the
 * trigger's own DOM. React bubbles events through portals along the
 * component tree, so an option's pointermove reaches the trigger's handlers
 * as if the pointer were on the trigger. On the Markets page that popped the
 * exchange picker's hint up over the list it had just opened (2026-12-15,
 * #2277): opening the list turns off pointer events outside it, the browser
 * reports a pointerleave on the trigger (which ends the "pressed, stay
 * closed" guard above), and the first move over an option then hit Radix's
 * "hover opens" handler. Only events that land inside the trigger in the DOM
 * count as being on it.
 */
function fromPortal(event: SyntheticEvent<HTMLElement>): boolean {
  const target = event.target;
  return target instanceof Node && !event.currentTarget.contains(target);
}

export function TooltipTrigger({
  onPointerDown,
  onPointerMove,
  onPointerLeave,
  onClick,
  onFocus,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Trigger>) {
  const tap = useContext(TooltipTapContext);
  return (
    <TooltipPrimitive.Trigger
      data-slot='tooltip-trigger'
      // Passed down as props (rather than wrapping outside) so they run
      // **before** Radix's own handlers: Radix uses
      // composeEventHandlers(props.onX, its own), and we need pointerType first
      onPointerDown={(event) => {
        onPointerDown?.(event);
        // Radix's own handler still runs (it only closes): a press anywhere
        // is never a reason to show the hint
        if (fromPortal(event)) return;
        tap?.onTriggerPointerDown(event);
      }}
      // Radix opens on pointermove; preventing default is the only way to
      // skip its composed handler (see fromPortal). Harmless here: the
      // portaled element's own handlers ran first, and pointermove has no
      // default action to cancel
      onPointerMove={(event) => {
        onPointerMove?.(event);
        if (fromPortal(event)) event.preventDefault();
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event);
        tap?.onTriggerPointerLeave();
      }}
      onClick={(event) => {
        onClick?.(event);
        // A tap on a list option isn't a tap on the trigger (touch toggles)
        if (fromPortal(event)) return;
        tap?.onTriggerClick();
      }}
      // Radix's onFocus open is skipped when this one prevents default
      // (composeEventHandlers checks defaultPrevented). Touch opens through
      // onClick above, so this only drops non-keyboard focus — and focus
      // moving through a portaled list (arrow keys over Select options)
      onFocus={(event) => {
        onFocus?.(event);
        if (fromPortal(event) || !isKeyboardFocus(event.currentTarget))
          event.preventDefault();
      }}
      {...props}
    />
  );
}

export function TooltipContent({
  className,
  sideOffset = 6,
  /**
   * Keep at least 8px from the viewport edge. Radix defaults to 0: a trigger
   * against the right edge (like the "已实现盈亏" (realized PnL) in the last
   * column of the perp position card) pops a panel flush against the screen
   * edge, which looks clipped — though it's actually complete. Leaving a
   * margin makes "this is the edge" readable as the edge.
   */
  collisionPadding = 8,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot='tooltip-content'
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          'z-50 w-fit rounded-md border border-input bg-popover px-2.5 py-1.5 text-[12px] text-popover-foreground shadow-md',
          // Include both instant-open and delayed-open: a touch tap opens via
          // instant
          'data-[state=closed]:fade-out-0 data-[state=delayed-open]:fade-in-0 data-[state=instant-open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=delayed-open]:zoom-in-95 data-[state=instant-open]:zoom-in-95 data-[state=closed]:animate-out data-[state=delayed-open]:animate-in data-[state=instant-open]:animate-in',
          className,
        )}
        {...props}
      >
        {children}
        {/* fill-popover blends the svg's built-in black polygon into the fill; otherwise it floats over the arrow as a "▶" */}
        <TooltipPrimitive.Arrow className='z-50 size-2.5 translate-y-[calc(-50%-1px)] rotate-45 rounded-[2px] border-input border-r border-b bg-popover fill-popover' />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}
