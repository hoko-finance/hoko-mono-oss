import * as PopoverPrimitive from '@radix-ui/react-popover';
import type { ComponentProps } from 'react';
import { cn } from '../lib/utils';

/**
 * Floating panel (shadcn popover structure + Hoko tokens).
 * Hosts custom picker panels (searchable dropdowns, strike-price tables,
 * etc.); for plain list selection prefer Select / Command.
 */

export function Popover(props: ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot='popover' {...props} />;
}

export function PopoverTrigger(
  props: ComponentProps<typeof PopoverPrimitive.Trigger>,
) {
  return <PopoverPrimitive.Trigger data-slot='popover-trigger' {...props} />;
}

export function PopoverAnchor(
  props: ComponentProps<typeof PopoverPrimitive.Anchor>,
) {
  return <PopoverPrimitive.Anchor data-slot='popover-anchor' {...props} />;
}

/**
 * The pointer from the panel to its anchor: the same rotated square as
 * TooltipContent's, so it carries the panel's border (Radix's own svg
 * triangle has none)
 */
export function PopoverArrow({
  className,
  ...props
}: ComponentProps<typeof PopoverPrimitive.Arrow>) {
  return (
    <PopoverPrimitive.Arrow
      className={cn(
        'z-50 size-2.5 translate-y-[calc(-50%-1px)] rotate-45 rounded-[2px] border-input border-r border-b bg-popover fill-popover',
        className,
      )}
      {...props}
    />
  );
}

export function PopoverContent({
  className,
  align = 'center',
  sideOffset = 4,
  container,
  ...props
}: ComponentProps<typeof PopoverPrimitive.Content> & {
  /**
   * Where to portal (default: body once mounted). Given an element, the
   * panel renders in the same commit that opens it — which is also what lets
   * apps/web's happy-dom tests see it: Radix picks its layout-effect hook
   * when first imported, before those tests install the DOM, so its default
   * portal never mounts there
   */
  container?: ComponentProps<typeof PopoverPrimitive.Portal>['container'];
}) {
  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Content
        data-slot='popover-content'
        align={align}
        sideOffset={sideOffset}
        className={cn(
          'z-50 w-72 rounded-md border border-input bg-popover text-popover-foreground shadow-md outline-none',
          'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=open]:animate-in',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
