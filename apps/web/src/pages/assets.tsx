import type {
  Balance,
  ExchangeAccount,
  ExchangeId,
  FillAttribution,
  PositionCloseRow,
  PositionHistoryRow,
} from '@hoko/schemas';
import { cn, HoverCard, HoverCardContent, HoverCardTrigger } from '@hoko/ui';
import { ChevronDown } from 'lucide-react';
import {
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from 'react';
import {
  FillHistoryTable,
  OrderHistoryTable,
} from '@/components/activity-tables';
import { ClosePnlValue } from '@/components/close-pnl-value';
import { ExactAmount } from '@/components/exact-amount';
import {
  FillAttributionToggle,
  OrderHistoryScopeNote,
} from '@/components/fill-attribution-toggle';
import { Hint } from '@/components/hint';
import { HistoryRangePicker } from '@/components/history-range-picker';
import { PageSizeSelect } from '@/components/page-size-select';
import { PositionPnlValue } from '@/components/review-pnl';
import { InfoTip } from '@/components/stat-row';
import { TradeNoteEntry, TradeNoteView } from '@/components/trade-note';
import { useMediaQuery } from '@/hooks/use-media-query';
import { HOST } from '@/host-edition';
import { joinSep, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { useActivityFills, useActivityOrderHistory } from '@/lib/activity';
import {
  type AccountAssets,
  type ExchangeAssetGroup,
  groupAssetsByExchange,
} from '@/lib/asset-groups';
import { fmtHourMinute, fmtMonthDay } from '@/lib/display-time';
import {
  EQUITY_ERROR_LABEL,
  useExchangeAccounts,
  usePortfolio,
} from '@/lib/exchange-accounts';
import { exchangeName } from '@/lib/exchanges';
import {
  type HistoryDays,
  type HistoryRange,
  rangeOfDays,
} from '@/lib/history-range';
import {
  LoadErrorLine,
  PageLoadAlert,
  useReportLoadError,
} from '@/lib/load-errors';
import { isBullishOnUnderlying, parseOptionSymbol } from '@/lib/option-format';
import { isResetClosed } from '@/lib/paper-reset-close';
import { fmtExactUsd, fmtSignedUsd, fmtUsd } from '@/lib/perp-format';
import { fmtClosePrice, fmtInstrumentPrice } from '@/lib/position-price';
import {
  excludedNote,
  unattributedNote,
  usePositionHistory,
  usePositionsSummary,
} from '@/lib/positions';
import { todayPnlDisplay } from '@/lib/today-pnl';
import { tradeAccountLabel } from '@/lib/trade-account';
import { truncFixed, truncTo } from '@/lib/truncate';

/**
 * `/assets` — asset management: cross-exchange coin balances +
 * cross-product order/fill history and close review (#781; converted from the
 * former `/positions` "仓位管理" (Position management), whose old path
 * redirects here).
 *
 * ## Division of labor with the two trading pages
 * `/perps` and `/options` are **order** pages (market data, order panel, that
 * product's positions and orders); this page holds only what the trading
 * pages can't give: where the money across all accounts is and how much each
 * holds, and whether historically closed positions made or lost money.
 *
 * ## Number basis
 * Absent fields always render as `—`, **not 0** (see the notes in
 * lib/positions.ts): "can't be computed" and "is 0" are two different claims.
 */
const MARKET_LABEL: Record<string, string> = {
  perp: t('order-perp'),
  option: t('shell-options'),
  spot: t('order-spot'),
};

/** Absent means "can't be computed": always `—`, never 0 */
function orDash(v: string | undefined, fmt: (s: string) => string): string {
  return v === undefined ? '—' : fmt(v);
}

function fmtPct(v: number | undefined): string {
  return v === undefined
    ? '—'
    : `${v < 0 ? '-' : ''}${truncFixed(Math.abs(v), 2)}%`;
}

function fmtQty(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return truncTo(n, 8).toLocaleString('en-US', { maximumFractionDigits: 8 });
}

function fmtWhen(ts: number): string {
  return `${fmtMonthDay(ts)} ${fmtHourMinute(ts)}`;
}

function fmtDuration(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 60) return t('positions-min-min', { min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t('positions-hr-h', { hr });
  return t('positions-v0', { v0: Math.floor(hr / 24) });
}

// ---------- Summary cards ----------

/**
 * The four top cards: total assets / today's PnL / unrealized PnL /
 * realized PnL (#781). Today's PnL sits next to total assets: both are
 * account-equity numbers from the same portfolio read, and "how much did the
 * total move today" is the question users ask of the first card.
 *
 * Each number keeps its source's basis; nothing is recomputed or forcibly
 * aligned here:
 * - **Total assets** is the same number as the dashboard
 *   (`portfolio.totalUsd`, demo trading accounts included). The same name
 *   showing two numbers on two pages is worse than an impure basis; the
 *   subtitle says when demo trading is included or some accounts weren't
 *   fetched.
 * - **Unrealized PnL** comes from the positions summary, live only (the two
 *   exclusions: see `excludedNote`).
 * - **Realized PnL** is the cumulative close-review stat (live only,
 *   attributable, net of fees, excluding funding fees), read from **the same
 *   query** as the "复盘" (Review) tab under "全部" (All), so the two places
 *   can't disagree.
 * - **Today's PnL** is computed by the server along with portfolio (per
 *   account: current equity − day-boundary snapshot − net transfers in since
 *   the snapshot, #230); whether deposits/withdrawals were deducted and which
 *   accounts weren't counted is stated on the card as is (see
 *   lib/today-pnl.ts).
 *
 * Doesn't follow the product filter or the date range (both sit on the tab
 * row and only apply to the tabs below): total assets isn't per product
 * anyway, and if one card followed them and another didn't, they'd be read
 * as the same scope.
 */
function SummaryCards() {
  const portfolio = usePortfolio();
  const { data } = usePositionsSummary();
  const history = usePositionHistory();
  const totals = data?.totals;
  const stats = history.data?.pages[0]?.stats;
  const today = todayPnlDisplay(portfolio.data?.todayPnl);
  const accounts = portfolio.data?.accounts ?? [];
  const missing = accounts.filter((a) => a.equityUsd === undefined).length;
  // When no account was fetched, totalUsd is the 0 of "summing zero
  // accounts", not "you only have $0"
  const allMissing = accounts.length > 0 && missing === accounts.length;
  const demo = accounts.filter(
    (a) => a.simulated && a.equityUsd !== undefined,
  ).length;
  const totalNote = [
    missing > 0 && !allMissing
      ? t('positions-missing-account-unavailable-not-included', { missing })
      : null,
    demo > 0 ? t('positions-includes-demo-demo-account', { demo }) : null,
  ].filter((v): v is string => v !== null);
  return (
    <div className='grid grid-cols-2 gap-3 md:grid-cols-4'>
      <Card
        label={t('misc-total-equity')}
        value={
          !portfolio.data || allMissing ? '—' : fmtUsd(portfolio.data.totalUsd)
        }
        note={totalNote.length ? totalNote.join(joinSep()) : undefined}
      />
      <Card
        label={t('positions-todays-pnl')}
        value={orDash(today.pnlUsd, fmtSignedUsd)}
        tone={pnlTone(today.pnlUsd)}
        // Whether deposits/withdrawals were deducted must always be shown: if
        // money was deposited that day and not deducted, this number is
        // wrong, yet it looks exactly the same as when it's right (wording in
        // lib/today-pnl.ts)
        note={today.note}
        tip={today.tip}
      />
      <Card
        label={t('positions-unrealized-pnl')}
        value={orDash(totals?.unrealizedPnlUsd, fmtSignedUsd)}
        tone={pnlTone(totals?.unrealizedPnlUsd)}
        // "另有 N 笔未计入" (N more not included) isn't an optional courtesy:
        // the cross-product summary only sums unrealizedPnlUsd, coin-margined
        // options can't be converted to USD, demo trading is filtered by
        // environment, and both exclusions really happen. **Both must be
        // stated**: a three-way-choice version drops one when both happen,
        // leaving users staring at a total short of their own mental math
        // with no explanation
        note={excludedNote(totals)}
      />
      <Card
        label={t('positions-realized-pnl')}
        value={<SignedUsdStat v={stats?.realizedPnlUsd} />}
        tone={pnlTone(stats?.realizedPnlUsd)}
        note={t('positions-all-time-incl-fees-funding')}
        // Same caveat as the review tab: some positions' funding couldn't be
        // determined and isn't in this total
        warn={
          stats && stats.fundingUnknown > 0
            ? [t('positions-some-positions-funding-unknown')]
            : undefined
        }
      />
    </div>
  );
}

/**
 * A stat's signed USD total: truncated to cents, the server's full 8-place
 * value on hover / tap
 */
function SignedUsdStat({ v }: { v: string | undefined }) {
  if (v === undefined) return <>—</>;
  return (
    <ExactAmount
      display={fmtSignedUsd(v)}
      exact={fmtExactUsd(v, { signed: true })}
    />
  );
}

function pnlTone(v: string | undefined): 'up' | 'down' | 'muted' {
  if (v === undefined) return 'muted';
  return Number(v) >= 0 ? 'up' : 'down';
}

function Card({
  label,
  value,
  note,
  warn,
  tone = 'muted',
  className,
  tip,
}: {
  label: string;
  /** Mostly a string; a node lets it reveal its full value (ExactAmount) */
  value: ReactNode;
  /**
   * One line, or several (each its own line — no joining separator); a node
   * is one line that carries its own markup
   */
  note?: ReactNode | string[];
  /**
   * The ⓘ after the label: basis notes too long to show permanently go here
   */
  tip?: string;
  /**
   * Caveats on the number (samples it leaves out or under-counts): a yellow
   * ! right after the value, each line a paragraph of its tooltip. They used
   * to be small print under the value, which read as the card's subtitle and
   * wrapped the 4-up row into uneven heights
   */
  warn?: string[] | undefined;
  tone?: 'up' | 'down' | 'muted';
  className?: string;
}) {
  return (
    <div
      className={cn('rounded-lg border border-input bg-card p-3.5', className)}
    >
      <div className='flex items-center gap-1 text-[11px] text-faint'>
        {label}
        {tip && <InfoTip text={tip} />}
      </div>
      <div className='mt-1 flex items-center gap-1.5'>
        <div
          className={cn(
            'font-mono font-semibold text-[17px]',
            tone === 'up' && 'text-up',
            tone === 'down' && 'text-down',
          )}
        >
          {value}
        </div>
        {warn?.length ? (
          <InfoTip
            icon='warning'
            text={
              warn.length === 1 ? (
                warn[0]
              ) : (
                <div className='space-y-1'>
                  {warn.map((w) => (
                    <p key={w}>{w}</p>
                  ))}
                </div>
              )
            }
          />
        ) : null}
      </div>
      {Array.isArray(note) ? (
        note.map((n) => (
          <div key={n} className='mt-0.5 text-[10px] text-faint'>
            {n}
          </div>
        ))
      ) : note ? (
        <div className='mt-0.5 text-[10px] text-faint'>{note}</div>
      ) : null}
    </div>
  );
}

// ---------- Assets ----------

/**
 * Header and every row level share the same grid constant (same reason as
 * the review table). The last 16px column is the group row's chevron; other
 * rows leave it empty so the numbers line up.
 */
const ASSETS_COLS = 'grid-cols-[1.6fr_repeat(4,1fr)_16px]';

/**
 * Coin name. The Bitget row gets its own explanation: the adapter returns
 * only one row for Bitget, "total account equity converted to USDT" (UTA's
 * `usdtEquity`), not that this account really holds only USDT — without
 * saying so, users holding BTC would think their coins vanished.
 *
 * All three numbers on this row are **account-level** (#786): total =
 * multi-currency converted total equity, available = UTA's available margin
 * (`effEquity − imr`), in use = the difference between the two — not "how
 * much of the USDT coin there is and how much is frozen". The ⓘ spells this
 * out too. When rows are later split per coin, the "可用" (Available) column
 * must switch to reading `balance.walletBalance` (that coin's own wallet
 * balance, see schemas/account.ts) and can't keep using `available`: that
 * number deviates noticeably from the amount of this coin the user actually
 * holds, due to position/order usage and multi-currency conversion.
 */
function CurrencyCell({
  exchange,
  balance,
}: {
  exchange: ExchangeId;
  balance: Balance;
}) {
  return (
    <>
      <span className='font-semibold'>{balance.currency}</span>
      {exchange === 'bitget' && (
        <Hint
          className='ml-1.5 text-[10px] text-faint'
          text={t('positions-bitget-balances-shown-one-usdt-valued')}
        >
          {t('positions-valued')}
        </Hint>
      )}
    </>
  );
}

function DemoBadge() {
  return (
    <span className='ml-1.5 text-[10px] text-warning'>{t('shell-demo')}</span>
  );
}

/**
 * USD sum with the "some coins weren't converted" caveat. The sum is shown
 * anyway (it's still the best number there is), but marked so a short total
 * isn't taken at face value.
 */
function UsdSum({ v, unvalued }: { v: number; unvalued: number }) {
  if (unvalued === 0) return <>{fmtUsd(v)}</>;
  return (
    <Hint text={t('positions-unvalued-coins-not-included', { unvalued })}>
      {fmtUsd(v)}*
    </Hint>
  );
}

/**
 * Account name: same naming as the trading page's account dropdown (user's
 * label, else the masked key). The label lives on GET /exchange-accounts, not
 * on the portfolio payload; while that list hasn't loaded, fall back to the
 * masked key the portfolio does carry.
 */
function accountName(
  a: AccountAssets['account'],
  rows: readonly ExchangeAccount[] | undefined,
): string {
  const row = rows?.find((r) => r.id === a.accountId);
  return row
    ? tradeAccountLabel(row)
    : a.apiKeyMasked || a.accountId.slice(0, 6);
}

function GroupRow({
  g,
  grandTotal,
  open,
  onToggle,
}: {
  g: ExchangeAssetGroup;
  grandTotal: number;
  open: boolean;
  onToggle: () => void;
}) {
  const meta = t('positions-accounts-coins', {
    accounts: g.accounts.length,
    coins: g.coins,
  });
  // Every account in the group failed: the sums are "unknown", not $0 —
  // showing $0.00 / 0% would read as "this exchange is empty"
  const known = g.failedAccounts < g.accounts.length;
  const usd = (v: number) => (known ? fmtUsd(v) : '—');
  const value = known ? (
    <UsdSum v={g.sums.value} unvalued={g.sums.unvalued} />
  ) : (
    '—'
  );
  const share =
    known && grandTotal > 0
      ? fmtPct((g.sums.value / grandTotal) * 100)
      : undefined;
  const failed =
    g.failedAccounts > 0
      ? t('positions-missing-account-unavailable-not-included', {
          missing: g.failedAccounts,
        })
      : undefined;
  const chevron = (
    <ChevronDown
      aria-hidden
      className={cn(
        'size-4 shrink-0 text-muted-foreground transition-transform',
        open && 'rotate-180',
      )}
    />
  );
  return (
    // The whole row is the toggle, not just the arrow; a real button so it's
    // reachable by keyboard
    <button
      type='button'
      aria-expanded={open}
      aria-label={`${exchangeName(g.exchange)} · ${open ? t('positions-collapse') : t('positions-expand')}`}
      onClick={onToggle}
      className='block w-full border-border border-b text-left hover:bg-secondary/40'
    >
      <div
        className={cn(
          'hidden items-center gap-2 px-3 py-3 font-mono text-[12px] md:grid',
          ASSETS_COLS,
        )}
      >
        <span className='min-w-0 font-sans'>
          <span className='font-semibold text-[13px]'>
            {exchangeName(g.exchange)}
          </span>
          {g.simulated && <DemoBadge />}
          <span className='ml-2 text-[11px] text-faint'>{meta}</span>
          {failed && (
            <span className='ml-2 text-[11px] text-warning'>{failed}</span>
          )}
        </span>
        {/* Different coins can't be summed in coin units: the total column
            stays empty on aggregate rows instead of repeating the USD value */}
        <span />
        <span className='text-right'>{usd(g.sums.available)}</span>
        <span className='text-right text-muted-foreground'>
          {usd(g.sums.frozen)}
        </span>
        <span className='text-right'>
          <span className='font-semibold'>{value}</span>
          {share && (
            <span className='block text-[10px] text-faint'>
              {t('positions-share-of-total', { pct: share })}
            </span>
          )}
        </span>
        {chevron}
      </div>
      <div className='flex items-center gap-2 p-3 md:hidden'>
        <div className='min-w-0 flex-1'>
          <div className='flex items-baseline justify-between gap-2'>
            <span className='truncate'>
              <span className='font-semibold text-[13px]'>
                {exchangeName(g.exchange)}
              </span>
              {g.simulated && <DemoBadge />}
            </span>
            <span className='shrink-0 font-mono font-semibold text-[13px]'>
              {value}
            </span>
          </div>
          <div className='mt-1 flex items-baseline justify-between gap-2 text-[11px] text-faint'>
            <span className={cn('truncate', failed && 'text-warning')}>
              {failed ?? meta}
            </span>
            <span className='shrink-0 font-mono'>
              {t('positions-avail-in-use', {
                available: usd(g.sums.available),
                frozen: usd(g.sums.frozen),
              })}
            </span>
          </div>
        </div>
        {chevron}
      </div>
    </button>
  );
}

function AccountRow({ a, name }: { a: AccountAssets; name: string }) {
  const label = (
    <>
      <span className='font-sans text-[12px]'>{name}</span>
      {a.account.readOnly && (
        <span className='ml-1.5 text-[10px] text-faint'>
          {t('exchange-read-only')}
        </span>
      )}
      {a.failed && (
        <span className='ml-2 font-sans text-[11px] text-warning'>
          {t('positions-balances-unavailable-reason', {
            reason: a.account.equityError
              ? EQUITY_ERROR_LABEL[a.account.equityError]
              : t('exchange-temporarily-unreachable'),
          })}
        </span>
      )}
    </>
  );
  const usd = (v: number) => (a.failed ? '—' : fmtUsd(v));
  return (
    <div className='border-border/60 border-b bg-secondary/20'>
      <div
        className={cn(
          'hidden items-center gap-2 px-3 py-2 font-mono text-[12px] text-muted-foreground md:grid',
          ASSETS_COLS,
        )}
      >
        <span className='min-w-0 truncate pl-4 text-foreground'>{label}</span>
        <span />
        <span className='text-right'>{usd(a.sums.available)}</span>
        <span className='text-right'>{usd(a.sums.frozen)}</span>
        <span className='text-right text-foreground'>
          {a.failed ? (
            '—'
          ) : (
            <UsdSum v={a.sums.value} unvalued={a.sums.unvalued} />
          )}
        </span>
        <span />
      </div>
      <div className='flex items-baseline justify-between gap-2 py-2 pr-3 pl-6 md:hidden'>
        <span className='min-w-0 truncate'>{label}</span>
        {!a.failed && (
          <span className='shrink-0 font-mono text-[12px]'>
            <UsdSum v={a.sums.value} unvalued={a.sums.unvalued} />
          </span>
        )}
      </div>
    </div>
  );
}

function CoinRow({
  exchange,
  balance,
}: {
  exchange: ExchangeId;
  balance: Balance;
}) {
  return (
    <div className='border-border/60 border-b'>
      <div
        className={cn(
          'hidden gap-2 px-3 py-2.5 font-mono text-[12px] md:grid',
          ASSETS_COLS,
        )}
      >
        {/* Indent lives inside the first cell, not as row padding: every
            level shares one grid, and different padding would shift the
            number columns out of line */}
        <span className='pl-8'>
          <CurrencyCell exchange={exchange} balance={balance} />
        </span>
        <span className='text-right'>{fmtQty(balance.total)}</span>
        <span className='text-right'>{fmtQty(balance.available)}</span>
        <span className='text-right text-muted-foreground'>
          {fmtQty(balance.frozen)}
        </span>
        <span className='text-right'>{orDash(balance.usdValue, fmtUsd)}</span>
        <span />
      </div>
      {/* Mobile: two-line card (coin + value, then amounts) */}
      <div className='py-2.5 pr-3 pl-10 md:hidden'>
        <div className='flex items-baseline justify-between gap-2 font-mono text-[12px]'>
          <span className='truncate'>
            <CurrencyCell exchange={exchange} balance={balance} />
          </span>
          <span className='shrink-0'>{orDash(balance.usdValue, fmtUsd)}</span>
        </div>
        <div className='mt-1 truncate text-right font-mono text-[11px] text-faint'>
          {t('positions-total-total-avail-available', {
            total: fmtQty(balance.total),
            available: fmtQty(balance.available),
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * Grouped by exchange (live and demo apart, see lib/asset-groups.ts); a group
 * expands to its accounts, each account lists its coins. Collapsed by
 * default: the first question here is "how is my money split across
 * exchanges", coin detail is one click away. Open state is per visit, not
 * persisted — it's a reading aid, not a setting.
 *
 * An account whose balances couldn't be fetched stays in its group as a row
 * that says so (and the group row counts it): a missing row looks exactly
 * like "this account has no money".
 */
function AssetsSection() {
  const { data, isPending, isError, refetch } = usePortfolio();
  const { data: accountRows } = useExchangeAccounts();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  useReportLoadError('assets-balances', t('shell-assets'), {
    isError,
    refetch,
  });
  if (isPending) {
    return (
      <div className='animate-pulse py-10 text-center text-[13px] text-faint'>
        {t('positions-loading-assets')}
      </div>
    );
  }
  if (isError) {
    return (
      <div className='py-10 text-center'>
        <LoadErrorLine
          label={t('positions-assets-unavailable-right-now')}
          onRetry={() => void refetch()}
        />
      </div>
    );
  }
  const groups = groupAssetsByExchange(data.accounts);
  const grandTotal = groups.reduce((s, g) => s + g.sums.value, 0);
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <>
      {groups.length === 0 ? (
        <Empty text={t('positions-no-assets')} />
      ) : (
        <>
          {/* Header only on desktop: mobile uses cards, with no columns to
              align */}
          <div
            className={cn(
              'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
              ASSETS_COLS,
            )}
          >
            <span>
              <Hint text={t('positions-usd-converted-at-each-coin-value')}>
                {t('positions-name-col')}
              </Hint>
            </span>
            <span className='text-right'>{t('positions-total')}</span>
            <span className='text-right'>{t('perp-available')}</span>
            <span className='text-right'>
              <Hint text={t('positions-held-open-orders-position-margin-etc')}>
                {t('positions-use')}
              </Hint>
            </span>
            <span className='text-right'>{t('positions-value-usd')}</span>
            <span />
          </div>
          {groups.map((g) => {
            const isOpen = open.has(g.key);
            return (
              <div key={g.key}>
                <GroupRow
                  g={g}
                  grandTotal={grandTotal}
                  open={isOpen}
                  onToggle={() => toggle(g.key)}
                />
                {isOpen &&
                  g.accounts.map((a) => (
                    <div key={a.account.accountId}>
                      <AccountRow
                        a={a}
                        name={accountName(a.account, accountRows)}
                      />
                      {a.balances.map((b) => (
                        <CoinRow
                          key={b.currency}
                          exchange={g.exchange}
                          balance={b}
                        />
                      ))}
                    </div>
                  ))}
              </div>
            );
          })}
        </>
      )}
    </>
  );
}

// ---------- Review ----------

/**
 * Long/short is shown as **the direction on the underlying**, the same
 * basis as the option positions panel (buy call / sell put = long, buy put /
 * sell call = short), with options also showing call/put. `side` is the
 * option position's holding side: printed as is, a bought put would show as
 * "多" (Long) and be read as bullish on the underlying.
 */
function SideTag({
  r,
}: {
  r: { marketType: string; symbol: string; side: 'long' | 'short' };
}) {
  const opt = r.marketType === 'option' ? parseOptionSymbol(r.symbol) : null;
  const bullish = isBullishOnUnderlying(r.side, opt?.isPut ?? false);
  return (
    <span
      className={cn('ml-1.5 text-[10px]', bullish ? 'text-up' : 'text-down')}
    >
      {bullish ? t('positions-long') : t('positions-short')}
      {opt ? `·${opt.kind}` : ''}
    </span>
  );
}

/**
 * How a close happened. The kinds used to be lumped together; users saw
 * "平仓价 —，盈亏 无法归因" (Close price —, PnL unattributable) and couldn't
 * tell missing data from genuinely no PnL:
 * - `settlement` is **expiry settlement**; PnL takes the exchange's booked
 *   value and is definite;
 * - `reconcile` is "we know it closed, not where" — the truly missing data.
 * `fill` gets no badge: having a fill is the default case.
 */
function CloseKindTag({
  kind,
  reset = false,
}: {
  kind: PositionCloseRow['closeKind'];
  /** Paper host: this close was the reset voiding the position (#1902) */
  reset?: boolean;
}) {
  if (reset && kind === 'reconcile') return <ResetClosedTag />;
  if (kind === 'settlement') {
    return (
      <Hint
        className='ml-1.5 text-[10px] text-muted-foreground'
        text={t('positions-contract-expired-settled-settlement-price-p')}
      >
        {t('order-settled-expiry')}
      </Hint>
    );
  }
  if (kind === 'reconcile') {
    return (
      <Hint
        className='ml-1.5 text-[10px] text-warning'
        text={t('positions-part-position-gone-exchange-but-matching')}
      >
        {t('positions-reconciled-out')}
      </Hint>
    );
  }
  return null;
}

/**
 * Paper host only (#1902): the reset voided this position — no fill, no
 * PnL. Replaces both the "reconciled out" badge and "PnL unattributable":
 * on the paper host we know exactly why the close has no fill
 * (lib/paper-reset-close.ts).
 */
function ResetClosedTag() {
  return (
    <Hint
      className='ml-1.5 text-[10px] text-muted-foreground'
      text={t('paper-reset-closed-tip')}
    >
      {t('paper-reset-closed')}
    </Hint>
  );
}

/**
 * The review row's instrument/summary (shared by both breakpoints, like the
 * positions table's SymbolCell/Sub). One row is one **position** (#1286):
 * perps also show the margin mode — cross and isolated on one contract are
 * two positions, and without it two rows look like a duplicate.
 */
function PositionSymbol({
  r,
  reset,
  note,
}: {
  r: PositionHistoryRow;
  reset: boolean;
  /**
   * Trade-note entry (#1985), right after the name: in the mobile card the
   * line truncates from the end, so the tags may go but the icon stays
   */
  note?: ReactNode;
}) {
  const kinds = new Set(r.closes.map((c) => c.closeKind));
  return (
    <>
      <span className='font-semibold'>{r.symbol}</span>
      {note}
      <SideTag r={r} />
      {r.marketType === 'perp' && (
        <span className='ml-1.5 text-[10px] text-faint'>
          {r.marginMode === 'isolated'
            ? t('positions-isolated')
            : t('positions-cross')}
        </span>
      )}
      {/* Lots of unknown origin are marked separately: their cost price is
          unknown, so their PnL necessarily can't be attributed */}
      {r.source === 'genesis' && (
        <span className='ml-1.5 text-[10px] text-warning'>
          {t('positions-unknown-origin')}
        </span>
      )}
      {kinds.has('settlement') && <CloseKindTag kind='settlement' />}
      {kinds.has('reconcile') && (
        <CloseKindTag kind='reconcile' reset={reset} />
      )}
    </>
  );
}

function PositionSub({ r }: { r: PositionHistoryRow }) {
  return (
    <span className='font-sans text-[10px] text-faint'>
      {tNodes('positions-v0-v1-held-v2-v3', {
        v0: MARKET_LABEL[r.marketType] ?? r.marketType,
        v1: exchangeName(r.exchange),
        v2: fmtDuration(r.holdingMs),
        v3: fmtWhen(r.closedAt),
      })}
    </span>
  );
}

/**
 * A position's exit price. Expiry settlement prints the **settlement index**
 * (USD), not a premium: averaged with premium closes it would mean nothing,
 * so a mixed option position shows — rather than a made-up blend.
 */
function positionClosePrice(r: PositionHistoryRow): string {
  const settled = r.closes.some((c) => c.closeKind === 'settlement');
  if (r.marketType === 'option' && settled) {
    const only = r.closes.length === 1 ? r.closes[0] : undefined;
    return only ? fmtClosePrice(only) : '—';
  }
  return fmtInstrumentPrice(r, r.closePrice);
}

/**
 * Expand toggle for a position's close orders. A real button (keyboard,
 * screen readers); `tap-area` for fingers.
 */
function ClosesToggle({
  r,
  open,
  controls,
  onToggle,
}: {
  r: PositionHistoryRow;
  open: boolean;
  /** id of the close rows it shows / hides */
  controls: string;
  onToggle: () => void;
}) {
  // The visible "N 笔平仓" stays the accessible name; the verb is added for
  // screen readers only (an aria-label would replace the count)
  return (
    <button
      type='button'
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className='tap-area ml-1.5 inline-flex items-center gap-0.5 align-middle text-[10px] text-primary'
    >
      <span className='sr-only'>
        {`${open ? t('positions-hide') : t('positions-show')} `}
      </span>
      {t('positions-closes-n', { n: r.closes.length })}
      <ChevronDown
        aria-hidden
        className={cn('size-3 transition-transform', open && 'rotate-180')}
      />
    </button>
  );
}

/**
 * A position's close orders (one row per close action, #781) — what the
 * review listed before #1286. Same columns as the position row on desktop,
 * a two-line card on small screens; PnL here is per close (fees included,
 * funding not: funding is per position).
 */
function CloseRows({
  r,
  id,
  reset,
}: {
  r: PositionHistoryRow;
  id: string;
  reset: boolean;
}) {
  return (
    <div
      id={id}
      className='divide-y divide-border border-border border-b bg-secondary/40'
    >
      {r.closes.map((c) => {
        const known = c.realizedPnlUsd !== undefined;
        const up = known && Number(c.realizedPnlUsd) >= 0;
        const tone = !known ? 'text-faint' : up ? 'text-up' : 'text-down';
        return (
          <div key={c.id}>
            <div className='hidden grid-cols-[1.6fr_repeat(5,1fr)] gap-2 px-3 py-2 font-mono text-[11px] md:grid md:items-center'>
              <span className='pl-4 font-sans text-faint'>
                {fmtWhen(c.closedAt)}
                {c.parts > 1 && (
                  <Hint
                    className='ml-1.5 text-[10px] text-faint'
                    text={t('positions-close-combines-parts-fill-lot-entries', {
                      parts: c.parts,
                    })}
                  >
                    {t('positions-parts-merged', { parts: c.parts })}
                  </Hint>
                )}
                <CloseKindTag kind={c.closeKind} reset={reset} />
              </span>
              <span className='text-right'>{fmtQty(c.qty)}</span>
              <span className='text-right'>
                {fmtInstrumentPrice(c, c.entryPrice)}
              </span>
              <span className='text-right'>
                {/* On settlement rows this cell is the settlement index (USD),
                    not the same kind of price as the entry price */}
                {c.closeKind === 'settlement' && c.marketType === 'option' ? (
                  <Hint
                    text={t('positions-underlying-index-price-settlement-usd')}
                  >
                    {fmtClosePrice(c)}
                  </Hint>
                ) : (
                  fmtClosePrice(c)
                )}
              </span>
              <span className='text-right text-muted-foreground'>
                {fmtDuration(c.holdingMs)}
              </span>
              <span className={cn('text-right', tone)}>
                <ClosePnlValue r={c} />
              </span>
            </div>
            <div className='flex items-baseline justify-between gap-2 px-3 py-2 text-[11px] md:hidden'>
              <span className='truncate text-faint'>
                {fmtWhen(c.closedAt)}
                <CloseKindTag kind={c.closeKind} reset={reset} />
              </span>
              <span className='shrink-0 font-mono'>
                {fmtQty(c.qty)} @ {fmtClosePrice(c)}
                <span className={cn('ml-2', tone)}>
                  <ClosePnlValue r={c} sheet />
                </span>
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * A mouse that can hover: only there does the review row get the hover card
 * and the hover-only "add a note" pen. iPad gets the desktop grid without
 * hover (Discussion #1980), so this is not the same as `md:`
 */
const HOVER_POINTER_QUERY = '(hover: hover) and (pointer: fine)';

/** Hover delay before the note card opens (Discussion #1980: ~400ms) */
const NOTE_HOVER_OPEN_MS = 400;
const NOTE_HOVER_CLOSE_MS = 150;

/** One review row (one fully closed position). Exported for its tests */
export function ReviewRow({
  r,
  reset = false,
}: {
  r: PositionHistoryRow;
  /** Paper host: voided by a reset (lib/paper-reset-close.ts) */
  reset?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const closesId = useId();
  const known = r.realizedPnlUsd !== undefined;
  const up = known && Number(r.realizedPnlUsd) >= 0;
  const tone = !known ? 'text-faint' : up ? 'text-up' : 'text-down';
  // A single close is the position itself: listing it again under the row
  // repeats every number, so there's nothing to expand
  const expandable = r.closes.length > 1;
  const toggle = expandable ? (
    <ClosesToggle
      r={r}
      open={open}
      controls={closesId}
      onToggle={() => setOpen((v) => !v)}
    />
  ) : null;
  // Clicking anywhere on the row expands it (mouse/touch convenience; the
  // keyboard path is the toggle button). Inner controls keep their own
  // click: the toggle itself, Hint triggers, the trade-note icon (its
  // Popover / sheet / editor stop their clicks), and the mobile PnL button —
  // whose Sheet is portaled, so its clicks bubble here through the React
  // tree from outside the row's DOM
  const onRowClick = (e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    if (!e.currentTarget.contains(target)) return;
    if (target.closest('button, a, [role="button"]')) return;
    setOpen((v) => !v);
  };
  const rowClick = expandable
    ? { onClick: onRowClick, className: 'cursor-pointer hover:bg-secondary/30' }
    : { onClick: undefined, className: '' };

  /*
   * Trade notes (#1985, Discussion #1980). The tappable entry is the icon
   * beside the name (Popover on the desktop grid, bottom sheet on phones);
   * hovering the desktop row with a mouse additionally previews the notes
   * in a HoverCard. Rows without notes get a hover-only pen on mouse devices
   * to add one after the fact; phone cards don't (kept at two lines).
   */
  const hasNotes = r.notes.length > 0;
  const canHover = useMediaQuery(HOVER_POINTER_QUERY);
  const subtitle = `${r.symbol} ${MARKET_LABEL[r.marketType] ?? r.marketType}`;
  const noteTarget = { kind: 'position', anchorLotId: r.id } as const;
  // The icon's own layers (Popover / sheet / editor): while one is open the
  // hover card stays shut — two copies of the same notes on top of each other
  const [noteLayerOpen, setNoteLayerOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  // Radix opens a HoverCard on the trigger's focus as well (React's onFocus
  // bubbles, so focusing any button in the row counts — and a tap on an
  // Android tablet focuses the button it lands on). Only a mouse that is
  // over the row may open it: touch pointerenters are already ignored by
  // Radix, focus is gated here
  const mouseOver = useRef(false);
  // Once the icon's layer has been used, the card waits for the pointer to
  // leave and come back: closing the Popover (Esc returns focus to the
  // icon, the mouse is still on the row) would otherwise pop the same notes
  // straight back up as a hover card
  const layerUsed = useRef(false);
  const trackPointer = (e: PointerEvent<HTMLDivElement>) => {
    mouseOver.current = e.pointerType !== 'touch';
  };
  const onNoteLayerChange = (layerOpen: boolean) => {
    setNoteLayerOpen(layerOpen);
    layerUsed.current = true;
    setHoverOpen(false);
  };
  const onHoverOpenChange = (next: boolean) =>
    setHoverOpen(
      next && hasNotes && canHover && mouseOver.current && !layerUsed.current,
    );

  return (
    <div>
      {/* —— Desktop: six columns. Always wrapped (no notes = never opens) so
          adding the first note doesn't remount the row under its editor —— */}
      <HoverCard
        open={hoverOpen && hasNotes && !noteLayerOpen}
        onOpenChange={onHoverOpenChange}
        openDelay={NOTE_HOVER_OPEN_MS}
        closeDelay={NOTE_HOVER_CLOSE_MS}
      >
        <HoverCardTrigger asChild>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: keyboard path is the toggle button inside; see onRowClick */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: same */}
          <div
            onClick={rowClick.onClick}
            onPointerEnter={(e) => {
              trackPointer(e);
              layerUsed.current = false;
            }}
            onPointerMove={trackPointer}
            onPointerLeave={() => {
              mouseOver.current = false;
            }}
            className={cn(
              'group hidden grid-cols-[1.6fr_repeat(5,1fr)] gap-2 border-border border-b p-3 font-mono text-[12px] md:grid md:items-center',
              rowClick.className,
            )}
          >
            <span>
              <PositionSymbol
                r={r}
                reset={reset}
                note={
                  <TradeNoteEntry
                    notes={r.notes}
                    target={noteTarget}
                    subtitle={subtitle}
                    // Without a hovering mouse there's no add pen at all:
                    // an invisible-until-hover button would be a blind tap
                    // target on an iPad
                    addable={canHover}
                    onOpenChange={onNoteLayerChange}
                    className={cn(
                      'ml-1.5',
                      !hasNotes &&
                        'opacity-0 focus-visible:opacity-100 group-hover:opacity-100',
                    )}
                  />
                }
              />
              {toggle}
              <br />
              <PositionSub r={r} />
            </span>
            <span className='text-right'>{fmtQty(r.qty)}</span>
            <span className='text-right'>
              {fmtInstrumentPrice(r, r.entryPrice)}
            </span>
            <span className='text-right'>{positionClosePrice(r)}</span>
            <span className='text-right text-muted-foreground'>
              {fmtDuration(r.holdingMs)}
            </span>
            <span className={cn('text-right', tone)}>
              {/* Unattributable positions say so explicitly, take part in no
                  stats, and don't show as 0 */}
              {reset ? (
                <span className='font-sans text-[11px]'>
                  {t('paper-reset-closed')}
                </span>
              ) : (
                <PositionPnlValue r={r} />
              )}
            </span>
          </div>
        </HoverCardTrigger>
        {/* Below the row from its left edge: clear of this row's PnL */}
        <HoverCardContent
          side='bottom'
          align='start'
          sideOffset={2}
          className='ml-3 w-80 font-sans'
        >
          <div className='mb-2 font-mono text-[11px] text-muted-foreground'>
            {subtitle}
          </div>
          <TradeNoteView notes={r.notes} compact />
        </HoverCardContent>
      </HoverCard>

      {/* —— Mobile: two-line card (same reason as the positions table);
          the PnL opens a bottom Sheet — there's no hover —— */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: keyboard path is the toggle button inside; see onRowClick */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: same */}
      <div
        onClick={rowClick.onClick}
        className={cn(
          'border-border border-b p-3 md:hidden',
          rowClick.className,
        )}
      >
        <div className='flex items-baseline justify-between gap-2 font-mono text-[13px]'>
          <span className='truncate'>
            <PositionSymbol
              r={r}
              reset={reset}
              note={
                <TradeNoteEntry
                  notes={r.notes}
                  target={noteTarget}
                  subtitle={subtitle}
                  className='ml-1.5'
                />
              }
            />
          </span>
          <span className={cn('shrink-0', tone)}>
            {reset ? t('paper-reset-closed') : <PositionPnlValue r={r} sheet />}
          </span>
        </div>
        <div className='mt-1 flex items-baseline justify-between gap-2 text-[11px] text-faint'>
          <span className='truncate'>
            <PositionSub r={r} />
          </span>
          <span className='shrink-0 font-mono'>
            {fmtQty(r.qty)} · {fmtInstrumentPrice(r, r.entryPrice)} →{' '}
            {positionClosePrice(r)}
          </span>
        </div>
        {toggle && <div className='mt-1'>{toggle}</div>}
      </div>
      {expandable && open && <CloseRows r={r} id={closesId} reset={reset} />}
    </div>
  );
}

/**
 * Review rows used to have two links, "开仓委托 / 平仓委托" (Open order /
 * Close order) (clicking jumped to the "历史" (History) tab and highlighted
 * that order); hidden since #781. `HistoryTab`'s `focusOrderId` locating
 * ability stays; to restore, wire the ids back in (`openOrderId` on the
 * position, `closeOrderId` on its closes — still sent by the endpoint).
 */
function ReviewSection({
  market,
  range,
}: {
  market: MarketFilter;
  range: HistoryRange;
}) {
  const {
    data,
    isPending,
    isError,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = usePositionHistory({
    ...(market === 'all' ? {} : { marketType: market }),
    range,
  });
  const ranged = range.fromTs !== undefined || range.toTs !== undefined;
  const resets = useResetBoundaries();
  useReportLoadError('positions-review', t('positions-review'), {
    isError,
    refetch,
  });
  const stats = data?.pages[0]?.stats;
  const rows = data?.pages.flatMap((p) => p.rows) ?? [];
  // Both caveats belong to the stat cards: they say which samples the
  // numbers above leave out or under-count
  const warn = [
    unattributedNote(stats),
    stats && stats.fundingUnknown > 0
      ? t('positions-funding-unknown-perp-positions-pnl-excludes', {
          n: stats.fundingUnknown,
        })
      : null,
  ].filter((n): n is string => Boolean(n));

  return (
    <>
      <div className='border-input border-b p-3.5'>
        <div className='grid grid-cols-2 gap-3 md:grid-cols-4'>
          <Card
            label={t('positions-cumulative-realized-pnl')}
            value={<SignedUsdStat v={stats?.realizedPnlUsd} />}
            tone={
              stats && Number(stats.realizedPnlUsd) >= 0
                ? 'up'
                : stats
                  ? 'down'
                  : 'muted'
            }
            note={t('positions-incl-fees-funding')}
            tip={t('positions-realized-pnl-closed-pnl-fees-funding-p')}
          />
          {/* With an empty sample show — rather than "胜率 0%" (Win rate
              0%): the latter is a claim */}
          <Card
            label={t('positions-win-rate')}
            value={fmtPct(stats?.winRatePct)}
            note={
              stats
                ? t('positions-wins-w-losses-l', {
                    wins: stats.wins,
                    losses: stats.losses,
                  })
                : undefined
            }
          />
          <Card
            label={t('positions-avg-win-loss-ratio')}
            value={
              stats?.payoffRatio === undefined
                ? '—'
                : `${truncFixed(stats.payoffRatio, 2)}`
            }
            note={
              stats?.avgWinUsd && stats?.avgLossUsd ? (
                // The whole sentence is the trigger: the 10px amounts alone
                // are too small a tap target
                <ExactAmount
                  className='tap-area'
                  display={t('positions-avg-win-v0-avg-loss-v1', {
                    v0: fmtUsd(stats.avgWinUsd),
                    v1: fmtUsd(stats.avgLossUsd),
                  })}
                  exact={t('positions-avg-win-v0-avg-loss-v1', {
                    v0: fmtExactUsd(stats.avgWinUsd),
                    v1: fmtExactUsd(stats.avgLossUsd),
                  })}
                />
              ) : undefined
            }
          />
          <Card
            label={t('positions-attributed-positions')}
            value={stats ? String(stats.attributed) : '—'}
            warn={warn.length ? warn : undefined}
          />
        </div>
      </div>

      {isPending && (
        <div className='animate-pulse py-8 text-center text-[13px] text-faint'>
          {t('positions-loading-review')}
        </div>
      )}
      {isError && (
        <div className='py-8 text-center'>
          <LoadErrorLine
            label={t('positions-closed-trades-unavailable-right-now')}
            onRetry={() => void refetch()}
          />
        </div>
      )}
      {!isPending && !isError && rows.length === 0 && (
        <div className='py-8 text-center text-[13px] text-muted-foreground'>
          {ranged
            ? t('positions-nothing-in-this-date-range')
            : t('positions-no-closed-positions-yet')}
        </div>
      )}
      {rows.length > 0 && (
        <>
          <div className='flex items-center justify-end border-input border-b px-3 py-2'>
            <PageSizeSelect />
          </div>
          {/* Header only on desktop (same as the positions table) */}
          <div className='hidden grid-cols-[1.6fr_repeat(5,1fr)] gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid'>
            <span>{t('misc-instrument')}</span>
            <span className='text-right'>{t('order-quantity')}</span>
            <span className='text-right'>
              {t('positions-entry-price-short')}
            </span>
            <span className='text-right'>{t('positions-exit-price')}</span>
            <span className='text-right'>{t('positions-holding-time')}</span>
            <span className='text-right'>{t('positions-realized-pnl')}</span>
          </div>
          {rows.map((r) => (
            <ReviewRow key={r.id} r={r} reset={isResetClosed(r, resets)} />
          ))}
          {hasNextPage && (
            <button
              type='button'
              onClick={() => void fetchNextPage()}
              disabled={isFetchingNextPage}
              className='w-full py-3 text-center text-[12px] text-primary disabled:text-faint'
            >
              {isFetchingNextPage ? t('shell-loading') : t('order-load-more')}
            </button>
          )}
        </>
      )}
    </>
  );
}

// ---------- History ----------

/**
 * History tab: order history / fill history, plus an **attribution** toggle.
 *
 * Attribution decides whether "what orders did I place" counts orders placed
 * in the exchange's app. Both bases are valid, but it sets the denominator
 * of every number on this page, so it must be an explicit user choice with
 * its meaning spelled out next to the toggle — hidden as a server-side
 * default, users would think what they see is everything.
 */
function HistoryTab({
  market,
  range,
  focusOrderId,
}: {
  market: MarketFilter;
  range: HistoryRange;
  /**
   * The row to locate when arriving via "开仓委托 / 平仓委托" (Open order /
   * Close order) from positions/review.
   * Searched only within **already loaded pages**; no "keep paging
   * automatically until found": that would pull down dozens of pages of
   * history without the user asking. If not found, say so plainly and let
   * them keep loading.
   */
  focusOrderId?: string;
}) {
  const mt = market === 'all' ? undefined : market;
  const [view, setView] = useState<'orders' | 'fills'>(
    // When arriving with an order to find, default to the orders half
    focusOrderId ? 'orders' : 'fills',
  );
  const [attribution, setAttribution] = useState<FillAttribution>('hoko');
  // includeConditionals: dead conditional orders (plan orders rejected when
  // triggered, ones that never triggered before contract expiry, ones the
  // user canceled) are also merged into this timeline. The managed lists only
  // hold live rows; without this toggle, an SL leg that was hard-rejected and
  // never placed would be nowhere to be found in the entire UI — and that
  // means the position is unprotected
  const ordersQ = useActivityOrderHistory(mt, {
    includeConditionals: true,
    range,
  });
  const fillsQ = useActivityFills(mt, attribution, range);
  const ranged = range.fromTs !== undefined || range.toTs !== undefined;
  const orders = (ordersQ.data?.pages ?? []).flatMap((p) => p.orders);
  const orderConds = (ordersQ.data?.pages ?? []).flatMap(
    (p) => p.conditionals ?? [],
  );
  const fills = (fillsQ.data?.pages ?? []).flatMap((p) => p.fills);
  const focusMissing =
    focusOrderId !== undefined &&
    view === 'orders' &&
    !ordersQ.isPending &&
    !orders.some((o) => o.localOrderId === focusOrderId);

  return (
    <>
      <div className='flex flex-wrap items-center justify-between gap-2 border-input border-b px-3.5 py-2.5 text-[11px]'>
        {/* Sub-tab pills, the Origin toggle and the page-size select share
            one 28px touch height (pointer-coarse:min-h-7). tap-h's 40px made
            the selected pill's background a tall block on iPad / iPhone. */}
        <div className='flex gap-1'>
          {(
            [
              ['fills', t('positions-trade-history')],
              ['orders', t('positions-order-history')],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type='button'
              onClick={() => setView(k)}
              className={cn(
                'pointer-coarse:min-h-7 rounded-md px-2 py-1',
                view === k
                  ? 'bg-secondary text-foreground'
                  : 'text-muted-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <div className='flex flex-wrap items-center gap-3'>
          {view === 'fills' ? (
            <FillAttributionToggle
              value={attribution}
              onChange={setAttribution}
            />
          ) : (
            // The orders side can't fill in the other-client half (product
            // definition), so the scope must be stated
            <OrderHistoryScopeNote />
          )}
          <PageSizeSelect />
        </div>
      </div>
      <div className='px-3.5'>
        {view === 'orders' ? (
          ordersQ.isPending ? (
            <Empty text={t('shell-loading')} />
          ) : orders.length === 0 && orderConds.length === 0 ? (
            <Empty
              text={
                ranged
                  ? t('positions-nothing-in-this-date-range')
                  : t('positions-no-order-history')
              }
            />
          ) : (
            <>
              {focusMissing && (
                <div className='py-2 text-[11px] text-warning'>
                  {t('positions-order-has-not-paged-yet-historyid', {
                    id: `${focusOrderId?.slice(0, 8)}…`,
                  })}
                </div>
              )}
              <OrderHistoryTable
                rows={orders}
                conditionals={orderConds}
                highlightOrderId={focusOrderId}
                hasMore={ordersQ.hasNextPage}
                loadingMore={ordersQ.isFetchingNextPage}
                onLoadMore={() => void ordersQ.fetchNextPage()}
              />
            </>
          )
        ) : fillsQ.isPending ? (
          <Empty text={t('shell-loading')} />
        ) : fills.length === 0 ? (
          <Empty
            text={
              ranged
                ? t('positions-nothing-in-this-date-range')
                : t('positions-no-trade-history')
            }
          />
        ) : (
          <FillHistoryTable
            rows={fills}
            hasMore={fillsQ.hasNextPage}
            loadingMore={fillsQ.isFetchingNextPage}
            onLoadMore={() => void fillsQ.fetchNextPage()}
          />
        )}
      </div>
    </>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className='px-3.5 py-8 text-center text-[12px] text-muted-foreground'>
      {text}
    </div>
  );
}

// ---------- Page ----------

type MarketFilter = 'all' | 'perp' | 'option';
/** `extra` = the host's own tab (HOST.AssetsExtraTab; paper analysis) */
type AssetsTab = 'assets' | 'history' | 'review' | 'extra';

/**
 * Three tabs combined into one card, rather than three sections stacked
 * vertically.
 *
 * The problem with stacking isn't space; it's that they compete for the same
 * visual focus, and you never look at two at once. As tabs, only one table is
 * present at a time, so column widths can each follow their own semantics.
 *
 * ## Why there's no "持仓" (Positions) or "委托" (Orders) (#781)
 * This page changed from "仓位管理" (Position management) to "资产管理"
 * (Asset management): positions and in-flight orders exist on both trading
 * pages, where orders can be amended in place and TP/SL attached; here only
 * what the trading pages lack remains — per-exchange per-coin balances and
 * cross-product history and review. The summary cards' unrealized PnL stays:
 * it's one cross-exchange, cross-product number the trading pages can't give.
 *
 * The product switch and the date range sit at the end of the tab row: they
 * only apply to the tabs (the summary cards ignore both), so they belong
 * with the tabs rather than up by the page title, where they read as
 * filtering the whole page. Tabs pick "which kind of data", the two filters
 * "which slice of it"; the state lives here so switching tabs keeps them.
 * The "资产" (Assets) tab lists balances by coin — neither by product nor
 * by date — so both are hidden there. Too narrow for one row (phones), they
 * drop to their own row under the tabs.
 */
const AssetsSummary = HOST.AssetsSummary;
const ExtraTab = HOST.AssetsExtraTab;
const useResetBoundaries = HOST.useResetBoundaries;

export function AssetsPage() {
  const [market, setMarket] = useState<MarketFilter>('all');
  const [tab, setTab] = useState<AssetsTab>('assets');
  const [days, setDays] = useState<HistoryDays | null>(null);
  const range = rangeOfDays(days);

  const tabs = [
    { key: 'assets' as const, label: t('shell-assets') },
    { key: 'history' as const, label: t('positions-history') },
    { key: 'review' as const, label: t('positions-review') },
    ...(ExtraTab ? [{ key: 'extra' as const, label: ExtraTab.label() }] : []),
  ];

  const filters =
    // The extra tab (paper analysis) has its own round selector and is
    // neither by product nor by date range
    tab === 'assets' || tab === 'extra' ? null : (
      <>
        <HistoryRangePicker value={days} onChange={setDays} />
        <div className='flex gap-0.5 rounded-md bg-secondary/60 p-0.5 text-[11px]'>
          {(
            [
              ['all', t('misc-all')],
              ['perp', t('order-perp')],
              ['option', t('shell-options')],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type='button'
              onClick={() => setMarket(k)}
              className={cn(
                // 28px on touch, the height of the date button beside it
                // (tap-h's 40px would make the selected pill a tall block)
                'pointer-coarse:min-h-6 rounded px-2.5 py-0.5',
                market === k
                  ? 'bg-card text-foreground'
                  : 'text-muted-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </>
    );

  return (
    <div className='mx-auto flex max-w-7xl flex-col gap-4 px-3 py-4 md:px-6'>
      {/* Summary bar when multiple sections fail at once (not shown for a
          single failure; just the in-place line) */}
      <PageLoadAlert />
      <h1 className='font-semibold text-[18px]'>{t('positions-assets')}</h1>
      {/* The paper host swaps the cross-account totals for its one wallet
          (host-edition.tsx): both paper accounts share it, so summing
          accounts would count it twice */}
      {AssetsSummary ? <AssetsSummary /> : <SummaryCards />}
      <div className='rounded-lg border border-input bg-card'>
        <div className='flex items-end gap-1 border-input border-b px-3'>
          {tabs.map((item) => (
            <button
              key={item.key}
              type='button'
              onClick={() => setTab(item.key)}
              className={cn(
                '-mb-px border-b-2 px-3 py-2.5 text-[13px]',
                tab === item.key
                  ? 'border-primary font-semibold text-foreground'
                  : 'border-transparent text-muted-foreground',
              )}
            >
              {item.label}
            </button>
          ))}
          {filters && (
            <div className='ml-auto hidden items-center gap-2 self-center py-1.5 sm:flex'>
              {filters}
            </div>
          )}
        </div>
        {filters && (
          <div className='flex items-center justify-between gap-2 border-input border-b px-3 py-2 sm:hidden'>
            {filters}
          </div>
        )}
        {tab === 'assets' && <AssetsSection />}
        {tab === 'history' && <HistoryTab market={market} range={range} />}
        {tab === 'review' && <ReviewSection market={market} range={range} />}
        {tab === 'extra' && ExtraTab && <ExtraTab.Component />}
      </div>
    </div>
  );
}
