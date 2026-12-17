import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { NotebookPen, NotebookText } from 'lucide-react';
import type { ComponentProps } from 'react';
import { t } from '@/i18n';

export interface TradeNoteIconProps
  extends Omit<ComponentProps<'button'>, 'children'> {
  /**
   * There is a note: a notebook with text, labelled "查看交易笔记". Without
   * one: a pen, labelled "写交易笔记", dimmer — for rows that offer adding
   * one. Default true (the common case: the icon shows only when a note
   * exists)
   */
  hasNote?: boolean;
  /** Icon size in px */
  size?: number;
  /**
   * Tooltip and accessible name. Defaults to "查看交易笔记" / "写交易笔记";
   * a host whose click edits rather than views says so (tables, #1983 follow-up)
   */
  label?: string;
}

/**
 * The small note button beside an instrument name (order / position tables,
 * review rows, mobile cards). A real `<button>` so it is tappable on touch
 * screens and reachable by keyboard — hover is only an enhancement on mouse
 * devices (Discussion #1980: iPad gets the desktop layout without hover).
 *
 * `tap-area` stretches the touch target to 44px without moving layout: only
 * put it where nothing else tappable sits within 44px (index.css). Props and
 * ref pass through, so it can be a Radix `PopoverTrigger asChild` /
 * `HoverCardTrigger asChild` child. Clicks don't bubble to the row (a review
 * row click expands its close details).
 */
export function TradeNoteIcon({
  hasNote = true,
  size = 13,
  className,
  onClick,
  type = 'button',
  label: labelProp,
  ...props
}: TradeNoteIconProps) {
  const label =
    labelProp ??
    (hasNote ? t('trade-note-view-note') : t('trade-note-add-note'));
  const Icon = hasNote ? NotebookText : NotebookPen;
  // The kit Tooltip, not a native `title` (delay, OS styling, nothing on
  // touch). `tapToOpen={false}`: the icon is an action — a tap opens the
  // note, it shouldn't first pop the hint. Props and ref still reach the
  // <button> (TooltipTrigger asChild merges them), so a Popover / HoverCard
  // trigger wrapping this keeps working
  return (
    <Tooltip tapToOpen={false}>
      <TooltipTrigger asChild>
        <button
          type={type}
          aria-label={label}
          {...props}
          onClick={(e) => {
            e.stopPropagation();
            onClick?.(e);
          }}
          className={cn(
            'tap-area inline-flex shrink-0 items-center justify-center rounded align-middle transition-colors hover:text-foreground',
            hasNote ? 'text-primary' : 'text-faint',
            className,
          )}
        >
          <Icon size={size} aria-hidden />
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
