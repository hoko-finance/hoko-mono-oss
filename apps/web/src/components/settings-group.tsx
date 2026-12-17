import { cn } from '@hoko/ui';
import type { ReactNode } from 'react';

/**
 * The card a group's rows sit in (#1828): one rounded, bordered card on a
 * faint fill, thin dividers between rows, the inset coming from the card so
 * rows keep their own vertical padding only. The fill is `secondary` at 40%
 * rather than `bg-card`: the dialogs these live in are `bg-card` themselves,
 * so a card in the card color would show only as a border, in both themes
 */
export const SETTINGS_CARD =
  'flex flex-col divide-y divide-border rounded-lg border border-border bg-secondary/40 px-3';

/**
 * A titled group of settings rows (#1828, the user's reference was a
 * grouped settings page): the small gray title above the card, an optional
 * one-line description between the two, the rows inside the card. Every tab
 * of the trade settings dialog uses it, and the shortcuts list too (also the
 * chart's standalone shortcuts dialog), so the whole dialog reads the same.
 * Rows render as they did before the card; only the frame is new
 */
export function SettingsGroup({
  title,
  desc,
  className,
  children,
}: {
  title: string;
  /** Under the title, outside the card: it's about the group, not a row */
  desc?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn('pt-4 first:pt-1', className)}>
      <h3 className='pb-1.5 font-semibold text-muted-foreground text-xs'>
        {title}
      </h3>
      {desc ? (
        <p className='-mt-0.5 pb-2 text-muted-foreground text-xs'>{desc}</p>
      ) : null}
      <div className={SETTINGS_CARD}>{children}</div>
    </section>
  );
}
