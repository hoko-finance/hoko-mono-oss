import type { ReactNode } from 'react';
import { t } from '@/i18n';
import { LoadErrorLine } from '@/lib/load-errors';
import { PaperAccountLimitError, usePaperEnsure } from '@/lib/paper-api';

/**
 * Paper host only (#1901): nothing account-level mounts until
 * `POST /paper/ensure` has answered. A first-time user has no account rows
 * until that call (#1909); rendered earlier, the account list would come
 * back empty and the pages would show "connect an exchange" — an entry the
 * paper host doesn't even have — and every account read would fail with
 * `no_exchange_account`, cached as such until the next poll.
 *
 * Wraps the whole shell (top bar included: its connection pill and the
 * perps venue default both read the account list).
 */
export function PaperEnsureGate({ children }: { children: ReactNode }) {
  const ensure = usePaperEnsure();
  if (ensure.isSuccess) return children;
  return (
    <div className='flex min-h-dvh items-center justify-center px-6 text-center text-sm'>
      {ensure.isError ? (
        ensure.error instanceof PaperAccountLimitError ? (
          <span className='text-warning'>{t('paper-account-limit')}</span>
        ) : (
          <LoadErrorLine
            label={t('paper-prepare-failed')}
            onRetry={() => void ensure.refetch()}
          />
        )
      ) : (
        <span className='animate-pulse text-faint'>{t('paper-preparing')}</span>
      )}
    </div>
  );
}
