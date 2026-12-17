import { Alert, AlertDescription, AlertTitle, cn } from '@hoko/ui';
import { X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { joinSep, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { usePortfolio } from '@/lib/exchange-accounts';
import { EXCHANGES } from '@/lib/exchanges';
import { modeScopedKey } from '@/lib/paper-mode';

/**
 * Exchange connection failure notice (persistent bar at the top of the
 * workspace).
 *
 * Degradation strategy — avoid "nagging over and over":
 * 1. Only errors the user must act on (ip_rejected / invalid_key /
 *    unsupported). unavailable (unreachable / rate-limited / timeout) is
 *    mostly transient and usually self-heals by the next poll 60s later; it
 *    shows only as a yellow dot + "—" on the total-assets card, no bar.
 * 2. A persistent Alert rather than a toast: portfolio polls every 60s, so a
 *    toast would keep popping; the persistent bar shows one per problem.
 * 3. On dismiss, the "failure fingerprint" (account + error code) goes into
 *    sessionStorage, and the same set of problems won't reappear this
 *    session; it re-notifies only when the problem changes (different
 *    account, different code), and disappears once fixed.
 * 4. With several kinds of problems at once, show only the one to handle
 *    first; no stacking.
 */

const EXCHANGE_NAMES: Record<string, string> = Object.fromEntries(
  EXCHANGES.map((e) => [e.id, e.name]),
);

/**
 * Mode-scoped (epic #2346): the dismissed signature names accounts of one
 * database; a switch must not carry it over to the other mode's accounts
 */
const DISMISS_KEY = modeScopedKey('hoko:exchange-alert-dismissed');

/** Error codes needing user action, ordered by "which to show first" */
const ACTIONABLE = ['ip_rejected', 'invalid_key', 'unsupported'] as const;
type ActionableCode = (typeof ACTIONABLE)[number];

function readDismissed(): string {
  try {
    return sessionStorage.getItem(DISMISS_KEY) ?? '';
  } catch {
    // Storage disabled (private mode etc.): fall back to notifying every
    // session
    return '';
  }
}

export function ExchangeConnectionAlert({ className }: { className?: string }) {
  const { data, refetch, isFetching } = usePortfolio();
  const [dismissed, setDismissed] = useState(readDismissed);

  const failed = (data?.accounts ?? []).filter(
    (a) =>
      a.equityError &&
      (ACTIONABLE as readonly string[]).includes(a.equityError),
  );
  if (failed.length === 0) return null;

  const code = ACTIONABLE.find((c) =>
    failed.some((a) => a.equityError === c),
  ) as ActionableCode;
  const affected = failed.filter((a) => a.equityError === code);
  const signature = affected
    .map((a) => `${a.accountId}:${code}`)
    .sort()
    .join('|');
  if (signature === dismissed) return null;

  const names = [
    ...new Set(affected.map((a) => EXCHANGE_NAMES[a.exchange] ?? a.exchange)),
  ].join(joinSep());
  const egressIps = data?.egressIps ?? [];

  const close = () => {
    try {
      sessionStorage.setItem(DISMISS_KEY, signature);
    } catch {
      // When storage is unavailable, it only holds for this render
    }
    setDismissed(signature);
  };

  return (
    <Alert
      variant={code === 'unsupported' ? 'default' : 'warning'}
      className={cn('pr-10', className)}
    >
      <button
        type='button'
        onClick={close}
        aria-label={t('exchange-dismiss')}
        className='absolute top-2 right-2 rounded p-1 text-muted-foreground transition-colors hover:text-foreground'
      >
        <X className='h-4 w-4' />
      </button>

      {code === 'ip_rejected' && (
        <>
          <AlertTitle className='text-warning'>
            {tNodes('exchange-names-balance-read-failed-ip-not', { names })}
          </AlertTitle>
          {/* "这 N 个账户" (these N accounts) must branch on singular/plural
              in English (this account / these N accounts), and the measure
              word has no counterpart — two whole-sentence strings are more
              robust than assembling with a measure word */}
          <AlertDescription>
            {affected.length > 1
              ? t('exchange-names-rejected-balance-request-requests-egress', {
                  names,
                  count: affected.length,
                })
              : t(
                  'exchange-names-rejected-balance-request-requests-egress-ip',
                  { names },
                )}{' '}
            {egressIps.length
              ? t('exchange-add-measured-egress-ips-below-allowlist')
              : t('exchange-note-proxy-vpn-running-tun-mode')}
          </AlertDescription>
          {egressIps.length > 0 && (
            <div className='mt-2 flex flex-wrap gap-1.5'>
              {egressIps.map((ip) => (
                <span
                  key={ip}
                  className='break-all rounded border border-input bg-background/60 px-2 py-1 font-mono font-semibold text-[12px]'
                >
                  {ip}
                </span>
              ))}
            </div>
          )}
          <div className='mt-2.5 flex items-center gap-4 text-[12px]'>
            <button
              type='button'
              onClick={() => refetch()}
              disabled={isFetching}
              className='font-semibold text-primary underline underline-offset-2 disabled:opacity-50'
            >
              {isFetching ? t('order-retrying') : t('exchange-added-retry')}
            </button>
            <Link
              to='/exchange-api'
              className='text-muted-foreground hover:text-foreground'
            >
              {t('exchange-exchange-api')}
            </Link>
          </div>
        </>
      )}

      {code === 'invalid_key' && (
        <>
          <AlertTitle className='text-warning'>
            {tNodes('exchange-names-api-key-no-longer-valid', { names })}
          </AlertTitle>
          <AlertDescription>
            {tNodes('exchange-names-rejected-these-credentials-key-may', {
              names,
            })}
          </AlertDescription>
          <div className='mt-2.5 text-[12px]'>
            <Link
              to='/exchange-api'
              className='font-semibold text-primary underline underline-offset-2'
            >
              {t('exchange-reconnect')}
            </Link>
          </div>
        </>
      )}

      {code === 'unsupported' && (
        <>
          <AlertTitle>
            {tNodes('exchange-names-balance-reads-not-supported-yet', {
              names,
            })}
          </AlertTitle>
          <AlertDescription>
            {t('exchange-exchanges-private-endpoints-still-being-integrated')}
          </AlertDescription>
        </>
      )}
    </Alert>
  );
}
