import {
  ACCOUNT_DELETION_CONFIRM_PHRASE,
  type AccountDeletionPreview,
} from '@hoko/schemas';
import { Button, cn, Input } from '@hoko/ui';
import { useQueryClient } from '@tanstack/react-query';
import { UserX } from 'lucide-react';
import { type ComponentType, useId, useState } from 'react';
import { toast } from 'react-toastify';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { type MessageKey, t } from '@/i18n';
import {
  deleteAccount,
  useAccountDeletionPreview,
} from '@/lib/account-deletion';
import { useAuth, useSessionStore } from '@/lib/auth';
import { LoadErrorLine } from '@/lib/load-errors';
import { forgetNativePush } from '@/lib/native-push';

/**
 * The settings page's danger zone (#2333, App Store 5.1.1(v)): delete the
 * account. Only rendered where the edition offers it on this host
 * (`HOST.accountDeletion`) and real login is on — the api answers 404
 * everywhere else, so the entry would only lead to an error.
 *
 * The dialog says what stops (counts from the server), that orders and
 * positions on the exchange are left alone, that records stay anonymously,
 * that the login itself (email included) is deleted from the login service
 * too (#2399), and that it can't be undone; it asks for the login email (or the fixed
 * phrase for logins without one). After the server confirms, the session is
 * ended the same way the log-out button does it.
 */
export function DeleteAccountSection({
  Notice,
}: {
  Notice: ComponentType<{ data: unknown }> | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className='mt-4 rounded-xl border border-destructive/40 bg-card'>
      <div className='flex items-start gap-3 px-4 py-3.5'>
        <UserX size={17} className='mt-0.5 shrink-0 text-destructive' />
        <div className='min-w-0 flex-1'>
          <div className='font-medium text-sm'>{t('account-delete-title')}</div>
          <div className='mt-0.5 text-faint text-xs leading-relaxed'>
            {t('account-delete-desc')}
          </div>
        </div>
        <Button
          size='sm'
          variant='outline'
          className='min-h-9 shrink-0 border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive sm:min-h-8'
          onClick={() => setOpen(true)}
        >
          {t('account-delete-button')}
        </Button>
      </div>
      {open ? (
        <DeleteAccountDialog Notice={Notice} onClose={() => setOpen(false)} />
      ) : null}
    </div>
  );
}

/** Lines for the counts that are non-zero, in the order the dialog lists */
export function deletionLines(
  p: AccountDeletionPreview,
): { key: MessageKey; n: number }[] {
  const lines: { key: MessageKey; n: number }[] = [
    { key: 'account-delete-item-conditional', n: p.conditionalOrders },
    { key: 'account-delete-item-alerts', n: p.priceAlerts },
    { key: 'account-delete-item-propagations', n: p.templatePropagations },
    { key: 'account-delete-item-accounts', n: p.exchangeAccounts },
    { key: 'account-delete-item-agent', n: p.agentAccess },
    { key: 'account-delete-item-channels', n: p.notificationChannels },
  ];
  return lines.filter((l) => l.n > 0);
}

export function DeleteAccountDialog({
  Notice,
  onClose,
}: {
  Notice: ComponentType<{ data: unknown }> | null;
  onClose: () => void;
}) {
  const uid = useId();
  const queryClient = useQueryClient();
  const { logout } = useAuth();
  const clearAccountDeleted = useSessionStore((s) => s.clearAccountDeleted);
  const preview = useAccountDeletionPreview(true);
  const [confirm, setConfirm] = useState('');
  const [pending, setPending] = useState(false);
  const [mismatch, setMismatch] = useState(false);
  const p = preview.data;

  const submit = async () => {
    if (pending || !confirm.trim()) return;
    setPending(true);
    setMismatch(false);
    const r = await deleteAccount(confirm);
    if (r.kind === 'ok') {
      toast.success(t('account-delete-done'));
      // The server dropped this account's push tokens in the deletion
      // itself; only this launch's registration is left to forget (#2343)
      forgetNativePush();
      // Same exit as the log-out button. Requests already in flight may
      // answer `account_deleted` meanwhile; that flag is dropped once the
      // session is gone, so the next login starts clean
      await logout().catch(() => {});
      queryClient.clear();
      clearAccountDeleted();
      return;
    }
    setPending(false);
    if (r.kind === 'mismatch') setMismatch(true);
    else toast.error(r.message);
  };

  return (
    <ModalSheet onClose={onClose} closable={!pending} className='md:w-120'>
      <div
        role='alertdialog'
        aria-label={t('account-delete-dialog-title')}
        className={cn(MODAL_BODY, 'flex flex-col gap-3')}
      >
        <div className='pr-8 font-semibold text-base'>
          {t('account-delete-dialog-title')}
        </div>
        {preview.isError ? (
          <LoadErrorLine
            label={t('account-delete-preview-failed')}
            onRetry={() => void preview.refetch()}
          />
        ) : !p ? (
          <div className='text-muted-foreground text-sm'>
            {t('account-delete-loading')}
          </div>
        ) : (
          <>
            <div className='text-sm'>{t('account-delete-will-happen')}</div>
            <ul
              data-testid='account-delete-lines'
              className='list-disc space-y-1 pl-5 text-muted-foreground text-sm leading-relaxed'
            >
              {deletionLines(p).map((l) => (
                <li key={l.key}>{t(l.key, { n: l.n })}</li>
              ))}
              <li>{t('account-delete-item-personal')}</li>
              <li>{t('account-delete-item-login')}</li>
              {Notice ? <Notice data={p.edition} /> : null}
            </ul>
            <div className='rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm leading-relaxed'>
              <div>{t('account-delete-exchange-untouched')}</div>
              {p.exchangeOpenOrders > 0 ? (
                <div className='mt-1 text-muted-foreground'>
                  {t('account-delete-exchange-orders', {
                    n: p.exchangeOpenOrders,
                  })}
                  {p.exchangeOrdersWithLifetime > 0
                    ? ` ${t('account-delete-exchange-lifetime', {
                        n: p.exchangeOrdersWithLifetime,
                      })}`
                    : null}
                </div>
              ) : null}
            </div>
            <div className='text-muted-foreground text-sm leading-relaxed'>
              {t('account-delete-records-kept')}
            </div>
            <div className='font-medium text-destructive text-sm leading-relaxed'>
              {t('account-delete-irreversible')}
            </div>
            <label
              htmlFor={`${uid}-confirm`}
              className='mt-1 block text-muted-foreground text-xs'
            >
              {p.confirm === 'email'
                ? t('account-delete-confirm-email')
                : t('account-delete-confirm-phrase', {
                    phrase: ACCOUNT_DELETION_CONFIRM_PHRASE,
                  })}
            </label>
            <Input
              id={`${uid}-confirm`}
              type={p.confirm === 'email' ? 'email' : 'text'}
              autoComplete='off'
              autoCapitalize='off'
              spellCheck={false}
              value={confirm}
              disabled={pending}
              onChange={(e) => {
                setConfirm(e.target.value);
                setMismatch(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submit();
              }}
              aria-invalid={mismatch}
            />
            {mismatch ? (
              <div className='text-destructive text-xs'>
                {t('account-delete-confirm-mismatch')}
              </div>
            ) : null}
          </>
        )}
        <div className='flex items-center justify-end gap-2 pt-1'>
          <Button
            type='button'
            variant='ghost'
            disabled={pending}
            onClick={onClose}
          >
            {t('account-delete-cancel')}
          </Button>
          <Button
            type='button'
            variant='destructive'
            disabled={pending || !p || !confirm.trim()}
            onClick={() => void submit()}
          >
            {pending
              ? t('account-delete-submitting')
              : t('account-delete-submit')}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}
