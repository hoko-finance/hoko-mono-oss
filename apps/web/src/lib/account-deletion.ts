import type { AccountDeletionPreview } from '@hoko/schemas';
import { useQuery } from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from './api';

/**
 * Account deletion over `/account` (#2333, App Store 5.1.1(v)). The server
 * decides what deletion does (apps/api/src/lib/account-deletion.ts); this is
 * the settings page's danger zone.
 */

export const ACCOUNT_DELETION_PREVIEW_KEY = ['account-deletion-preview'];

/**
 * The confirmation dialog's counts. Only fetched while the dialog is open
 * (`enabled`): the server asks Privy for the login emails on each call, and
 * Privy rate-limits that lookup. Never cached past the dialog.
 */
export function useAccountDeletionPreview(enabled: boolean) {
  return useQuery({
    queryKey: ACCOUNT_DELETION_PREVIEW_KEY,
    enabled,
    gcTime: 0,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const res = await api.account['deletion-preview'].$get(
        undefined,
        queryInit(signal),
      );
      if (res.status !== 200) {
        throw new Error(t('account-delete-preview-failed'));
      }
      return (await res.json()) as AccountDeletionPreview;
    },
  });
}

export type DeleteAccountResult =
  | { kind: 'ok' }
  | { kind: 'mismatch' }
  | { kind: 'error'; message: string };

/**
 * `POST /account/delete`. A plain function, never retried: the deletion is
 * idempotent server-side, but a silent resend after an unknown outcome is
 * not what a person pressing "delete" expects. Never throws.
 */
export async function deleteAccount(
  confirm: string,
): Promise<DeleteAccountResult> {
  try {
    const res = await api.account.delete.$post({ json: { confirm } });
    if (res.status === 200) return { kind: 'ok' };
    if (res.status === 422) return { kind: 'mismatch' };
    // The rate limiter answers before the route, so 429 isn't in its types
    if ((res.status as number) === 429) {
      return { kind: 'error', message: t('account-delete-rate-limited') };
    }
    return { kind: 'error', message: t('account-delete-failed') };
  } catch {
    return { kind: 'error', message: t('account-delete-failed') };
  }
}
