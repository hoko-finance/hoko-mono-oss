import { RefreshCw } from 'lucide-react';
import { ActionHint, Hint } from '@/components/hint';
import { t } from '@/i18n';
import { BUILD_VERSION, type BuildVersion } from '@/lib/build-info';
import { tzLabelOf } from '@/lib/local-datetime';
import { useServiceWorkerUpdateState } from '@/lib/pwa-update-state';
import { dateTimeText, localOffsetMin } from '@/lib/status-clock';

/**
 * Build version in the status bar (#1853): which bundle this page runs, the
 * first question when the screen doesn't match what was shipped (the PWA
 * keeps the old bundle until the user accepts an update).
 *
 * While a new version waits, the same spot becomes the update entry. It sits
 * **alongside** `PwaUpdatePrompt`, not instead of it (12-01 decision); both
 * read one judgment and run one `update` (lib/pwa-update-state.ts).
 */
export function StatusBarVersion({
  version = BUILD_VERSION,
}: {
  version?: BuildVersion;
}) {
  const { needRefresh, update } = useServiceWorkerUpdateState();
  if (needRefresh) {
    return (
      <ActionHint
        side='top'
        text={t('shell-updating-reloads-page-finish-any-order')}
      >
        <button
          type='button'
          onClick={update}
          className='flex h-5 items-center gap-1 whitespace-nowrap rounded px-1.5 text-primary transition-colors hover:bg-accent'
        >
          <RefreshCw size={11} className='shrink-0' />
          {t('shell-version-update-click')}
        </button>
      </ActionHint>
    );
  }
  return (
    <Hint
      side='top'
      className='whitespace-nowrap rounded px-1.5 font-mono text-[10px] transition-colors hover:bg-accent hover:text-foreground'
      text={<VersionDetail version={version} />}
    >
      {version.short}
    </Hint>
  );
}

function VersionDetail({ version }: { version: BuildVersion }) {
  if (!version.commit) return t('shell-version-dev-build');
  const at = version.builtAt;
  return (
    <div className='flex flex-col gap-0.5'>
      <span className='break-all font-mono'>
        {t('shell-version-build', { commit: version.commit })}
      </span>
      {at != null && (
        <span className='tabular-nums opacity-70'>
          {t('shell-version-built-at', {
            at: `${dateTimeText(at, localOffsetMin(at))} ${tzLabelOf(localOffsetMin(at))}`,
          })}
        </span>
      )}
    </div>
  );
}
