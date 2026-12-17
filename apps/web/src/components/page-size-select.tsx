import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import type { ReactNode } from 'react';
import { t } from '@/i18n';
import { PAGE_SIZE_OPTIONS } from '@/lib/page-size';
import { usePageSize, useUiStore } from '@/stores/ui';

/**
 * "Rows per page" control for paginated lists.
 *
 * **No props**: the size is a global setting (see lib/page-size.ts) and the
 * component reads/writes the store itself. Lists therefore don't thread it
 * through layer by layer, and there's no split like "this table shows 10,
 * that one 50". Each hook reads the same value internally (see
 * lib/activity.ts etc.), so changing the size restarts every paginated list
 * from page one — no notification needed here.
 */
export function PageSizeSelect({ className }: { className?: string }) {
  const pageSize = usePageSize();
  const setPageSize = useUiStore((s) => s.setPageSize);

  return (
    <div className={cn('flex items-center gap-1 text-[11px]', className)}>
      <span className='text-faint'>{t('order-show')}</span>
      <Select
        value={String(pageSize)}
        onValueChange={(v) => setPageSize(Number(v))}
      >
        <SelectTrigger
          aria-label={t('order-rows-per-page')}
          // 28px on touch to match the pills beside it (SelectTrigger's
          // touch floor is 36px)
          className='pointer-coarse:min-h-7 gap-1 px-2 py-0.5 font-mono text-[11px]'
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {PAGE_SIZE_OPTIONS.map((n) => (
            <SelectItem
              key={n}
              value={String(n)}
              className='font-mono text-[12px]'
            >
              {n}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className='text-faint'>{t('order-per-page')}</span>
    </div>
  );
}

/**
 * Toolbar above a table: the left side holds the table's own note or filter
 * (attribution toggle, definition note), the right side is always "rows per
 * page". When the list has no toolbar of its own (option panel history tab,
 * review table), this hosts the control so the four placements look like
 * the same thing.
 *
 * **Left and right must be on the same row**: they are two ends of one
 * toolbar. Split into two rows, the right half reads as the header of a
 * different area — option/perp "历史成交" (Trade history) was once misaligned
 * exactly like that (attribution toggle on one row, rows-per-page on
 * another). With `left` empty, justify-between still pushes the selector to
 * the right, so older usages without `left` are unaffected.
 *
 * `pageSize={false}`: an empty list shows no size selector (nothing to
 * paginate), but the left note still shows — "why is this empty" is exactly
 * what that note says.
 */
export function PageSizeBar({
  left,
  pageSize = true,
  className,
}: {
  left?: ReactNode;
  pageSize?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 border-input border-b px-3 py-2 text-[11px]',
        className,
      )}
    >
      <div className='flex min-w-0 items-center gap-2'>{left}</div>
      {pageSize && <PageSizeSelect />}
    </div>
  );
}
