import { CheckIcon, ChevronRightIcon } from 'lucide-react';
import { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../lib/utils';
import { Switch } from './switch';

/**
 * Action menu (shadcn dropdown-menu structure + Hoko tokens, the same row
 * metrics as Select so the two read as one family). For picking a value
 * use Select; this is for commands ("Remove 3 drawings") and the odd
 * setting that belongs next to them.
 */

export function DropdownMenu(
  props: ComponentProps<typeof DropdownMenuPrimitive.Root>,
) {
  return <DropdownMenuPrimitive.Root data-slot='dropdown-menu' {...props} />;
}

export function DropdownMenuTrigger(
  props: ComponentProps<typeof DropdownMenuPrimitive.Trigger>,
) {
  return (
    <DropdownMenuPrimitive.Trigger
      data-slot='dropdown-menu-trigger'
      {...props}
    />
  );
}

export function DropdownMenuGroup(
  props: ComponentProps<typeof DropdownMenuPrimitive.Group>,
) {
  return (
    <DropdownMenuPrimitive.Group data-slot='dropdown-menu-group' {...props} />
  );
}

export function DropdownMenuContent({
  className,
  sideOffset = 4,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        data-slot='dropdown-menu-content'
        sideOffset={sideOffset}
        className={cn(
          'z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8rem] overflow-y-auto overflow-x-hidden rounded-md border border-input bg-popover p-1 text-popover-foreground shadow-md outline-none',
          'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=open]:animate-in',
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

/**
 * Row metrics shared by every item kind. pointer-coarse:min-h-11 for the
 * same reason as SelectItem: adjacent 32px rows are a mis-tap on a phone
 */
const ITEM =
  'relative flex pointer-coarse:min-h-11 cursor-pointer select-none items-center gap-2 rounded-[5px] px-2 py-1.5 text-[13px] outline-none data-disabled:pointer-events-none data-highlighted:bg-secondary/50 data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0';

export function DropdownMenuItem({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Item>) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot='dropdown-menu-item'
      className={cn(ITEM, className)}
      {...props}
    />
  );
}

/**
 * A checkbox item drawn as a label + Switch (TradingView's menus put
 * settings like "Always remove locked drawings" here). Picking it toggles
 * and keeps the menu open, like any checkbox item. The Switch is only the
 * picture: the row is the control (role menuitemcheckbox, aria-checked), so
 * the Switch is taken out of the tab order and the accessibility tree —
 * a button nested in a menu item would be a second, unreachable control
 */
export function DropdownMenuSwitchItem({
  className,
  children,
  checked,
  onSelect,
  ...props
}: Omit<
  ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>,
  'checked'
> & {
  checked: boolean;
}) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot='dropdown-menu-switch-item'
      className={cn(ITEM, 'justify-between gap-4', className)}
      checked={checked}
      onSelect={(e) => {
        e.preventDefault();
        onSelect?.(e);
      }}
      {...props}
    >
      <span>{children}</span>
      <Switch
        size='sm'
        checked={checked}
        tabIndex={-1}
        aria-hidden
        className='pointer-events-none'
      />
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

/**
 * A checkable item with the tick on the left (shadcn's checkbox item):
 * for a list of states, each on or off, that the row itself toggles —
 * TradingView's "Hide" menu. Unlike the Switch item it closes the menu on
 * pick (Radix's default), since picking is the action, not a setting next
 * to one
 */
export function DropdownMenuCheckboxItem({
  className,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot='dropdown-menu-checkbox-item'
      className={cn(ITEM, 'pl-8', className)}
      {...props}
    >
      <span className='pointer-events-none absolute left-2 flex size-3.5 items-center justify-center'>
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon className='size-3.5' />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

export function DropdownMenuLabel({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot='dropdown-menu-label'
      className={cn('px-2 py-1.5 text-[11px] text-muted-foreground', className)}
      {...props}
    />
  );
}

export function DropdownMenuSeparator({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot='dropdown-menu-separator'
      className={cn('-mx-1 my-1 h-px bg-border', className)}
      {...props}
    />
  );
}

/**
 * A key hint at the row's end (shadcn's `DropdownMenuShortcut`): only text,
 * the keys are handled elsewhere — TradingView's drawing menu shows
 * "Ctrl + C" beside Copy this way
 */
export function DropdownMenuShortcut({
  className,
  ...props
}: ComponentProps<'span'>) {
  return (
    <span
      data-slot='dropdown-menu-shortcut'
      className={cn(
        'ml-auto pl-4 text-[11px] text-muted-foreground tracking-wide',
        className,
      )}
      {...props}
    />
  );
}

export function DropdownMenuSub(
  props: ComponentProps<typeof DropdownMenuPrimitive.Sub>,
) {
  return <DropdownMenuPrimitive.Sub data-slot='dropdown-menu-sub' {...props} />;
}

/** A row that opens a submenu: the chevron at its end, highlighted while open */
export function DropdownMenuSubTrigger({
  className,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.SubTrigger>) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot='dropdown-menu-sub-trigger'
      className={cn(ITEM, 'data-[state=open]:bg-secondary/50', className)}
      {...props}
    >
      {children}
      <ChevronRightIcon className='ml-auto size-3.5 text-muted-foreground' />
    </DropdownMenuPrimitive.SubTrigger>
  );
}

export function DropdownMenuSubContent({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        data-slot='dropdown-menu-sub-content'
        className={cn(
          'z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8rem] overflow-y-auto overflow-x-hidden rounded-md border border-input bg-popover p-1 text-popover-foreground shadow-md outline-none',
          'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=open]:animate-in',
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}
