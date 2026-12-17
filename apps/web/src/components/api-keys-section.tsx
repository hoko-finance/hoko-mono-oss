import {
  API_KEY_DEFAULT_EXPIRY_DAYS,
  API_KEY_EXPIRY_DAYS,
  API_KEY_MAX_PER_USER,
  API_KEY_NAME_MAX_CHARS,
  type ApiKeyCreated,
  type ApiKeyScope,
  type ApiKeyView,
} from '@hoko/schemas';
import {
  Button,
  Checkbox,
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Bot, Check, Copy, ExternalLink, Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { toast } from 'react-toastify';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { type MessageKey, t } from '@/i18n';
import {
  API_KEYS_KEY,
  apiKeyExpired,
  createApiKey,
  useApiKeys,
  useRevokeApiKey,
} from '@/lib/api-keys';
import { fmtDate, fmtDateMinute } from '@/lib/display-time';
import { LoadErrorLine } from '@/lib/load-errors';

/**
 * "Hoko API Key" on the settings page (#2184, epic Agent Kit, Discussion
 * #2180): the read-only keys AI assistants use to read the user's trading
 * records through `/agent/v1/*`. Named "Hoko API Key" everywhere so nobody
 * mistakes it for the exchange API keys bound under 交易所 API.
 */

/** The agent kit's README: how to hand a key to Claude / Codex / Gemini */
export const AGENT_KIT_URL = 'https://github.com/hoko-finance/hoko-agent-kit';

const SCOPE_LABEL = {
  read: 'api-key-scope-read',
  'read:notes': 'api-key-scope-notes',
} as const satisfies Record<ApiKeyScope, MessageKey>;

export function ApiKeysSection() {
  const keys = useApiKeys();
  const revoke = useRevokeApiKey();
  const [creating, setCreating] = useState(false);
  const [confirming, setConfirming] = useState<ApiKeyView | null>(null);
  const list = keys.data ?? [];
  // Expired-but-unrevoked keys count: the server caps un-revoked rows
  const atCap = list.length >= API_KEY_MAX_PER_USER;

  return (
    <div className='mt-4 overflow-hidden rounded-xl border border-input bg-card'>
      <div className='flex items-start gap-3 px-4 py-3.5'>
        <Bot size={17} className='mt-0.5 shrink-0 text-primary' />
        <div className='min-w-0 flex-1'>
          <div className='font-medium text-sm'>{t('api-key-title')}</div>
          <div className='mt-0.5 text-faint text-xs leading-relaxed'>
            {t('api-key-intro')}{' '}
            <a
              href={AGENT_KIT_URL}
              target='_blank'
              rel='noreferrer noopener'
              className='inline-flex items-center gap-0.5 text-primary underline-offset-2 hover:underline'
            >
              {t('api-key-setup-guide')}
              <ExternalLink size={11} />
            </a>
          </div>
        </div>
        <Button
          size='sm'
          variant='outline'
          className='min-h-9 shrink-0 sm:min-h-8'
          disabled={atCap || !keys.isSuccess}
          onClick={() => setCreating(true)}
        >
          <Plus size={14} />
          {t('api-key-create')}
        </Button>
      </div>
      {atCap ? (
        <div
          data-testid='api-key-cap'
          className='border-border border-t px-4 py-2 text-warning text-xs'
        >
          {t('api-key-limit-reached', { limit: API_KEY_MAX_PER_USER })}
        </div>
      ) : null}
      {keys.isError ? (
        <div className='border-border border-t px-4 py-3'>
          <LoadErrorLine
            label={t('api-key-load-failed')}
            onRetry={() => void keys.refetch()}
          />
        </div>
      ) : keys.isSuccess && list.length === 0 ? (
        <div className='border-border border-t px-4 py-3 text-muted-foreground text-xs'>
          {t('api-key-empty')}
        </div>
      ) : (
        list.map((k) => (
          <ApiKeyRow
            key={k.id}
            k={k}
            revoking={revoke.isPending && revoke.variables === k.id}
            onRevoke={() => setConfirming(k)}
          />
        ))
      )}
      {confirming ? (
        <RevokeConfirm
          k={confirming}
          pending={revoke.isPending}
          onCancel={() => setConfirming(null)}
          onConfirm={() =>
            revoke.mutate(confirming.id, {
              onSuccess: () => {
                setConfirming(null);
                toast.success(t('api-key-revoked'));
              },
              onError: (e) => toast.error(e.message),
            })
          }
        />
      ) : null}
      {creating ? (
        <ApiKeyCreateDialog onClose={() => setCreating(false)} />
      ) : null}
    </div>
  );
}

function ApiKeyRow({
  k,
  revoking,
  onRevoke,
}: {
  k: ApiKeyView;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const expired = apiKeyExpired(k);
  return (
    <div
      data-testid='api-key-row'
      className='flex items-start gap-3 border-border border-t px-4 py-3'
    >
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-1.5'>
          <span className='truncate font-medium text-sm'>{k.name}</span>
          {expired ? (
            <span className='rounded bg-destructive/10 px-1.5 py-px text-[11px] text-destructive'>
              {t('api-key-expired')}
            </span>
          ) : null}
        </div>
        <div className='mt-0.5 font-mono text-muted-foreground text-xs'>
          {k.prefix}…
        </div>
        <div className='mt-1 flex flex-wrap gap-1'>
          {k.scopes.map((s) => (
            <span
              key={s}
              className='rounded border border-input px-1.5 py-px text-[11px] text-muted-foreground'
            >
              {t(SCOPE_LABEL[s])}
            </span>
          ))}
        </div>
        <div className='mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-faint'>
          <span>{t('api-key-created-at', { time: fmtDate(k.createdAt) })}</span>
          <span>
            {k.lastUsedAt === null
              ? t('api-key-never-used')
              : t('api-key-last-used', { time: fmtDateMinute(k.lastUsedAt) })}
          </span>
          <span className={cn(expired && 'text-destructive')}>
            {k.expiresAt === null
              ? t('api-key-never-expires')
              : expired
                ? t('api-key-expired')
                : t('api-key-expires-at', { time: fmtDate(k.expiresAt) })}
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
        {t('api-key-revoke')}
      </Button>
    </div>
  );
}

/**
 * Revoking can't be undone, so it always asks. A ModalSheet rather than the
 * kit AlertDialog: the same app-wide shell as the create dialog, and one the
 * component tests can drive (radix portals never mount under happy-dom, see
 * confirm-settings.test.tsx)
 */
function RevokeConfirm({
  k,
  pending,
  onCancel,
  onConfirm,
}: {
  k: ApiKeyView;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <ModalSheet onClose={onCancel} closable={!pending} className='md:w-100'>
      <div
        role='alertdialog'
        aria-label={t('api-key-revoke-title', { name: k.name })}
        className={cn(MODAL_BODY, 'flex flex-col gap-3')}
      >
        <div className='break-words pr-8 font-semibold text-base'>
          {t('api-key-revoke-title', { name: k.name })}
        </div>
        <div className='text-muted-foreground text-sm leading-relaxed'>
          {t('api-key-revoke-desc')}
        </div>
        <div className='flex items-center justify-end gap-2 pt-1'>
          <Button
            type='button'
            variant='ghost'
            disabled={pending}
            onClick={onCancel}
          >
            {t('api-key-revoke-cancel')}
          </Button>
          <Button
            type='button'
            variant='destructive'
            disabled={pending}
            onClick={onConfirm}
          >
            {t('api-key-revoke')}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}

type ExpiryDays = (typeof API_KEY_EXPIRY_DAYS)[number];
/** Select values are strings; `never` = no expiry */
type Expiry = `${ExpiryDays}` | 'never';
const EXPIRY_CHOICES: readonly Expiry[] = [
  ...API_KEY_EXPIRY_DAYS.map((d): Expiry => `${d}`),
  'never',
];
const expiryDays = (e: Expiry): ExpiryDays | null =>
  API_KEY_EXPIRY_DAYS.find((d) => `${d}` === e) ?? null;

const INPUT =
  'w-full rounded-lg border bg-background px-3 py-2 text-sm outline-none';
const FIELD_LABEL = 'mb-1 block text-muted-foreground text-xs';

function nameError(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return t('api-key-name-empty');
  if (Array.from(trimmed).length > API_KEY_NAME_MAX_CHARS) {
    return t('api-key-name-too-long', { n: API_KEY_NAME_MAX_CHARS });
  }
  return null;
}

/**
 * Create, then show the plaintext once. The plaintext lives only in this
 * component's state (never the query or mutation cache, see createApiKey):
 * closing unmounts the dialog and takes it along; the list refetch that
 * follows carries views without it.
 */
export function ApiKeyCreateDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const uid = useId();
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState<Expiry>(
    `${API_KEY_DEFAULT_EXPIRY_DAYS}`,
  );
  const [notes, setNotes] = useState(false);
  const [tried, setTried] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  const [copied, setCopied] = useState(false);

  const close = () => {
    setCreated(null);
    onClose();
  };

  const invalidName = tried ? nameError(name) : null;

  const submit = async () => {
    setTried(true);
    if (pending || nameError(name)) return;
    setPending(true);
    setError(null);
    const r = await createApiKey({
      name: name.trim(),
      scopes: notes ? ['read', 'read:notes'] : ['read'],
      expiresInDays: expiryDays(expiry),
    });
    setPending(false);
    if (r.kind === 'ok') {
      setCreated(r.created);
      void qc.invalidateQueries({ queryKey: API_KEYS_KEY });
    } else if (r.kind === 'limit') {
      // The list on screen was stale: show the real count behind the dialog
      setError(t('api-key-limit-reached', { limit: r.limit }));
      void qc.invalidateQueries({ queryKey: API_KEYS_KEY });
    } else {
      setError(r.message);
    }
  };

  const copy = async (key: string) => {
    try {
      await navigator.clipboard.writeText(key);
      setCopied(true);
      toast.success(t('api-key-copied'));
    } catch {
      toast.error(t('api-key-copy-failed'));
    }
  };

  if (created) {
    return (
      <ModalSheet onClose={close} className='md:w-120'>
        <div className={cn(MODAL_BODY, 'flex flex-col gap-3')}>
          <div className='pr-8 font-semibold text-base'>
            {t('api-key-created-title')}
          </div>
          <div className='text-sm'>{created.name}</div>
          <div className='rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-warning text-xs leading-relaxed'>
            {t('api-key-created-warning')}
          </div>
          <div className='flex items-stretch gap-2'>
            <div
              data-testid='api-key-plaintext'
              className='hoko-copyable min-w-0 flex-1 break-all rounded-lg border border-input bg-secondary/40 px-3 py-2 font-mono text-xs'
            >
              {created.key}
            </div>
            <Button
              type='button'
              variant='outline'
              className='h-auto shrink-0'
              onClick={() => void copy(created.key)}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {t(copied ? 'api-key-copied' : 'api-key-copy')}
            </Button>
          </div>
          <div className='flex justify-end pt-1'>
            <Button type='button' onClick={close}>
              {t('api-key-done')}
            </Button>
          </div>
        </div>
      </ModalSheet>
    );
  }

  return (
    <ModalSheet onClose={close} closable={!pending} className='md:w-120'>
      <form
        className={cn(MODAL_BODY, 'flex flex-col gap-3.5')}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className='pr-8 font-semibold text-base'>
          {t('api-key-dialog-title')}
        </div>
        <div>
          <label className={FIELD_LABEL} htmlFor={`${uid}-name`}>
            {t('api-key-name')}
          </label>
          <input
            id={`${uid}-name`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('api-key-name-placeholder')}
            autoComplete='off'
            className={cn(
              INPUT,
              invalidName
                ? 'border-destructive'
                : 'border-input focus:border-primary/60',
            )}
          />
          {invalidName ? (
            <div className='mt-1 text-[11px] text-destructive'>
              {invalidName}
            </div>
          ) : null}
        </div>
        <div>
          <div className={FIELD_LABEL}>{t('api-key-expiry')}</div>
          <Select value={expiry} onValueChange={(v) => setExpiry(v as Expiry)}>
            <SelectTrigger aria-label={t('api-key-expiry')} className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {EXPIRY_CHOICES.map((c) => (
                <SelectItem key={c} value={c}>
                  {c === 'never'
                    ? t('api-key-expiry-never')
                    : t('api-key-expiry-days', { n: c })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className='flex items-start gap-2.5'>
          <Checkbox
            id={`${uid}-notes`}
            className='mt-0.5'
            checked={notes}
            onCheckedChange={(v) => setNotes(v === true)}
          />
          <label
            htmlFor={`${uid}-notes`}
            className='flex flex-col gap-0.5 text-sm leading-tight'
          >
            {t('api-key-allow-notes')}
            <span className='text-[11px] text-faint leading-relaxed'>
              {t('api-key-allow-notes-hint')}
            </span>
          </label>
        </div>
        <div className='rounded-lg bg-secondary/40 px-3 py-2 text-muted-foreground text-xs leading-relaxed'>
          {t('api-key-provider-notice')}
        </div>
        {error ? (
          <div role='alert' className='text-destructive text-xs'>
            {error}
          </div>
        ) : null}
        <div className='flex items-center justify-end gap-2 pt-1'>
          <Button
            type='button'
            variant='ghost'
            disabled={pending}
            onClick={close}
          >
            {t('api-key-cancel')}
          </Button>
          <Button type='submit' disabled={pending}>
            {t(pending ? 'api-key-creating' : 'api-key-create')}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
