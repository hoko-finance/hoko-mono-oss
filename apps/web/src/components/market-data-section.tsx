import {
  alpacaCredentials,
  configuredSources,
  isKeyedSource,
  MARKET_DATA_ASSET_CLASSES,
  MARKET_DATA_COVERAGE,
  MARKET_DATA_SOURCES,
  type MarketDataAssetClass,
  type MarketDataCredentialStatus,
  type MarketDataEntitlements,
  type MarketDataProvider,
  type MarketDataRouting,
  type MarketDataSource,
  massiveCredentials,
  type PutMarketDataCredentials,
  partlyEntitled,
  resolveMarketDataSource,
} from '@hoko/schemas';
import {
  Button,
  cn,
  Input,
  Switch,
  ToggleGroup,
  ToggleGroupItem,
} from '@hoko/ui';
import { Check, Database, ExternalLink, X } from 'lucide-react';
import { useId, useState } from 'react';
import { toast } from 'react-toastify';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { InfoTip } from '@/components/stat-row';
import { type MessageKey, t } from '@/i18n';
import { fmtDate } from '@/lib/display-time';
import { LoadErrorLine } from '@/lib/load-errors';
import {
  useDeleteMarketDataKey,
  useMarketDataSettings,
  useSaveMarketDataKey,
  useSetMarketDataRouting,
  useSetMarketDataYahoo,
} from '@/lib/market-data';
import { SECRET_INPUT_ATTRS, SECRET_MASK } from '@/lib/secret-input';

/**
 * 「行情数据源」 on the settings page (#2284, epic #2287): the user's own
 * Alpaca / Massive keys and which one serves each asset class. The free
 * tiers license personal use only, which is why the keys are the user's and
 * the data is shown to them alone (the card says so).
 *
 * Shown where the 「行情」 page is (settings.tsx gates it): the hosted live
 * terminal's allowlist, everyone on the paper host (#2317), every
 * public-edition user.
 */

export const PROVIDER_NAME: Record<MarketDataSource, string> = {
  alpaca: 'Alpaca',
  massive: 'Massive',
  yahoo: 'Yahoo Finance',
};

/**
 * Yahoo's terms of service (the switch's note links them): its data is for
 * personal use, which is what the user accepts by turning the switch on
 */
export const YAHOO_TERMS_URL =
  'https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html';

/** Where to get a free key */
export const PROVIDER_SIGNUP: Record<MarketDataProvider, string> = {
  alpaca: 'https://alpaca.markets/data',
  massive: 'https://massive.com/pricing',
};

const PROVIDER_NOTE = {
  alpaca: 'market-data-alpaca-note',
  massive: 'market-data-massive-note',
} as const satisfies Record<MarketDataProvider, MessageKey>;

export const CLASS_LABEL = {
  stock: 'market-data-class-stock',
  etf: 'market-data-class-etf',
  forex: 'market-data-class-forex',
  futures: 'market-data-class-futures',
  index: 'market-data-class-index',
} as const satisfies Record<MarketDataAssetClass, MessageKey>;

/**
 * One class's line of the coverage table: what the user picked (or the
 * coverage order's first), what actually serves it given the keys, and the
 * note to show — pure, so the table's wording is tested without rendering
 */
export function routeState(
  cls: MarketDataAssetClass,
  routing: MarketDataRouting,
  /** Keys held, and `yahoo` when its switch is on */
  configured: ReadonlySet<MarketDataSource>,
  /** What each stored key's plan includes (#2311); absent = unknown */
  entitlements: Partial<
    Record<MarketDataProvider, MarketDataEntitlements>
  > = {},
): {
  chosen: MarketDataSource;
  actual: MarketDataSource | null;
  note: string;
  tone: 'ok' | 'warn' | 'none';
} {
  const coverage = MARKET_DATA_COVERAGE[cls];
  const chosen = routing[cls] ?? (coverage[0] as MarketDataSource);
  const actual = resolveMarketDataSource(
    cls,
    routing,
    configured,
    entitlements,
  );
  if (!actual) {
    // Keys are there, but every covering one's plan lacks the class
    const lacking = coverage.filter((p) => configured.has(p));
    if (lacking.length) {
      return {
        chosen,
        actual,
        note: t('market-data-route-plan-lacks', {
          provider: lacking.map((p) => PROVIDER_NAME[p]).join(' / '),
        }),
        tone: 'warn',
      };
    }
    return { chosen, actual, note: t('market-data-route-none'), tone: 'none' };
  }
  if (actual !== chosen) {
    const planLacks = configured.has(chosen);
    return {
      chosen,
      actual,
      note: t(
        planLacks
          ? 'market-data-route-plan-fallback'
          : chosen === 'yahoo'
            ? 'market-data-route-yahoo-off'
            : 'market-data-route-fallback',
        {
          chosen: PROVIDER_NAME[chosen],
          actual: PROVIDER_NAME[actual],
        },
      ),
      tone: 'warn',
    };
  }
  // Massive's free plan has some indices, not all (#2311: NDX / COMP yes,
  // SPX / DJI / VIX no): the ones refused are marked in the search
  if (!isKeyedSource(actual)) {
    // Yahoo has no plan to read; the switch's note says what it is
    return { chosen, actual, note: t('market-data-route-in-use'), tone: 'ok' };
  }
  if (partlyEntitled(entitlements[actual], cls)) {
    return {
      chosen,
      actual,
      note: t('market-data-route-partial', { cls: t(CLASS_LABEL[cls]) }),
      tone: 'warn',
    };
  }
  // Until this key's plan is known, say so up front
  if (cls === 'index' && entitlements[actual]?.index === undefined) {
    return { chosen, actual, note: t('market-data-index-paid'), tone: 'warn' };
  }
  return { chosen, actual, note: t('market-data-route-in-use'), tone: 'ok' };
}

export function MarketDataSection() {
  const settings = useMarketDataSettings();
  const setRouting = useSetMarketDataRouting();
  const setYahoo = useSetMarketDataYahoo();
  const remove = useDeleteMarketDataKey();
  const [editing, setEditing] = useState<MarketDataProvider | null>(null);
  const [deleting, setDeleting] = useState<MarketDataProvider | null>(null);

  const data = settings.data;
  const configured = data
    ? configuredSources(data)
    : new Set<MarketDataSource>();
  const routing = data?.routing ?? {};
  const entitlements = Object.fromEntries(
    (data?.providers ?? []).map((p) => [p.provider, p.entitlements]),
  );

  const pick = (cls: MarketDataAssetClass, provider: string) => {
    // Radix hands '' when the pressed item is pressed again: keep the choice
    if (
      !provider ||
      provider === routeState(cls, routing, configured, entitlements).chosen
    ) {
      return;
    }
    setRouting.mutate(
      { ...routing, [cls]: provider as MarketDataSource },
      { onError: (e) => toast.error(e.message) },
    );
  };

  return (
    <div
      data-testid='market-data-section'
      className='mt-4 overflow-hidden rounded-xl border border-input bg-card'
    >
      <div className='flex items-start gap-3 px-4 py-3.5'>
        <Database size={17} className='mt-0.5 shrink-0 text-primary' />
        <div className='min-w-0 flex-1'>
          <div className='font-medium text-sm'>{t('market-data-title')}</div>
          <div className='mt-0.5 text-faint text-xs leading-relaxed'>
            {t('market-data-intro')}
          </div>
        </div>
      </div>
      {settings.isError ? (
        <div className='border-border border-t px-4 py-3'>
          <LoadErrorLine
            label={t('market-data-load-failed')}
            onRetry={() => void settings.refetch()}
          />
        </div>
      ) : data ? (
        <>
          {data.providers.map((p) => (
            <ProviderRow
              key={p.provider}
              status={p}
              deleting={remove.isPending && remove.variables === p.provider}
              onEdit={() => setEditing(p.provider)}
              onDelete={() => setDeleting(p.provider)}
            />
          ))}
          <YahooRow
            enabled={data.yahoo?.enabled ?? false}
            busy={setYahoo.isPending}
            onChange={(enabled) =>
              setYahoo.mutate(enabled, {
                onError: (e) => toast.error(e.message),
              })
            }
          />
          <CoverageTable
            routing={routing}
            configured={configured}
            entitlements={entitlements}
            busy={setRouting.isPending}
            onPick={pick}
          />
        </>
      ) : null}
      {editing ? (
        <KeyDialog provider={editing} onClose={() => setEditing(null)} />
      ) : null}
      {deleting ? (
        <DeleteConfirm
          provider={deleting}
          pending={remove.isPending}
          onCancel={() => setDeleting(null)}
          onConfirm={() =>
            remove.mutate(deleting, {
              onSuccess: () => setDeleting(null),
              onError: (e) => toast.error(e.message),
            })
          }
        />
      ) : null}
    </div>
  );
}

function ProviderRow({
  status,
  deleting,
  onEdit,
  onDelete,
}: {
  status: MarketDataCredentialStatus;
  deleting: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const p = status.provider;
  return (
    <div
      data-testid={`market-data-provider-${p}`}
      className='flex items-start gap-3 border-border border-t px-4 py-3'
    >
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-x-2 gap-y-0.5'>
          <span className='font-medium text-sm'>{PROVIDER_NAME[p]}</span>
          <span
            className={cn(
              'text-xs',
              status.configured ? 'text-muted-foreground' : 'text-faint',
            )}
          >
            {status.configured && status.keyHint && status.verifiedAt
              ? t('market-data-key-set', {
                  hint: status.keyHint,
                  date: fmtDate(Date.parse(status.verifiedAt)),
                })
              : t('market-data-key-none')}
          </span>
        </div>
        <div className='mt-1 text-[11px] text-faint leading-relaxed'>
          {t(PROVIDER_NOTE[p])}{' '}
          <a
            href={PROVIDER_SIGNUP[p]}
            target='_blank'
            rel='noreferrer noopener'
            className='inline-flex items-center gap-0.5 text-primary underline-offset-2 hover:underline'
          >
            {t('market-data-key-signup')}
            <ExternalLink size={11} />
          </a>
        </div>
      </div>
      <div className='flex shrink-0 items-center gap-1'>
        {status.configured ? (
          <>
            <Button
              size='sm'
              variant='ghost'
              className='min-h-9 sm:min-h-8'
              onClick={onEdit}
            >
              {t('market-data-key-replace')}
            </Button>
            <Button
              size='sm'
              variant='ghost'
              disabled={deleting}
              onClick={onDelete}
              className='min-h-9 text-destructive hover:bg-destructive/10 hover:text-destructive sm:min-h-8'
            >
              {t('market-data-key-delete')}
            </Button>
          </>
        ) : (
          <Button
            size='sm'
            variant='outline'
            className='min-h-9 sm:min-h-8'
            onClick={onEdit}
          >
            {t('market-data-key-add')}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Yahoo Finance as a source (#2318): a switch, no key. What it is —
 * unofficial endpoints, personal use under Yahoo's terms, may lag or stop,
 * fetched by Hoko's server — sits behind the ⓘ right after 「非官方」
 * (user, 2026-12-15: a paragraph of yellow print under the row was too
 * loud), with Yahoo's terms linked in the note itself so the link stays
 * reachable on touch too
 */
function YahooRow({
  enabled,
  busy,
  onChange,
}: {
  enabled: boolean;
  busy: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const id = useId();
  return (
    <div
      data-testid='market-data-provider-yahoo'
      className='flex items-start gap-3 border-border border-t px-4 py-3'
    >
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-x-2 gap-y-0.5'>
          <label htmlFor={id} className='font-medium text-sm'>
            {PROVIDER_NAME.yahoo}
          </label>
          <span className='flex items-center text-faint text-xs'>
            {t('market-data-yahoo-unofficial')}
            <InfoTip text={t('market-data-yahoo-warning')} adjacent />·{' '}
            {t('market-data-yahoo-no-key')}
          </span>
        </div>
        <div className='mt-1 text-[11px] text-faint leading-relaxed'>
          {t('market-data-yahoo-note')}{' '}
          <a
            href={YAHOO_TERMS_URL}
            target='_blank'
            rel='noreferrer noopener'
            className='inline-flex items-center gap-0.5 text-primary underline-offset-2 hover:underline'
          >
            {t('market-data-yahoo-terms')}
            <ExternalLink size={11} />
          </a>
        </div>
      </div>
      <Switch
        id={id}
        checked={enabled}
        disabled={busy}
        onCheckedChange={onChange}
        aria-label={t('market-data-yahoo-toggle')}
        className='mt-0.5 shrink-0'
      />
    </div>
  );
}

/** Class column, one column per source, then the class's state */
const GRID =
  'grid grid-cols-[minmax(3rem,auto)_2.75rem_2.75rem_2.75rem_minmax(0,1fr)] items-center gap-x-2 sm:grid-cols-[minmax(3rem,auto)_4.5rem_4.5rem_4.5rem_minmax(0,1fr)]';

function CoverageTable({
  routing,
  configured,
  entitlements,
  busy,
  onPick,
}: {
  routing: MarketDataRouting;
  configured: ReadonlySet<MarketDataSource>;
  entitlements: Partial<Record<MarketDataProvider, MarketDataEntitlements>>;
  busy: boolean;
  onPick: (cls: MarketDataAssetClass, provider: string) => void;
}) {
  return (
    <div className='border-border border-t px-4 py-3'>
      <div className='mb-2 text-muted-foreground text-xs'>
        {t('market-data-coverage')}
      </div>
      <div className={cn(GRID, 'pb-1 text-[11px] text-faint')}>
        <span>{t('market-data-class')}</span>
        {MARKET_DATA_SOURCES.map((p) => (
          <span key={p} className='text-center'>
            {p === 'yahoo' ? 'Yahoo' : PROVIDER_NAME[p]}
          </span>
        ))}
        <span />
      </div>
      {MARKET_DATA_ASSET_CLASSES.map((cls) => {
        const state = routeState(cls, routing, configured, entitlements);
        const coverage = MARKET_DATA_COVERAGE[cls];
        const choosable = coverage.length > 1;
        return (
          <div
            key={cls}
            data-testid={`market-data-route-${cls}`}
            className={cn(GRID, 'min-h-9 border-border/60 border-t py-1')}
          >
            <span className='text-sm'>{t(CLASS_LABEL[cls])}</span>
            <ToggleGroup
              type='single'
              value={state.chosen}
              disabled={busy || !choosable}
              onValueChange={(v) => onPick(cls, v)}
              // The items sit in the grid's source columns
              className='contents'
            >
              {MARKET_DATA_SOURCES.map((p) =>
                // The stored key's plan lacks this class (#2311): a red ✗
                // instead of a choice that would serve nothing
                coverage.includes(p) &&
                isKeyedSource(p) &&
                entitlements[p]?.[cls] === false ? (
                  <span
                    key={p}
                    role='img'
                    data-testid={`market-data-plan-lacks-${cls}-${p}`}
                    aria-label={t('market-data-plan-lacks', {
                      provider: PROVIDER_NAME[p],
                      cls: t(CLASS_LABEL[cls]),
                    })}
                    className='mx-auto flex size-4 items-center justify-center rounded-full bg-destructive text-white'
                  >
                    <X size={11} strokeWidth={3} />
                  </span>
                ) : coverage.includes(p) ? (
                  <ToggleGroupItem
                    key={p}
                    value={p}
                    aria-label={t('market-data-pick-source', {
                      provider: PROVIDER_NAME[p],
                      cls: t(CLASS_LABEL[cls]),
                    })}
                    className='mx-auto size-8 min-w-0 rounded-full p-0 hover:bg-secondary/60 disabled:opacity-100 data-[state=on]:bg-transparent'
                  >
                    <span
                      className={cn(
                        'flex size-4 items-center justify-center rounded-full border',
                        state.chosen === p
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-input',
                      )}
                    >
                      {state.chosen === p ? (
                        <Check size={11} strokeWidth={3} />
                      ) : null}
                    </span>
                  </ToggleGroupItem>
                ) : (
                  <span
                    key={p}
                    role='img'
                    aria-label={t('market-data-not-covered', {
                      provider: PROVIDER_NAME[p],
                    })}
                    className='text-center text-faint text-xs'
                  >
                    —
                  </span>
                ),
              )}
            </ToggleGroup>
            <span
              className={cn(
                'flex justify-end text-right text-[11px] leading-tight',
                state.tone === 'ok' && 'text-muted-foreground',
                state.tone === 'warn' && 'text-warning',
                state.tone === 'none' && 'text-faint',
              )}
            >
              {/* On a phone the note column is ~90px: a fallback note wrapped
                  to five lines. Anything but 「使用中」 folds into a dash and
                  an ⓘ there (user, 2026-12-15); wider screens print it */}
              <span
                data-testid={`market-data-route-note-${cls}`}
                className={cn(state.tone !== 'ok' && 'hidden sm:inline')}
              >
                {state.note}
              </span>
              {state.tone !== 'ok' ? (
                <span
                  data-testid={`market-data-route-note-compact-${cls}`}
                  className='flex items-center sm:hidden'
                >
                  —
                  <InfoTip text={state.note} adjacent />
                </span>
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The fields each source's key has, in the order the vendor shows them */
const FIELDS = {
  alpaca: [
    { name: 'keyId', label: 'market-data-alpaca-key-id', secret: false },
    { name: 'secretKey', label: 'market-data-alpaca-secret', secret: true },
  ],
  massive: [
    { name: 'apiKey', label: 'market-data-massive-api-key', secret: true },
  ],
} as const satisfies Record<
  MarketDataProvider,
  readonly { name: string; label: MessageKey; secret: boolean }[]
>;

/** The typed fields as the PUT body, or null while any is malformed */
export function keyRequest(
  provider: MarketDataProvider,
  values: Readonly<Record<string, string>>,
): PutMarketDataCredentials | null {
  if (provider === 'alpaca') {
    const r = alpacaCredentials.safeParse({
      keyId: values.keyId ?? '',
      secretKey: values.secretKey ?? '',
    });
    return r.success ? { provider, credentials: r.data } : null;
  }
  const r = massiveCredentials.safeParse({ apiKey: values.apiKey ?? '' });
  return r.success ? { provider, credentials: r.data } : null;
}

/** A field that has text but can't be a key (shown under it) */
function fieldFormatBad(value: string): boolean {
  const v = value.trim();
  return v !== '' && !/^[A-Za-z0-9_-]{8,128}$/.test(v);
}

function KeyDialog({
  provider,
  onClose,
}: {
  provider: MarketDataProvider;
  onClose: () => void;
}) {
  const uid = useId();
  const save = useSaveMarketDataKey();
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const req = keyRequest(provider, values);
  const pending = save.isPending;

  const submit = () => {
    if (!req || pending) return;
    setError(null);
    save.mutate(req, {
      onSuccess: () => {
        toast.success(
          t('market-data-key-saved', { provider: PROVIDER_NAME[provider] }),
        );
        onClose();
      },
      onError: (e) => setError(e.message),
    });
  };

  return (
    <ModalSheet onClose={onClose} closable={!pending} className='md:w-110'>
      <form
        className={cn(MODAL_BODY, 'flex flex-col gap-3.5')}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className='pr-8 font-semibold text-base'>
          {t('market-data-key-dialog-title', {
            provider: PROVIDER_NAME[provider],
          })}
        </div>
        {FIELDS[provider].map((f) => {
          const value = values[f.name] ?? '';
          const bad = fieldFormatBad(value);
          return (
            <div key={f.name}>
              <label
                className='mb-1 block text-muted-foreground text-xs'
                htmlFor={`${uid}-${f.name}`}
              >
                {t(f.label)}
              </label>
              <Input
                id={`${uid}-${f.name}`}
                name={f.name}
                // Not type=password: a key is no login (lib/secret-input.ts)
                {...SECRET_INPUT_ATTRS}
                value={value}
                onChange={(e) =>
                  setValues((v) => ({ ...v, [f.name]: e.target.value }))
                }
                aria-invalid={bad || undefined}
                className={cn('font-mono', f.secret && SECRET_MASK)}
              />
              {bad ? (
                <div className='mt-1 text-[11px] text-destructive'>
                  {t('market-data-key-format')}
                </div>
              ) : null}
            </div>
          );
        })}
        {provider === 'alpaca' ? (
          // An Alpaca key is the trading account's own key (a leaked live
          // one can submit and cancel orders: Alpaca's key-security guide,
          // 2026-09-14); paper keys read the same data host (docs:
          // authentication). The proxy only reads, but the key sits here
          <div className='text-warning text-xs leading-relaxed'>
            {t('market-data-alpaca-paper-key')}
          </div>
        ) : null}
        <div className='rounded-lg bg-secondary/40 px-3 py-2 text-muted-foreground text-xs leading-relaxed'>
          {t('market-data-key-personal-use')}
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
            onClick={onClose}
          >
            {t('market-data-key-cancel')}
          </Button>
          <Button type='submit' disabled={!req || pending}>
            {t(pending ? 'market-data-key-saving' : 'market-data-key-save')}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}

/**
 * Deleting leaves classes without a source, so it asks. A ModalSheet, as the
 * API-key revoke (component tests can drive it; radix portals don't mount
 * under happy-dom)
 */
function DeleteConfirm({
  provider,
  pending,
  onCancel,
  onConfirm,
}: {
  provider: MarketDataProvider;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = t('market-data-key-delete-title', {
    provider: PROVIDER_NAME[provider],
  });
  return (
    <ModalSheet onClose={onCancel} closable={!pending} className='md:w-100'>
      <div
        role='alertdialog'
        aria-label={title}
        className={cn(MODAL_BODY, 'flex flex-col gap-3')}
      >
        <div className='pr-8 font-semibold text-base'>{title}</div>
        <div className='text-muted-foreground text-sm leading-relaxed'>
          {t('market-data-key-delete-desc')}
        </div>
        <div className='flex items-center justify-end gap-2 pt-1'>
          {/* Cancel first: the safe key gets the focus */}
          <Button
            type='button'
            variant='ghost'
            disabled={pending}
            onClick={onCancel}
          >
            {t('market-data-key-cancel')}
          </Button>
          <Button
            type='button'
            variant='destructive'
            disabled={pending}
            onClick={onConfirm}
          >
            {t('market-data-key-delete')}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}
