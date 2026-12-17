import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { InfoTip } from '@/components/stat-row';

/**
 * One item of the trigger-source dropdown: name and explanation both come from
 * the single table in `lib/trigger-source-labels` (Issue #298 / #299); this
 * component knows no source on its own.
 */
export interface TriggerSourceOption<T extends string> {
  value: T;
  label: string;
  /**
   * No explanation, no ⓘ (as with a perp leg's own last / mark / index
   * price)
   */
  tip?: string | undefined;
}

/**
 * "Trigger-source dropdown + ⓘ for the selected item", shared by four entry
 * points (Issue #295).
 *
 * ## Why an ⓘ rather than a permanent line
 * Originally only plan orders had an explanation, printed as a permanent full
 * line under the dropdown; the three TP/SL entry points had none at all — and
 * two of the four sources (underlying index price / underlying last price)
 * use the **corresponding perp's** definition, which without explanation
 * users read as spot or the option itself. A permanent line doesn't fit in
 * TP/SL's one-sentence-per-line rules (a rule on a rule card is a single
 * sentence like "[源] 上涨 40% 时市价平 100%" ([source] rises 40% → market
 * close 100%)), so it's unified into an ⓘ after the selected item: 11px by
 * default, read on tap.
 *
 * ## The ⓘ must be **outside** `SelectTrigger`
 * Radix's SelectTrigger is itself a `<button>`; nesting another button inside
 * is invalid (React spams "cannot be a descendant of <button>"), and tapping
 * the ⓘ would also pop the dropdown open — covering the explanation before
 * it's read. So this is "trigger + sibling", not the ⓘ grown inside the
 * trigger as in `perp-order-panel` (that one uses `Hint nested`, see
 * hint.tsx).
 *
 * ## Appearance comes from the caller
 * The four entry points' dropdowns look completely different (the prefix
 * dropdown in the pro right column, the small pill in rule sentences, the
 * dashed underline in cards, the full-row select in the template form); all
 * they share is "selected item → explanation". So className is always passed
 * in and the component carries no look of its own — if it did, someone would
 * copy it again to restyle.
 */
export function TriggerSourceSelect<T extends string>({
  value,
  options,
  onChange,
  disabled,
  ariaLabel,
  className,
  triggerClassName,
  itemClassName,
  contentAlign,
}: {
  value: T;
  options: TriggerSourceOption<T>[];
  onChange: (v: T) => void;
  disabled?: boolean;
  ariaLabel?: string;
  /**
   * The outer row (dropdown + ⓘ). Full-width entry points pass `w-full`, and
   * the trigger itself then takes `flex-1`
   */
  className?: string;
  triggerClassName?: string;
  itemClassName?: string;
  contentAlign?: 'start' | 'center' | 'end';
}) {
  const tip = options.find((o) => o.value === value)?.tip;
  return (
    /*
     * No min-w-0: this layer is a flex item in the host row, and min-w-0 would
     * let it shrink narrower than its content, while SelectTrigger is
     * `w-fit whitespace-nowrap` and doesn't clip — over-shrinking shows not as
     * wrapping but as **the source name drawn right over the neighboring
     * input's placeholder** (especially visible in the English UI, where
     * "Underlying index price" is half again as wide as the Chinese). Let it
     * take its content's width and leave the slack to the neighboring input;
     * then "dropdown + ⓘ" is the unit that fits on one line.
     */
    <span className={cn('flex items-center gap-1', className)}>
      <Select
        value={value}
        onValueChange={(v) => onChange(v as T)}
        disabled={disabled}
      >
        <SelectTrigger aria-label={ariaLabel} className={triggerClassName}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent align={contentAlign}>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value} className={itemClassName}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {/* adjacent: right next to the dropdown, so the hit area must not spread
          a pseudo-element over it (see the InfoTip comment) */}
      {tip ? <InfoTip text={tip} adjacent /> : null}
    </span>
  );
}
