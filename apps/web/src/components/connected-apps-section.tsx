import type { ApiKeyScope, OAuthGrantView } from '@hoko/schemas';
import { Button, cn } from '@hoko/ui';
import { AlertTriangle, Plug, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'react-toastify';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { type MessageKey, t } from '@/i18n';
import { fmtDate, fmtDateMinute } from '@/lib/display-time';
import { LoadErrorLine } from '@/lib/load-errors';
import { useOAuthGrants, useRevokeOAuthGrant } from '@/lib/oauth-consent';

/**
 * "已授权的应用" (Connected apps) on the settings page (#2202, epic #2187):
 * the AI apps the user approved on the OAuth consent page, next to the Hoko
 * API Key section they are the OAuth twin of. Same scopes, same labels.
 *
 * Each row names the app the way the consent page did — the verified host
 * for a CIMD client, the self-declared name with an "unverified" badge for
 * a DCR one — so what the user approved and what they see here match.
 */

const SCOPE_LABEL = {
  read: 'api-key-scope-read',
  'read:notes': 'api-key-scope-notes',
} as const satisfies Record<ApiKeyScope, MessageKey>;

/** The name a grant goes by: the verified host when there is one */
function grantTitle(g: OAuthGrantView): string {
  return g.client.verified && g.client.clientIdHost
    ? g.client.clientIdHost
    : g.client.name;
}

export function ConnectedAppsSection() {
  const grants = useOAuthGrants();
  const revoke = useRevokeOAuthGrant();
  const [confirming, setConfirming] = useState<OAuthGrantView | null>(null);
  const list = grants.data ?? [];

  return (
    <div className='mt-4 overflow-hidden rounded-xl border border-input bg-card'>
      <div className='flex items-start gap-3 px-4 py-3.5'>
        <Plug size={17} className='mt-0.5 shrink-0 text-primary' />
        <div className='min-w-0 flex-1'>
          <div className='font-medium text-sm'>{t('oauth-apps-title')}</div>
          <div className='mt-0.5 text-faint text-xs leading-relaxed'>
            {t('oauth-apps-intro')}
          </div>
        </div>
      </div>
      {grants.isError ? (
        <div className='border-border border-t px-4 py-3'>
          <LoadErrorLine
            label={t('oauth-apps-load-failed')}
            onRetry={() => void grants.refetch()}
          />
        </div>
      ) : grants.isSuccess && list.length === 0 ? (
        <div className='border-border border-t px-4 py-3 text-muted-foreground text-xs'>
          {t('oauth-apps-empty')}
        </div>
      ) : (
        list.map((g) => (
          <GrantRow
            key={g.id}
            g={g}
            revoking={revoke.isPending && revoke.variables === g.id}
            onRevoke={() => setConfirming(g)}
          />
        ))
      )}
      {confirming ? (
        <RevokeConfirm
          g={confirming}
          pending={revoke.isPending}
          onCancel={() => setConfirming(null)}
          onConfirm={() =>
            revoke.mutate(confirming.id, {
              onSuccess: () => {
                setConfirming(null);
                toast.success(t('oauth-apps-revoked'));
              },
              onError: (e) => toast.error(e.message),
            })
          }
        />
      ) : null}
    </div>
  );
}

function GrantRow({
  g,
  revoking,
  onRevoke,
}: {
  g: OAuthGrantView;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const verified = g.client.verified && g.client.clientIdHost !== null;
  return (
    <div
      data-testid='oauth-grant-row'
      className='flex items-start gap-3 border-border border-t px-4 py-3'
    >
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-1.5'>
          {verified ? (
            <ShieldCheck size={13} className='shrink-0 text-primary' />
          ) : null}
          <span className='min-w-0 break-all font-medium text-sm'>
            {grantTitle(g)}
          </span>
          {verified ? null : (
            <span className='inline-flex shrink-0 items-center gap-1 rounded bg-warning/15 px-1.5 py-px text-[11px] text-warning'>
              <AlertTriangle size={10} />
              {t('oauth-consent-unverified')}
            </span>
          )}
        </div>
        {/* Verified: the self-declared name, as a secondary line like the
            consent page shows it */}
        {verified && g.client.name !== grantTitle(g) ? (
          <div className='mt-0.5 break-words text-muted-foreground text-xs'>
            {g.client.name}
          </div>
        ) : null}
        <div className='mt-0.5 break-all text-muted-foreground text-xs'>
          {t('oauth-apps-redirect', { host: g.redirectHost })}
        </div>
        <div className='mt-1 flex flex-wrap gap-1'>
          {g.scopes.map((s) => (
            <span
              key={s}
              className='rounded border border-input px-1.5 py-px text-[11px] text-muted-foreground'
            >
              {t(SCOPE_LABEL[s])}
            </span>
          ))}
        </div>
        <div className='mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-faint'>
          <span>
            {t('oauth-apps-connected-at', { time: fmtDate(g.createdAt) })}
          </span>
          <span>
            {g.lastUsedAt === null
              ? t('api-key-never-used')
              : t('api-key-last-used', { time: fmtDateMinute(g.lastUsedAt) })}
          </span>
        </div>
      </div>
      <Button
        size='sm'
        variant='ghost'
        disabled={revoking}
        onClick={onRevoke}
        className='min-h-9 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive sm:min-h-8'
      >
        {t('oauth-apps-revoke')}
      </Button>
    </div>
  );
}

/**
 * Revoking can't be undone (the app has to be connected and approved
 * again), so it always asks. A ModalSheet like the API Key section's, for
 * the same reasons (see RevokeConfirm in api-keys-section.tsx).
 */
function RevokeConfirm({
  g,
  pending,
  onCancel,
  onConfirm,
}: {
  g: OAuthGrantView;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = t('oauth-apps-revoke-title', { name: grantTitle(g) });
  return (
    <ModalSheet onClose={onCancel} closable={!pending} className='md:w-100'>
      <div
        role='alertdialog'
        aria-label={title}
        className={cn(MODAL_BODY, 'flex flex-col gap-3')}
      >
        <div className='break-words pr-8 font-semibold text-base'>{title}</div>
        <div className='text-muted-foreground text-sm leading-relaxed'>
          {t('oauth-apps-revoke-desc')}
        </div>
        <div className='flex items-center justify-end gap-2 pt-1'>
          <Button
            type='button'
            variant='ghost'
            disabled={pending}
            onClick={onCancel}
          >
            {t('oauth-apps-revoke-cancel')}
          </Button>
          <Button
            type='button'
            variant='destructive'
            disabled={pending}
            onClick={onConfirm}
          >
            {t('oauth-apps-revoke')}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}
