import { SelectItem, SelectSeparator } from '@hoko/ui';
import { Children, type ReactNode } from 'react';
import { t } from '@/i18n';
import { TEMPLATE_ADHOC_ID, TEMPLATE_MANAGE_ID } from '@/lib/tpsl-templates';

/**
 * The **list body** of the order panel's TP/SL dropdown (shared by perp /
 * option novice / option pro, Issue #451 / #455). Goes inside
 * `<SelectContent>`:
 *
 * ```
 * No TP/SL                 ← head, fixed
 * ┌ Strategy A           ┐
 * │ Strategy B …         │ ← children, height-capped scroll
 * └ Custom (this order)  ┘ ← when a one-off strategy exists
 * Custom… / Edit custom…   ← fixed
 * ────────────
 * TP/SL strategy management ← fixed
 * ```
 *
 * Fixed top and bottom, scrolling middle: with many strategies, the "None"
 * and "Custom… / strategy management" exits would be pushed out of the list,
 * reachable only by scrolling to the top or bottom. The middle uses max-h
 * rather than a fixed h: with just two or three strategies there shouldn't
 * be a blank gap. When Radix opens it focuses the selected item and the
 * browser scrolls it into this layer's viewport, so a selected item in the
 * lower half is visible too (verified).
 *
 * One copy shared by all three, don't write one each: a layout change that
 * reaches only one or two of them is the most common drift for this kind
 * of dropdown.
 */
export function TemplateSelectBody({
  head,
  children,
  adhocId,
  adhocDisabledReason,
}: {
  /**
   * First item ("不挂 / 不设止盈止损" (None / No TP/SL)): sentinel value and
   * copy differ per panel, so the caller supplies it
   */
  head: ReactNode;
  /** The strategy items in the middle */
  children: ReactNode;
  /**
   * Id of the one-off strategy already created. If set, a separate
   * "自定义（本单）" (Custom (this order)) item is appended after the
   * strategies, and the last entry becomes "修改自定义…" (Edit custom…) (the
   * dialog refills the last rules). Radix doesn't fire onValueChange for
   * "selecting the current value", so "edit" must be a different value and
   * can't reuse that item.
   */
  adhocId?: string | undefined;
  /**
   * Why "自定义…" (Custom…) can't be clicked right now (option contract not
   * selected yet: the form derives the underlying and call/put from the
   * contract). If set, the item is grayed with the reason appended — graying
   * without saying why leaves the user not knowing what's missing.
   */
  adhocDisabledReason?: string | undefined;
}) {
  const hasMiddle = Children.toArray(children).length > 0 || adhocId;
  return (
    <>
      {head}
      {hasMiddle ? (
        <div className='max-h-48 overflow-y-auto overscroll-contain'>
          {children}
          {adhocId ? (
            <SelectItem value={adhocId}>{t('tpsl-custom-order')}</SelectItem>
          ) : null}
        </div>
      ) : null}
      <SelectItem
        value={TEMPLATE_ADHOC_ID}
        disabled={adhocDisabledReason !== undefined}
      >
        {adhocId ? t('tpsl-edit-custom') : t('tpsl-custom')}
        {adhocDisabledReason
          ? t('option-reason', { reason: adhocDisabledReason })
          : ''}
      </SelectItem>
      {/* With no strategies available, this is the only way out of the
          dropdown */}
      <SelectSeparator />
      <SelectItem value={TEMPLATE_MANAGE_ID}>
        {t('shell-manage-tp-sl-strategies')}
      </SelectItem>
    </>
  );
}
