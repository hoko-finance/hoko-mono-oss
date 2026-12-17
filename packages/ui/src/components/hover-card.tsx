import { HoverCard as HoverCardPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../lib/utils';

/**
 * Preview card on mouse hover (shadcn hover-card + Hoko tokens, same frame
 * as PopoverContent). Hover is an enhancement only: keep a tappable entry
 * for the same content (iPad gets desktop layouts without hover). Radix
 * ignores touch `pointerenter`, but the trigger also opens on focus — and
 * React's onFocus bubbles, so focusing any button inside an `asChild`
 * trigger counts (a tap on an Android tablet focuses the button). Callers
 * that wrap interactive content control `open` and gate it
 */
export function HoverCard(
  props: ComponentProps<typeof HoverCardPrimitive.Root>,
) {
  return <HoverCardPrimitive.Root data-slot='hover-card' {...props} />;
}

export function HoverCardTrigger(
  props: ComponentProps<typeof HoverCardPrimitive.Trigger>,
) {
  return (
    <HoverCardPrimitive.Trigger data-slot='hover-card-trigger' {...props} />
  );
}

export function HoverCardContent({
  className,
  align = 'center',
  sideOffset = 4,
  container,
  ...props
}: ComponentProps<typeof HoverCardPrimitive.Content> & {
  /** Where to portal (default: body once mounted) — see PopoverContent */
  container?: ComponentProps<typeof HoverCardPrimitive.Portal>['container'];
}) {
  return (
    <HoverCardPrimitive.Portal
      data-slot='hover-card-portal'
      container={container}
    >
      <HoverCardPrimitive.Content
        data-slot='hover-card-content'
        align={align}
        sideOffset={sideOffset}
        className={cn(
          'z-50 w-72 origin-(--radix-hover-card-content-transform-origin) rounded-md border border-input bg-popover p-3 text-popover-foreground shadow-md outline-none',
          'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=open]:animate-in',
          className,
        )}
        {...props}
      />
    </HoverCardPrimitive.Portal>
  );
}
