import { Button } from '@hoko/ui';
import { t } from '@/i18n';
import type { MarketsLayoutStatus } from '@/lib/markets/state';

const TEXT = {
  readonly: 'markets-layout-readonly',
  free: 'markets-layout-free',
  unread: 'markets-layout-unread',
  newer: 'markets-layout-newer',
  deleted: 'markets-layout-deleted',
} as const;

/** The states in which the page doesn't save what is changed on it */
export type UnsavedStatus = keyof typeof TEXT;
export const isUnsaved = (s: MarketsLayoutStatus): s is UnsavedStatus =>
  s in TEXT;

/**
 * Says that this window doesn't save the layout, and the ways out (epic
 * #2488). A row above the chart, not over it: Vela's top bar and toolbars
 * reach every edge
 */
export function MarketsLayoutBanner({
  status,
  taking,
  onSaveAs,
  onTakeOver,
  onGoDefault,
}: {
  status: UnsavedStatus;
  /** A take-over is under way */
  taking: boolean;
  onSaveAs: () => void;
  onTakeOver: () => void;
  onGoDefault: () => void;
}) {
  /** The way out besides saving a copy; `unread` has none but waiting */
  const way =
    status === 'unread'
      ? null
      : status === 'deleted'
        ? ({ label: 'markets-layout-go-default', go: onGoDefault } as const)
        : status === 'newer'
          ? ({ label: 'markets-layout-load-saved', go: onTakeOver } as const)
          : ({ label: 'markets-layout-take-over', go: onTakeOver } as const);
  return (
    <div className='flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-warning/40 border-b bg-warning/10 px-3 py-1.5 text-xs'>
      <p role='status' className='min-w-0 flex-1 basis-80 leading-relaxed'>
        <span className='text-warning'>{t(TEXT[status])}</span>
        {way?.label !== 'markets-layout-take-over' ? null : (
          <span className='ml-2 text-muted-foreground'>
            {taking
              ? t('markets-layout-taking-over')
              : t('markets-layout-take-over-hint')}
          </span>
        )}
      </p>
      <div className='flex shrink-0 items-center gap-2'>
        <Button
          size='sm'
          variant='outline'
          className='h-7'
          disabled={taking}
          onClick={onSaveAs}
        >
          {t('markets-layout-save-as')}
        </Button>
        {way ? (
          <Button
            size='sm'
            variant='outline'
            className='h-7'
            disabled={taking}
            onClick={way.go}
          >
            {t(way.label)}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
