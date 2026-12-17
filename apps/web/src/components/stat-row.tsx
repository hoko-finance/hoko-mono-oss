import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { CircleAlert, CircleHelp, Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '@/i18n';

/**
 * The ⓘ for field explanations. On touch screens all three paths of Radix's
 * tooltip were blocked at some point; that's consolidated in @hoko/ui, and
 * here we only ensure the 11px icon itself is tappable.
 *
 * ## `adjacent`: when right next to other clickable elements
 * The default `tap-area` spreads the hit area to 44×44 via a pseudo-element,
 * **without changing layout** — the cost is that it covers anything within
 * 22px around it, and since it's later in the DOM and painted on top, clicks
 * on the covered part go to the ⓘ. The ⓘ right of the trigger-source dropdown
 * is in exactly this spot (`TriggerSourceSelect`): with the spread, tapping
 * the arrow at the dropdown's right edge on mobile becomes "show explanation"
 * and the dropdown won't open — the check "tapping ⓘ doesn't open the
 * dropdown" must hold the other way round too. In such places pass
 * `adjacent`, which instead enlarges the button **itself** with `tap-h` +
 * padding (the division of labor between these two utilities in index.css
 * says the same thing).
 */
export function InfoTip({
  text,
  adjacent,
  icon = 'info',
  nested = false,
  className,
}: {
  text: ReactNode;
  /**
   * 'help' draws a ? instead of the ⓘ: for "how the rules here work" notes
   * rather than a field's definition. 'warning' draws a yellow ! for a
   * caveat on a number (samples it leaves out or under-counts): it sits right
   * after the number instead of a line of small print under it, which on a
   * 4-up card row read as part of the figure's subtitle
   */
  icon?: 'info' | 'help' | 'warning';
  /**
   * Other clickable elements within 44px: the hit area grows the element
   * itself instead of spreading a pseudo-element (see above)
   */
  adjacent?: boolean;
  /**
   * The host is already a `<button>` (a whole-row clickable summary): the
   * trigger renders as `span[role=button]` and swallows its own press, the
   * same way and for the same reasons as `Hint`'s `nested` (hint.tsx) —
   * tapping the ⓘ must show the note, not also open the row (#1536). Inside
   * a Radix menu item too (the drawing menu's interval bands, #2260): the
   * item selects on `pointerup` when the press didn't start on it, so that
   * is swallowed as well — without it clicking the ⓘ ticked the band
   */
  nested?: boolean;
  className?: string;
}) {
  const triggerClass = cn(
    icon === 'warning'
      ? 'text-warning hover:text-warning/80'
      : 'text-faint hover:text-foreground',
    adjacent ? 'tap-h flex shrink-0 items-center px-1' : 'tap-area',
    nested && 'inline-flex cursor-help align-middle',
    className,
  );
  const glyph =
    icon === 'help' ? (
      <CircleHelp size={11} />
    ) : icon === 'warning' ? (
      <CircleAlert size={13} />
    ) : (
      <Info size={11} />
    );
  const label = t(icon === 'warning' ? 'order-caveat' : 'order-about-field');
  const stop = (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
  };
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {nested ? (
          // biome-ignore lint/a11y/useSemanticElements: the host is already a <button> and can't contain a second one; see Hint in hint.tsx
          // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is the host itself; see Hint in hint.tsx
          <span
            role='button'
            tabIndex={-1}
            aria-label={label}
            onPointerDown={stop}
            onPointerUp={stop}
            onClick={stop}
            className={triggerClass}
          >
            {glyph}
          </span>
        ) : (
          <button type='button' aria-label={label} className={triggerClass}>
            {glyph}
          </button>
        )}
      </TooltipTrigger>
      <TooltipContent side='top' className='max-w-60'>
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * A "label — value" row, shared by all small-print metrics in the perp order
 * panel and the adjust-leverage dialog.
 *
 * **Its own file**: the dialog opens from the panel; if this stayed in the
 * panel and were exported, the dialog importing the panel back would be a
 * circular dependency. And the metric rows in both places must look exactly
 * the same — the dialog's preview of "调整后最大可开 / 保证金 / 强平价"
 * (Max open after adjustment / Margin / Liq. price) is the same set of numbers
 * as those three rows on the panel; with conversion definitions and layout
 * written twice, sooner or later "the dialog says one number, and after
 * confirming the panel says another".
 */
export function Row({
  label,
  value,
  tone,
  tip,
}: {
  label: string;
  /**
   * Mostly a string of digits; ReactNode lets the value itself carry a
   * tooltip (see the adjust-leverage dialog)
   */
  value: ReactNode;
  tone?: 'warning' | 'up' | 'down' | 'muted';
  tip?: string;
}) {
  const valueClass =
    tone === 'warning'
      ? 'text-warning'
      : tone === 'up'
        ? 'text-up'
        : tone === 'down'
          ? 'text-down'
          : tone === 'muted'
            ? 'text-muted-foreground'
            : 'text-foreground';
  return (
    <div className='flex items-center justify-between gap-2'>
      <span className='flex items-center gap-1 truncate text-muted-foreground'>
        {label}
        {tip ? <InfoTip text={tip} /> : null}
      </span>
      <span className={cn('shrink-0 font-mono', valueClass)}>{value}</span>
    </div>
  );
}
