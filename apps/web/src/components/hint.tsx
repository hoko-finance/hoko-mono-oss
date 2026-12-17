import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import type { ReactNode } from 'react';

/**
 * The two ways of attaching supplementary explanations; the whole app goes
 * through here.
 *
 * ## Why not `title`
 * `title` is **mouse-only**: touch has no hover, and long-press brings up
 * the system menu, not a tooltip. On phones, small badges like "在途"
 * (In flight), "平台监控" (Platform-monitored), "保护未挂出" (Protection not
 * placed), "暂不支持操作" (Action not supported), and the reasons why a
 * disabled button "won't respond", were all unreadable — and phones are
 * exactly where they're needed most (small screens cut body text hardest,
 * so nearly all the information sits in these labels).
 *
 * With tooltips, both hover and tap work (for touch, see tooltip.tsx in
 * @hoko/ui).
 *
 * ## Don't double up
 * If the spot already has a tooltip, or the reason is already on screen as
 * body text/banner (the perp order panel's blocking reasons work this way,
 * shown under the offending input with the field outlined red), don't add
 * another layer.
 */

/**
 * A piece of content with an explanation (the span / div that used to
 * carry `title`).
 *
 * Rendered as a `<button>` rather than a span: touch must be able to tap
 * it, keyboard must be able to Tab to it — these explanations are often the
 * only text on screen explaining that state. `tap-area` extends the hit
 * area to 44×44; the badge itself is only about ten pixels tall. Where it
 * used to be a `<div>`, remember to add `block`.
 *
 * ## `nested`: when the host is already a `<button>`
 * button inside button is invalid HTML, and React floods the console with
 * "cannot be a descendant of <button>" (the whole-row-clickable protection
 * leg summary on perp position cards hit this). In such places pass
 * `nested`, and the trigger becomes `span[role=button]`, the same approach
 * as the ⓘ inside a dropdown trigger in perp-order-panel:
 * - `tabIndex={-1}` keeps it out of Tab order — keyboard users go through
 *   the host button, and the text itself is on screen ("未设止盈止损" (No
 *   TP/SL set)); the tooltip only adds the why;
 * - pointerdown must also stopPropagation: if the host is a Radix
 *   Select/Collapsible, it acts on pointerdown, so stopping click alone
 *   doesn't stop it.
 * The other route (downgrading the host to `div[role=button]`) is in
 * PositionRow in pages/positions.tsx. Both are right; choose by host: if
 * the host is our own `<button>`, change this layer; if the host is a Radix
 * trigger, change the host.
 */
export function Hint({
  text,
  className,
  side,
  nested = false,
  children,
}: {
  text: ReactNode;
  className?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  /** Host is already a `<button>`: trigger renders as a span; see header */
  nested?: boolean;
  children: ReactNode;
}) {
  // Call sites where the explanation is optional (full text for truncation
  // fallback, notes only present in some states): with no explanation it's
  // just plain text, not rendered as a clickable button
  if (text == null || text === '')
    return <span className={className}>{children}</span>;
  // Opening the tooltip must **not** also activate the outer layer. These
  // badges often live inside something clickable as a whole (each row on
  // the position management page is a collapse toggle); without stopping
  // it, a touch user wanting to see what "未设止盈止损" (No TP/SL set) means
  // would expand the whole row with one tap — when all they wanted was that
  // explanation. Radix's own onClick is unaffected: `asChild` chains the two
  // handlers and checks defaultPrevented, not bubbling, so the touch path
  // still works.
  const stop = (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
  };
  // text-align follows the context: <button> centers by default, and used
  // directly it would center explanations in right-aligned cells (these
  // used to be spans, which inherit naturally)
  const triggerClass = cn(
    'tap-area cursor-help [text-align:inherit]',
    className,
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {nested ? (
          // biome-ignore lint/a11y/useSemanticElements: the host is already a <button> and can't contain a second one; see file header
          // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is the host itself; see file header
          <span
            role='button'
            tabIndex={-1}
            onPointerDown={stop}
            onClick={stop}
            className={triggerClass}
          >
            {children}
          </span>
        ) : (
          <button type='button' onClick={stop} className={triggerClass}>
            {children}
          </button>
        )}
      </TooltipTrigger>
      <TooltipContent side={side} className='max-w-64 leading-relaxed'>
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Explanations on action buttons (icon buttons, clickable prices, "稍后"
 * (Later)): the ones that used to carry `title`.
 *
 * `children` must be **one** element that accepts a ref and events (a
 * native `<button>`, or Radix's `XxxTrigger asChild`) — it becomes the
 * Tooltip trigger directly with no extra wrapper, so the button's styles,
 * `disabled` and `aria-label` are unaffected. When a `SheetTrigger` /
 * `PopoverTrigger` also wraps it, put that layer **inside**
 * (`<ActionHint><PopoverTrigger asChild><button/>…`): Slot only forwards
 * props down to a native element or Radix component, and ActionHint itself
 * doesn't forward.
 *
 * No popup on touch (`tapToOpen={false}`, see tooltip.tsx in @hoko/ui for
 * why): a tap here executes; the tooltip only serves mouse hover; screen
 * readers rely on the button's own `aria-label` or text.
 * Radix doesn't dispatch pointer events on disabled buttons, so the tooltip
 * won't show — to explain "why it won't respond", wrap it in DisabledHint.
 */
export function ActionHint({
  text,
  side,
  children,
}: {
  text: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: ReactNode;
}) {
  if (text == null || text === '') return <>{children}</>;
  return (
    <Tooltip tapToOpen={false}>
      <TooltipTrigger
        asChild
        // Keyboard focus only. These buttons are often overlay toggles (chart
        // settings drawer, interval dropdown); when the overlay closes, focus
        // returns to the button and Radix opens on focus — click × to close
        // the drawer with the mouse, and the tooltip stays stuck on the
        // button. Returned focus after a mouse action isn't :focus-visible;
        // Tabbing in is. preventDefault makes Radix skip its own onFocus
        // (composeEventHandlers checks this)
        onFocus={(e) => {
          if (!e.currentTarget.matches(':focus-visible')) e.preventDefault();
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side={side} className='max-w-64 leading-relaxed'>
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Reason why a disabled control "won't respond". With `text` empty, passes
 * through as is, wrapping nothing.
 *
 * Radix doesn't dispatch pointer events to disabled elements, so a span
 * wraps it as the trigger and the inner control's pointer events are
 * turned off, letting the press land on the span. Turning off pointer
 * events is safe: call sites are always "has a reason ⇔ control is
 * disabled", and with empty `text` this branch isn't taken at all.
 */
export function DisabledHint({
  text,
  className,
  children,
}: {
  text?: string | undefined;
  className?: string;
  children: ReactNode;
}) {
  if (!text) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn('inline-flex [&>*]:pointer-events-none', className)}
        >
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent className='max-w-64 leading-relaxed'>
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * An explanation on an input box, shown on mouse hover only (#1974: the
 * size box's "what this loss amount means" under the Loss unit). Unlike
 * ActionHint it never opens on focus — not even keyboard focus: an input is
 * focused to type in it, and a tooltip popping over the box then would sit
 * on the very thing being typed. No tap either (`tapToOpen={false}`): a tap
 * on a box is for typing. The same words are reachable elsewhere (the
 * size-basis ⓘ, the trade settings), so touch loses nothing it needs.
 *
 * `children` is the one input (or an element that accepts a ref and
 * events); empty `text` passes it through untouched.
 */
export function HoverHint({
  text,
  side,
  children,
}: {
  text: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: ReactNode;
}) {
  if (text == null || text === '') return <>{children}</>;
  return (
    <Tooltip tapToOpen={false}>
      <TooltipTrigger
        asChild
        // Radix opens on focus; preventDefault makes it skip that
        // (composeEventHandlers checks defaultPrevented)
        onFocus={(e) => e.preventDefault()}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side={side} className='max-w-64 leading-relaxed'>
        {text}
      </TooltipContent>
    </Tooltip>
  );
}
