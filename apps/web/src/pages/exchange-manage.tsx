import {
  type EquityErrorCode,
  MULTI_ACCOUNTS_PER_EXCHANGE,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { CheckCircle2, ChevronRight, CircleAlert, Pencil } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ModalSheet } from '@/components/modal-sheet';
import { PageBreadcrumb } from '@/components/page-breadcrumb';
import { RegisterExchangePicker } from '@/components/register-exchange-picker';
import { ExchangeManageBanner, ExchangeManageExtraRows } from '@/edition';
import { joinSep, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { mergeMissingIps } from '@/lib/egress';
import {
  EQUITY_ERROR_LABEL,
  useAccountLimits,
  useExchangeAccounts,
  usePendingActivity,
  usePortfolio,
  useRenameExchangeAccount,
  useUnbindExchange,
} from '@/lib/exchange-accounts';
import { EXCHANGES, exchangeFull } from '@/lib/exchanges';
import { tradeAccountLabel } from '@/lib/trade-account';

/**
 * Exchange API management (settings entry): the list of supported exchanges
 * (real data from GET /exchange-accounts).
 * Connected → green "已连接" (Connected) (demo trading accounts always carry
 * the "模拟盘" (Demo) badge, to avoid confusion with real assets).
 *   The badge sits only on the account rows, not the exchange title: one
 *   exchange can have one live and one demo account (#831), and a
 *   "模拟盘 / 含模拟盘" (Demo / Includes demo) on the title would duplicate
 *   the per-row badges without saying which one
 * + "重新绑定" (Rebind) + "解绑" (Unbind) (unbinding is irreversible, so a
 * confirmation dialog comes first);
 * binding still present but calls actually fail (portfolio returns
 * equityError) → red "连接失败 · 原因" (Connection failed · reason);
 * not connected → "绑定 API" (Bind API). Both carry ?exchange= into the
 * binding wizard, going straight to step 2 "创建并填入 API Key" (Create and
 * enter API Key).
 * The trading pages' empty-state "绑定交易所 API" (Bind exchange API) button
 * and the dashboard's "+ 绑定新交易所 API" (+ Bind new exchange API) both
 * come to this page first to pick the exchange.
 */

/**
 * The in-flight data notice in the unbind confirmation dialog. Three cases:
 * counting → one neutral line; in-flight data present → name the counts and
 * spell out "after unbinding it's up to you to handle on the exchange";
 * counting failed → same consequence, with the numbers replaced by "if any".
 * When the count is zero, give a confirmation line (what the user needs most
 * then is "safe to click").
 * Limitation: resting orders count options only (audit M10 on the server's
 * countPendingActivity); once perps are wired in that must be opened up too,
 * or the numbers here will miss some.
 */
function PendingActivityNotice({
  name,
  data,
  isPending,
  isError,
}: {
  name: string;
  data?: { openOrders: number; positions: number };
  isPending: boolean;
  isError: boolean;
}) {
  if (isPending && !isError)
    return (
      <div className='text-[12px] text-muted-foreground'>
        {tNodes('exchange-checking-whether-name-still-has-open', { name })}
      </div>
    );

  const parts = data
    ? [
        data.openOrders > 0
          ? t('exchange-openorders-open-order', { openOrders: data.openOrders })
          : null,
        data.positions > 0
          ? t('exchange-positions-position', { positions: data.positions })
          : null,
      ].filter(Boolean)
    : [];

  if (data && parts.length === 0)
    return (
      <div className='text-[12px] text-muted-foreground'>
        {tNodes('exchange-checked-name-account-has-no-open', { name })}
      </div>
    );

  return (
    <div className='rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[12px] text-warning'>
      {tNodes('exchange-v0-remain-name-may-still-fill', {
        v0:
          parts.length > 0
            ? tNodes('exchange-account-still-has-v1-name-after', {
                name,
                v1: (
                  <span className='font-semibold'>{parts.join(joinSep())}</span>
                ),
              })
            : tNodes('exchange-could-not-determine-whether-account-still', {
                name,
              }),
        name,
        v2: name,
      })}
    </div>
  );
}

export function ExchangeManagePage() {
  const { data: accounts, isPending, isError, refetch } = useExchangeAccounts();
  // Binding relations come from GET /exchange-accounts; whether calls
  // actually work comes from portfolio (same query key, no extra request)
  const { data: portfolio } = usePortfolio();
  // Tracked per account (#831): with two accounts on one exchange, one
  // working and one failing, each must land on its own row
  const failures = new Map<string, EquityErrorCode>();
  for (const a of portfolio?.accounts ?? []) {
    if (a.equityError) failures.set(a.accountId, a.equityError);
  }
  const boundExchanges = (accounts ?? []).map((a) => a.exchange);
  const accountLimits = useAccountLimits();
  const rename = useRenameExchangeAccount();
  /** The account being renamed (draft edited in the dialog) */
  const [renaming, setRenaming] = useState<{
    id: string;
    draft: string;
  } | null>(null);
  const submitRename = async () => {
    if (!renaming) return;
    try {
      await rename.mutateAsync({ id: renaming.id, label: renaming.draft });
      setRenaming(null);
    } catch {
      // Keep the dialog open on failure (the error text is above the button)
    }
  };

  // The exchange pending unbind confirmation (stashed on clicking "解绑"
  // (Unbind); the request is sent only after confirming)
  const [pending, setPending] = useState<{
    name: string;
    accountIds: string[];
  } | null>(null);
  const unbind = useUnbindExchange();
  // Count only while the dialog is open (empty accountIds → enabled=false);
  // if the count fails, unbinding still works, just with the warning falling
  // back to the wording without numbers — unbinding is an emergency
  // mechanism and can't be blocked by one upstream timeout
  const activity = usePendingActivity(pending?.accountIds ?? []);

  const confirmUnbind = async () => {
    if (!pending) return;
    try {
      await unbind.mutateAsync(pending.accountIds);
      setPending(null);
    } catch {
      // Keep the dialog open on failure so the user can retry directly (the
      // error text is above the footer)
    }
  };

  return (
    <section className='mx-auto max-w-180 px-4 py-6 md:px-6'>
      <PageBreadcrumb current={t('shell-exchange-api')} />
      {/* No repeated title on small screens: the breadcrumb above already
          reads "‹ 设置 / 交易所 API 管理" (‹ Settings / Exchange API
          management), and another line of 18px text only pushes first-screen
          content down. sr-only rather than hidden, so screen reader users
          still get this page's h1 (the bottom margin also follows the
          breakpoint, otherwise small screens get a gap) */}
      <div className='flex flex-wrap items-baseline gap-x-3 gap-y-1 md:mb-4'>
        <h1 className='sr-only font-semibold text-[18px] md:not-sr-only'>
          {t('shell-exchange-api')}
        </h1>
        <span className='hidden text-[13px] text-muted-foreground'>
          {t('exchange-connect-reconnect-permission-checks')}
        </span>
      </div>

      {/* The top-of-page notice comes from the edition seam (#900); the
          open-source edition has none, and the whole block isn't rendered */}
      {ExchangeManageBanner && <ExchangeManageBanner />}

      {isError && (
        <div className='mb-3 flex items-center justify-between rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-warning'>
          <span>
            {t('exchange-could-not-load-connection-status-everything')}
          </span>
          <button
            type='button'
            onClick={() => refetch()}
            className='font-semibold underline underline-offset-2'
          >
            {t('shell-retry')}
          </button>
        </div>
      )}

      <div className='flex flex-col gap-3'>
        {EXCHANGES.map((ex) => {
          const bound = accounts?.filter((a) => a.exchange === ex.id) ?? [];
          const conn = bound.length > 0;
          const anyFailure = bound.some((a) => failures.has(a.id));
          // The whitelist was complete at binding time and the user later
          // changed it on the exchange → keep rechecking here and warn.
          // Don't take the spot when the more serious connection failure is
          // present: if it can't even connect, whitelist completeness is a
          // later concern
          const missingIps = anyFailure ? [] : mergeMissingIps(bound);
          /**
           * Top-right entry: in multi-account mode (#831) a bound exchange
           * gets "再绑一个" (Bind another), grayed out when full; single-key
           * mode keeps "重新绑定" (Rebind) (binding again replaces the
           * binding).
           */
          const full = exchangeFull(boundExchanges, ex.id, accountLimits);
          const bindLabel = !conn
            ? isPending
              ? '…'
              : t('exchange-connect-api')
            : MULTI_ACCOUNTS_PER_EXCHANGE
              ? t('exchange-connect-another')
              : t('exchange-reconnect-action');
          return (
            <div
              key={ex.name}
              className='rounded-xl border border-input bg-card p-4'
            >
              <div
                // The entry button shares the exchange name's row on small
                // screens too: narrow screens used to move the whole button
                // group to the next row (to keep English buttons from
                // squashing the text column), which gave every card an extra
                // blank row with the button hanging alone at the bottom right,
                // looking like a broken line. Now the button doesn't shrink
                // and the text column can: name and supported products are
                // truncated if they don't fit on one line; at 375 wide the
                // English UI's text column still has nearly 100 pixels
                className='flex items-center gap-3'
              >
                <img
                  src={ex.logo}
                  alt={ex.name}
                  className='size-10 shrink-0 rounded-lg'
                />
                <div className='min-w-0 flex-1'>
                  <div className='truncate font-bold text-[14px]'>
                    {ex.name}
                  </div>
                  <div className='mt-0.5 truncate text-[11px] text-muted-foreground'>
                    {ex.desc}
                  </div>
                </div>
                <div className='flex shrink-0 items-center gap-2'>
                  {MULTI_ACCOUNTS_PER_EXCHANGE && conn && full ? (
                    <span className='flex min-h-9 shrink-0 items-center rounded-full border border-input px-4 py-2 text-[12px] text-faint max-sm:px-3'>
                      {t('exchange-limit-reached')}
                    </span>
                  ) : (
                    <Link
                      to={`/api-binding?exchange=${encodeURIComponent(ex.name)}`}
                      className={cn(
                        'flex min-h-9 shrink-0 items-center gap-1 rounded-full px-4 py-2 text-[12px] max-sm:px-3',
                        conn
                          ? 'border border-input text-muted-foreground hover:border-primary hover:text-foreground'
                          : 'border border-primary font-semibold text-primary hover:bg-primary/10',
                      )}
                    >
                      {bindLabel}
                      <ChevronRight size={13} />
                    </Link>
                  )}
                </div>
              </div>

              {/* Bound accounts are listed one by one (#831): connection
                  status, name and unbind all live on each account's own row.
                  Unbind used to remove all of an exchange's accounts at once —
                  with multiple accounts that's collateral damage */}
              {conn && (
                <div className='mt-3 flex flex-col divide-y divide-input border-input border-t'>
                  {bound.map((a) => {
                    const failure = failures.get(a.id);
                    const rowMissing = failure ? [] : mergeMissingIps([a]);
                    return (
                      <div
                        key={a.id}
                        className='flex flex-wrap items-center gap-x-2 gap-y-1 py-2'
                      >
                        <div className='flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1'>
                          {failure ? (
                            <span className='flex min-w-0 items-center gap-1 font-medium text-[12px] text-destructive'>
                              {tNodes('exchange-v0-connection-failed-v1', {
                                v0: <CircleAlert size={13} />,
                                v1: EQUITY_ERROR_LABEL[failure],
                              })}
                            </span>
                          ) : rowMissing.length ? (
                            <span className='flex min-w-0 items-center gap-1 font-medium text-[12px] text-warning'>
                              {tNodes(
                                'exchange-v0-connected-ip-allowlist-incomplete',
                                {
                                  v0: <CircleAlert size={13} />,
                                },
                              )}
                            </span>
                          ) : (
                            <span className='flex min-w-0 items-center gap-1 font-medium text-[12px] text-success'>
                              {tNodes('exchange-v0-connected', {
                                v0: <CheckCircle2 size={13} />,
                              })}
                            </span>
                          )}
                          {a.label ? (
                            <span className='truncate text-[12px]'>
                              {a.label}
                            </span>
                          ) : null}
                          {/* Masked key: captured at binding, first 5
                              chars + asterisks */}
                          {a.apiKeyMasked && (
                            <span className='truncate font-mono text-[11px] text-faint'>
                              {a.apiKeyMasked}
                            </span>
                          )}
                          {a.simulated && (
                            <span className='shrink-0 rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 font-medium text-[10px] text-warning'>
                              {t('shell-demo')}
                            </span>
                          )}
                        </div>
                        <div className='flex shrink-0 items-center gap-2'>
                          <button
                            type='button'
                            aria-label={t('exchange-rename-account')}
                            onClick={() =>
                              setRenaming({ id: a.id, draft: a.label ?? '' })
                            }
                            className='tap-area flex items-center gap-1 rounded-full px-2 py-1 text-[12px] text-muted-foreground hover:text-foreground'
                          >
                            <Pencil size={12} />
                            {t('exchange-name')}
                          </button>
                          <button
                            type='button'
                            onClick={() =>
                              setPending({
                                name: `${ex.name} · ${tradeAccountLabel(a)}`,
                                accountIds: [a.id],
                              })
                            }
                            className='flex min-h-8 shrink-0 items-center rounded-full border border-destructive/30 px-3 py-1 text-[12px] text-destructive hover:bg-destructive-muted'
                          >
                            {t('exchange-disconnect')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Extra rows from the edition seam (#905, hosted edition:
                  "仅认领" (claim-only) accounts, with no trading actions at
                  all); the open-source edition has none, and the whole block
                  isn't rendered */}
              {ExchangeManageExtraRows && (
                <ExchangeManageExtraRows
                  exchange={ex.id}
                  exchangeName={ex.name}
                />
              )}

              {/* During an auth fault (#416): background auto-sync is paused
                  with backoff. Spell out the recovery path: once fixed, it
                  recovers automatically at the next backoff window even if
                  nothing is done, and refreshing the dashboard recovers it
                  immediately */}
              {bound.some((a) => a.authFault) && (
                <div className='mt-1 text-[11px] text-destructive'>
                  {t('exchange-auto-sync-paused-exchange-keeps-rejecting')}
                </div>
              )}
              {missingIps.length ? (
                <div className='mt-1 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning'>
                  {tNodes('exchange-keys-ip-allowlist-missing-v0-reading', {
                    v0: (
                      <span className='font-mono font-semibold'>
                        {missingIps.join(joinSep())}
                      </span>
                    ),
                    v1: ex.name,
                    v2: ex.name,
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* The three sentences are ordered by what users care about: can the
          money be moved out > can the key leak > can I take it back.
          The original copy opened with "KMS 信封加密" (KMS envelope
          encryption), an implementation detail readers had to translate into
          consequences themselves.
          Split into three lines rather than joined with "·" into one
          paragraph: squeezed into one, it wraps mid-sentence, and a glance
          can't tell how many points there are */}
      <div className='mt-4 hidden flex-col gap-1 text-[11px] text-faint'>
        <div>{t('exchange-keys-withdrawal-permission-always-refused-so')}</div>
        <div>{t('exchange-api-keys-stored-strongly-encrypted')}</div>
        <div>{t('exchange-disconnect-any-time-key-destroyed-disconnect')}</div>
      </div>

      {/* This page is the mandatory entry for binding (the empty states and
          the dashboard both come here first to pick an exchange), and the
          binding wizard skips step 1 when entered with ?exchange= — so a user
          with no exchange account at all actually only sees the sign-up path
          here; the wizard's copy is only a fallback for going straight to
          /api-binding.
          The divider separates it from "managing existing bindings" above:
          this is the entry for a different task.
          No className, so the width follows the exchange cards above (both
          full container width). */}
      <hr className='my-5 border-input' />
      <RegisterExchangePicker variant='primary' />

      {pending && (
        <ModalSheet
          onClose={() => {
            // Closing isn't allowed while the unbind request is in flight, so
            // the user doesn't think it was canceled
            if (!unbind.isPending) {
              setPending(null);
              unbind.reset();
            }
          }}
          closable={!unbind.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {tNodes('exchange-disconnect-v0', { v0: pending.name })}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('exchange-disconnecting-immediately-destroys-stored-api-key')}
            </div>
            {/* Unbinding has no in-flight data guard (it's an emergency
                mechanism and must always go through), so the consequences can
                only be spelled out before the button is pressed: orders on
                the exchange don't disappear because of unbinding; they keep
                resting and keep filling, just with no Hoko page managing them
                anymore.
                Name the counts when possible (how many resting orders, how
                many positions); when not, fall back to a generic warning, and
                never show "couldn't check" as "none" */}
            <PendingActivityNotice name={pending.name} {...activity} />
            {unbind.isError && (
              <div className='text-[12px] text-destructive'>
                {t('exchange-failed-disconnect-please-try-again-shortly')}
              </div>
            )}
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => {
                  setPending(null);
                  unbind.reset();
                }}
                disabled={unbind.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('order-cancel')}
              </button>
              <button
                type='button'
                disabled={unbind.isPending}
                onClick={() => void confirmUnbind()}
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {unbind.isPending
                  ? t('exchange-disconnecting')
                  : t('exchange-disconnect-confirm')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
      {renaming && (
        <ModalSheet
          onClose={() => {
            if (!rename.isPending) {
              setRenaming(null);
              rename.reset();
            }
          }}
          closable={!rename.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            {/* Not "Account name": Apple's autofill took the field under it
                for a username (lib/password-managers.ts) */}
            <div className='font-semibold text-sm'>
              {t('exchange-rename-account')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('exchange-when-connect-several-accounts-same-exchange')}
            </div>
            <input
              value={renaming.draft}
              maxLength={64}
              onChange={(e) =>
                setRenaming({ ...renaming, draft: e.target.value })
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submitRename();
              }}
              placeholder={t('exchange-e-g-strategy-company')}
              className='rounded-md border border-input bg-background px-3 py-2 text-[13px]'
            />
            {rename.isError && (
              <div className='text-[12px] text-destructive'>
                {t('exchange-rename-failed-please-try-again-later')}
              </div>
            )}
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => {
                  setRenaming(null);
                  rename.reset();
                }}
                disabled={rename.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('order-cancel')}
              </button>
              <button
                type='button'
                disabled={rename.isPending}
                onClick={() => void submitRename()}
                className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
              >
                {rename.isPending ? t('tpsl-saving') : t('exchange-save')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
    </section>
  );
}
