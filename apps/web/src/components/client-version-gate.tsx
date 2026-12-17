import { Button } from '@hoko/ui';
import { useQuery } from '@tanstack/react-query';
import { Download, X } from 'lucide-react';
import { useId, useState } from 'react';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import {
  readDismissedLatest,
  VERSION_CHECK_INTERVAL_MS,
  versionVerdict,
  writeDismissedLatest,
} from '@/lib/client-version';
import {
  appVersion,
  getPlatform,
  isNativePlatform,
  openExternal,
} from '@/platform';

export const CLIENT_VERSION_KEY = ['client-version'] as const;

/**
 * Minimum-version switch for the native shells (#2332): below the
 * platform's `min` a full-screen page asks the user to update; below
 * `latest` only a dismissible hint shows. The browser never checks — it is
 * always the newest bundle.
 *
 * Mounted outside AuthGate, next to the PWA update prompt: an unsupported
 * shell must be stopped at the login page too.
 *
 * When it checks: on startup, and when the app comes back to the
 * foreground — react-query's focus manager listens to `visibilitychange`,
 * which the WebView fires on resume — throttled by `staleTime`.
 *
 * Every failure fails open: a request error, a shell that reports no
 * version, an unparsable value — nothing blocks (see `versionGate`).
 */
export function ClientVersionGate() {
  // The platform never changes during a page's life, so the split is stable
  if (!isNativePlatform()) return null;
  return <NativeVersionGate />;
}

function NativeVersionGate() {
  const platform = getPlatform();
  const { shell } = appVersion(platform);
  const q = useQuery({
    queryKey: CLIENT_VERSION_KEY,
    queryFn: async ({ signal }) => {
      const res = await api.platform['client-version'].$get(
        undefined,
        queryInit(signal),
      );
      if (!res.ok) throw new Error(`client version: http ${res.status}`);
      return res.json();
    },
    staleTime: VERSION_CHECK_INTERVAL_MS,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const verdict = versionVerdict({ platform, shell, versions: q.data });
  const [dismissed, setDismissed] = useState(readDismissedLatest);

  if (!verdict || verdict.gate === 'ok') return null;
  const { policy, current } = verdict;
  if (verdict.gate === 'blocked') {
    return (
      <UpdateRequired current={current} min={policy.min} url={policy.url} />
    );
  }
  if (!policy.latest || dismissed === policy.latest) return null;
  const latest = policy.latest;
  return (
    <UpdateAvailable
      current={current}
      latest={latest}
      url={policy.url}
      onDismiss={() => {
        writeDismissedLatest(latest);
        setDismissed(latest);
      }}
    />
  );
}

function UpdateRequired({
  current,
  min,
  url,
}: {
  current: string;
  min: string | null;
  url: string | null;
}) {
  const titleId = useId();
  return (
    <div
      role='alertdialog'
      aria-modal='true'
      aria-labelledby={titleId}
      className='fixed inset-0 z-[1000] flex items-center justify-center bg-background p-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]'
    >
      <div className='flex max-w-sm flex-col items-center gap-4 text-center'>
        <Download size={36} className='text-primary' />
        <h1 id={titleId} className='font-semibold text-lg'>
          {t('shell-app-update-required')}
        </h1>
        <p className='text-muted-foreground text-sm'>
          {t('shell-app-update-required-detail', {
            current,
            min: min ?? '',
          })}
        </p>
        {/* Without a configured url there is nowhere to send the user; the
            text alone still explains why the app stopped */}
        {url && (
          <Button className='w-full' onClick={() => openExternal(url)}>
            {t('shell-app-update-go')}
          </Button>
        )}
      </div>
    </div>
  );
}

function UpdateAvailable({
  current,
  latest,
  url,
  onDismiss,
}: {
  current: string;
  latest: string;
  url: string | null;
  onDismiss: () => void;
}) {
  return (
    <div
      role='status'
      className='fixed inset-x-4 top-[calc(env(safe-area-inset-top)+0.75rem)] z-50 md:inset-x-auto md:right-6 md:w-84'
    >
      <div className='flex items-center gap-3 rounded-lg border border-input bg-card p-3.5 shadow-lg'>
        <Download size={16} className='shrink-0 text-primary' />
        <div className='min-w-0 flex-1'>
          <div className='font-semibold text-[13px]'>
            {t('shell-app-update-available', { latest })}
          </div>
          <div className='mt-0.5 text-[11px] text-muted-foreground'>
            {t('shell-app-update-available-detail', { current })}
          </div>
        </div>
        {url && (
          <Button
            size='sm'
            className='h-7 pointer-coarse:min-h-8 shrink-0 px-2.5 text-[11px]'
            onClick={() => openExternal(url)}
          >
            {t('shell-app-update-go')}
          </Button>
        )}
        <button
          type='button'
          aria-label={t('shell-later')}
          onClick={onDismiss}
          className='flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground'
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
