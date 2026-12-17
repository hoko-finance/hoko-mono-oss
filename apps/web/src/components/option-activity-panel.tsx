import {
  type ActivityOrder,
  type ConditionalOrderView,
  type ExchangeId,
  type FillAttribution,
  isBreakevenBackstop,
  isPremiumAxisSource,
  legFavorableUp,
  type OptionPanelPosition,
  type Order,
  type Position,
  trailingEffectiveFloor,
  trailingTriggerLevel,
} from '@hoko/schemas';
import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Check, Copy, Info, Pencil, RefreshCw } from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ActionHeader,
  CardActionItems,
  CardActions,
  CardButton,
  CardChip,
  CardField,
  CardFields,
  Cell,
  CHIP_SIZE,
  ExchangeTag,
  LabelHint,
  OrderCard,
  ScrollXHints,
  TabScrollX,
} from '@/components/activity-layout';
import {
  FillHistoryTable,
  OrderHistoryTable,
} from '@/components/activity-tables';
import { AmendOrderDialog } from '@/components/amend-order-dialog';
import { ClosePositionDialog } from '@/components/close-position-dialog';
import { ConfirmDetail } from '@/components/confirm-detail';
import {
  FillAttributionToggle,
  OrderHistoryScopeNote,
} from '@/components/fill-attribution-toggle';
import { Hint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import { OptionCloseAllDetail } from '@/components/option-close-all-detail';
import {
  isAmendablePlanLeg,
  OptionPlanAmendDialog,
} from '@/components/option-plan-amend-dialog';
import { OptionRatioHintBody } from '@/components/option-ratio-hint';
import { PageSizeBar } from '@/components/page-size-select';
import {
  RealizedPnlHintBody,
  RealizedPnlSheet,
  realizedPnlBreakdown,
} from '@/components/realized-pnl';
import { InfoTip } from '@/components/stat-row';
import { SyncCountdown } from '@/components/sync-countdown';
import { AmendConditionalDialog } from '@/components/tpsl/amend-conditional-dialog';
import { OptionProtectionSetDialog } from '@/components/tpsl/option-protection-set-pane';
import { TradeNoteEntry, useTradeNoteAddAction } from '@/components/trade-note';
import { TtlRemaining, ttlHintText } from '@/components/ttl-remaining';
import {
  useOptionInstrument,
  useOptionWholeContracts,
} from '@/hooks/use-option-market';
import { currentLang, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  invalidateActivity,
  useActivityFills,
  useActivityOpenOrders,
  useActivityOrderHistory,
  useOptionTriggerOrders,
} from '@/lib/activity';
import { useCancelTriggerOrder } from '@/lib/activity-actions';
import { api, queryInit } from '@/lib/api';
import {
  fixedLegFloorSuffix,
  fixedLegFloorTip,
} from '@/lib/breakeven-floor-hint';
import {
  CONDITIONAL_KIND_TEXT,
  CONDITIONAL_STATUS_TEXT,
  conditionalFailReason,
  conditionalKindText,
  triggerSourceLabel,
} from '@/lib/conditional-rows';
import { fmtDateSecond } from '@/lib/display-time';
import { EXCHANGES } from '@/lib/exchanges';
import { LoadErrorLine, useReportLoadError } from '@/lib/load-errors';
import {
  decStr,
  fmtMarkPx,
  fmtPnlAmt,
  fmtPremiumAmt,
  fmtPx,
  fmtQty,
  fmtSignedPnl,
  isBullishOnUnderlying,
  parseOptionExpiryTs,
  parseOptionSymbol,
} from '@/lib/option-format';
import type { CloseOptionPositionRequest } from '@/lib/option-orders';
import {
  OPEN_ORDER_STATUS_TEXT,
  useAmendOptionOrder,
  useCancelOptionOrder,
  useCloseOptionPosition,
} from '@/lib/option-orders';
import {
  optionMarketCloseVars,
  optionPositionQtyText,
  pendingCloseBaseQty,
  pendingCloseOrders,
} from '@/lib/option-position-close';
import { optionRowTpslEditTarget } from '@/lib/option-row-tpsl';
import {
  groupPlatformCondByOrder,
  type OrderSubTab,
  platformOrderSubTab,
} from '@/lib/order-subtabs';
import {
  premiumDecayInForceNotice,
  summaryHasPremiumSlExposure,
} from '@/lib/tpsl-templates';
import { truncFixed, truncTo } from '@/lib/truncate';
import { usePageSize } from '@/stores/ui';

/**
 * Shared "当前委托 / 当前仓位" (Open orders / Positions) panel at the bottom
 * of the option page (mounted by both the simple and pro editions).
 * Orders and positions are account-level data, not tied to an edition, and
 * **not tied to an exchange** either: neither endpoint takes an exchange
 * parameter; they return rows for all of the user's active accounts, each
 * carrying its exchange (a column in the table). Whichever order exchange is
 * selected at the top of the page doesn't affect this — placed orders show
 * regardless.
 * Orders come from GET /options/open-orders (open orders in the local
 * orders table), positions from GET /options/positions (local snapshot);
 * neither hits the exchange live. Reconciliation with the exchange is done
 * by the server's "auto-sync on staleness + scheduled fallback" and the
 * panel's "同步" (Sync) button (POST /options/sync); the header shows when
 * the data was updated.
 * Small screens get a bottom-pinned pill entry: shown when there are
 * orders/positions and the panel isn't in the viewport; tapping scrolls to
 * the panel.
 *
 * "当前委托" (Open orders) has four subtabs ("限价|市价 / 计划委托 / 止盈止损 /
 * 移动·追踪" (Limit|Market / Plan / TP/SL / Trailing·Chase)), same
 * definition as the perp panel (classification criteria in
 * lib/order-subtabs.ts). The former sibling "条件单" (Conditional orders)
 * tab was merged into the last three — entry triggers, timed closes and
 * TP/SL legs were mixed in one table interleaved by time, so canceling one
 * stop-loss meant digging through entry triggers first.
 */

export const OPTION_ACTIVITY_ANCHOR = 'option-activity-panel';

/**
 * Navigation entry for "查看当前委托" (View open orders) in the order
 * success view (the panel is at the bottom of the same page)
 */
export function scrollToOptionActivity() {
  const el = document.getElementById(OPTION_ACTIVITY_ANCHOR);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  // In some environments (headless / reduced motion) smooth produces no
  // scroll at all: if still not in view shortly after, jump directly
  setTimeout(() => {
    const r = el.getBoundingClientRect();
    if (r.top > window.innerHeight || r.bottom < 0) {
      el.scrollIntoView({ block: 'start' });
    }
  }, 600);
}

/**
 * Open orders (polls the local orders table every 10s; requests don't hit
 * the exchange): fills/cancels of resting orders happen on the exchange
 * side and converge locally through server sync (auto on staleness +
 * scheduled fallback + manual button).
 */
export function useOptionOpenOrders() {
  const q = useActivityOpenOrders('option');
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;

  /**
   * The unified endpoint is cursor-paginated, but this panel **doesn't
   * paginate** (no "load more" control). So subsequent pages are fetched
   * automatically here — otherwise with more than one page (50) of open
   * orders, the extras would silently vanish: no paging entry, no hint, and
   * users would just think the orders weren't placed. Open orders are
   * naturally bounded (exchanges cap resting orders per account), so
   * fetching them all is safe.
   */
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const first = q.data?.pages[0];
  const orders = (q.data?.pages ?? [])
    .flatMap((p) => p.orders)
    // Rows without an exchange id (placement in flight / process
    // interrupted) can't be canceled or amended, so they stay off the panel
    // — this panel's cancel/amend buttons don't check hasExchangeId, so
    // showing them would mean buttons that always fail.
    // This filter used to be on the server (the isNotNull predicate on
    // `/options/open-orders`); since the endpoints were unified, each
    // caller decides: the position management page shows them with buttons
    // disabled, here they stay hidden.
    .filter((o) => o.hasExchangeId);
  /**
   * Every open order's id, **unfiltered** (rows without an exchange id are
   * still filling as far as their legs go), and `undefined` while it can't
   * be complete (failed, more pages coming, server-side read error): the TP/SL
   * rows route an order-scoped leg to the protection set only when its order
   * is known not to be open (`optionRowTpslEditTarget`)
   */
  const openIds =
    q.data && !q.isError && !hasNextPage && !first?.error
      ? new Set(
          q.data.pages.flatMap((p) => p.orders.map((o) => o.localOrderId)),
        )
      : undefined;
  return { ...q, data: first ? { ...first, orders } : undefined, openIds };
}

/**
 * Current positions (polls the local snapshot every 10s, same cadence as
 * orders; same sync mechanism as above)
 */
function useOptionPositions() {
  return useQuery({
    queryKey: ['option-positions'],
    queryFn: async ({ signal }) => {
      const res = await api.options.positions.$get({}, queryInit(signal));
      if (!res.ok) throw new Error(t('option-failed-load-positions'));
      return res.json();
    },
    refetchInterval: 10_000,
    staleTime: 5_000,
  });
}

/**
 * Platform-side conditional orders (10s polling): entry triggers / timed
 * closes / TP/SL legs, monitored and executed by the engine. The panel lets
 * users see "whether protection is in place", and cancel entry/timed orders
 * before they trigger.
 */
function useConditionalOrders() {
  // Includes rows terminated in the last 24h (see terminatedSide); the
  // variant is consolidated in useOptionTriggerOrders, sharing one cache
  // with the dialogs. Without it, a user's plan order disappears entirely
  // once rejected
  const q = useOptionTriggerOrders();
  // The unified endpoint returns two arrays; options only have the platform
  // side (exchange-side plan orders currently exist only for perps). Keep
  // the `items` field name so the rendering and cancel entries below don't
  // change
  return {
    ...q,
    data: q.data
      ? { items: q.data.platformSide, terminated: q.data.terminatedSide ?? [] }
      : undefined,
  };
}

/**
 * Settlement history (cursor-paginated, 60s polling): at option expiry the
 * exchange cancels orders and settles at the settlement price, and the
 * position row disappears from the snapshot — this tab gives that
 * settlement PnL somewhere to be seen (the server backfills it from the
 * exchange's settlement history into the DB; reads the local table). It
 * changes "once a day at 08:00 UTC", so it doesn't join the other tabs'
 * 10s polling.
 */
function useOptionSettlements() {
  // Rows per page is a global setting (see lib/page-size.ts); it goes into
  // the queryKey for the same reason as other paginated lists
  const limit = usePageSize();
  return useInfiniteQuery({
    queryKey: ['option-settlements', limit],
    queryFn: async ({ signal, pageParam }) => {
      const res = await api.options.settlements.$get(
        {
          query: {
            ...(pageParam ? { cursor: pageParam } : {}),
            limit: String(limit),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('option-failed-load-settled-records'));
      return res.json();
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
}

/**
 * Manual sync: force bypasses server throttling, reconciles all syncable
 * accounts with the exchanges immediately, then refreshes both lists. A 200
 * response carrying an error (not bound / key invalid etc.) is also thrown
 * as a failure, with copy chosen by code.
 */
function useSyncOptionActivity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await api.options.sync.$post();
      // Rate-limit 429 isn't declared in OpenAPI, so widen the type
      const status: number = res.status;
      const body = await res.json().catch(() => undefined);
      if (!res.ok || !body) {
        throw new Error(
          status === 429
            ? t('option-syncing-too-often-please-try-again')
            : t('option-sync-failed-please-try-again-shortly'),
        );
      }
      if (body.error) {
        // Attach the deterministic short code: the collapsed copy treats
        // "will fix itself in a moment" and "we rejected this contract" the
        // same, so users at least need to be able to report this code to us.
        // A 500 ack only has the error field (union type), so probe the
        // field before reading it
        const code = 'errorDetail' in body ? body.errorDetail : undefined;
        const detail = code ? t('option-code', { code }) : '';
        throw new Error(
          `${ACTIVITY_ERROR_TEXT[body.error] ?? t('option-sync-failed-please-try-again-shortly')}${detail}`,
        );
      }
      return body;
    },
    onSettled: () => {
      invalidateActivity(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['option-positions'] });
    },
  });
}

/**
 * Reason code for orders/positions unavailable (error) or sync failure
 * (syncError) → user-readable copy, shared by both tabs and the sync
 * button: same cause, same copy (invalid_key always points to rebinding,
 * ip_rejected to adding the allowlist).
 * Credential decryption failure isn't here — that's a server fault, the
 * whole endpoint returns 500, handled by StatusRow's generic load failure
 * + retry.
 */
const ACTIVITY_ERROR_TEXT: Record<string, string> = {
  exchange_not_supported: t('option-exchange-cannot-sync-hoko-yet-okx'),
  no_exchange_account: t(
    'option-no-tradable-account-connected-orders-positions',
  ),
  trade_permission_missing: t('perp-connected-api-key-lacks-trade-permission'),
  invalid_key: t('perp-api-key-no-longer-valid-connect'),
  // The key is fine, rebinding won't help (Issue #407); the egress IP list
  // is in the notice bar at the top of the workspace
  ip_rejected: t('option-exchange-rejected-hokos-server-ip-add'),
  exchange_unavailable: t(
    'option-exchange-temporarily-unavailable-retry-automatically',
  ),
};

/**
 * Exchange id → display name (okx → OKX); the binding page's list is the
 * single source of truth
 */
const EXCHANGE_NAMES: Record<string, string> = Object.fromEntries(
  EXCHANGES.map((e) => [e.id, e.name]),
);

/**
 * Exchanges where Hoko can cancel/amend/close (same definition as the
 * server; anything not in this list gets 501). Rows from other exchanges
 * are display-only: until the adapter's private order APIs are wired,
 * buttons would only error.
 */
const ACTIONABLE_EXCHANGES: readonly string[] = ['okx', 'deribit'];

/**
 * Placeholder in the actions column for non-actionable rows: explains why,
 * so users don't think the buttons are missing
 */
function NotActionable({ exchange }: { exchange: string }) {
  return (
    <Hint
      className='text-faint'
      text={t('option-orders-positions-exchange-view-only-now', {
        exchange: EXCHANGE_NAMES[exchange] ?? exchange,
      })}
    >
      {t('option-actions-not-supported-yet')}
    </Hint>
  );
}

/**
 * Order/fill value = price × quantity; unit follows the margin basis (USD
 * 2 decimals, coin 6)
 */
function fmtValue(px: string | undefined, qty: string, unit: string): string {
  const n = Number(px) * Number(qty);
  if (!Number.isFinite(n) || !(Number(px) > 0)) return '—';
  const dp = unit === 'USD' ? 2 : 6;
  return truncTo(n, dp).toLocaleString('en-US', {
    maximumFractionDigits: dp,
  });
}

/** No-value placeholder "—" carries no unit; only values get one */
function withUnit(v: string, unit: string): string {
  return v === '—' ? v : `${v} ${unit}`;
}

/**
 * Order time includes the year, to the second: long-dated option orders
 * can span years, and second granularity orders cancel/replace sequences
 */
function fmtTime(ts: number): string {
  if (!ts) return '—';
  return fmtDateSecond(ts);
}

/**
 * Unified placeholder row for loading / failure / empty states (shared by
 * all tabs).
 *
 * The failure state also registers in the page's load-failure summary
 * (`reportLabel`): registration happens here rather than at the top of the
 * panel because only the current tab's StatusRow is rendered — registration
 * and deregistration naturally follow visibility, so failures of tabs the
 * user never opened don't count toward the top summary bar.
 */
function StatusRow({
  isPending,
  isError,
  refetch,
  errorText,
  emptyText,
  isEmpty,
  reportLabel,
}: {
  isPending: boolean;
  isError: boolean;
  refetch: () => void;
  errorText?: string;
  emptyText: string;
  isEmpty: boolean;
  /** Current tab name, listed in the top summary bar */
  reportLabel: string;
}) {
  useReportLoadError('option-activity', reportLabel, { isError, refetch });
  if (isPending) {
    return (
      <div className='animate-pulse py-6 text-center text-faint text-xs'>
        {t('shell-loading')}
      </div>
    );
  }
  if (isError) {
    return (
      <div className='py-6 text-center'>
        <LoadErrorLine onRetry={refetch} />
      </div>
    );
  }
  if (errorText) {
    return (
      <div className='py-6 text-center text-muted-foreground text-xs'>
        {errorText}
        {/* Account-type problems are all solved on the binding page, so
            point the way */}
        {errorText.includes(t('option-connect')) && (
          <>
            {' '}
            <Link to='/api-binding' className='text-primary'>
              {t('option-connect-exchange')}
            </Link>
          </>
        )}
      </div>
    );
  }
  if (isEmpty) {
    return (
      <div className='py-6 text-center text-muted-foreground text-xs'>
        {emptyText}
      </div>
    );
  }
  return null;
}

/**
 * "Filled X | Ordered X" stacked cell (avg fill price | order price, filled
 * qty | order qty, filled value | order value). Same order as the column
 * header, and **font size follows the number, not the row**: the order
 * value is the cell's main value (normal size, below), the filled value is
 * small grey text above. Definition identical word for word to the perp
 * panel's three stacked columns — swapping primary/secondary for the same
 * number between two tables makes users relearn it on every tab switch.
 */
function StackedCell({ top, bottom }: { top: ReactNode; bottom: ReactNode }) {
  return (
    <span>
      <span className='text-[10px] text-faint'>{top}</span>
      <br />
      {bottom}
    </span>
  );
}

/**
 * Id cell: the exchange order ID is abbreviated to "first 3…last 3", the
 * full ID taken via the copy icon (the hover title still shows it all).
 * After a successful copy the icon becomes a check mark, reverting after 3
 * seconds.
 */
function OrderIdCopy({ orderId }: { orderId: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const short =
    orderId.length > 9
      ? `${orderId.slice(0, 3)}...${orderId.slice(-3)}`
      : orderId;
  return (
    <span className='inline-flex items-center gap-1'>
      <Hint text={orderId} className='font-mono'>
        {short}
      </Hint>
      <button
        type='button'
        aria-label={copied ? t('misc-copied') : t('option-copy-order-id')}
        onClick={() => {
          void navigator.clipboard?.writeText(orderId).catch(() => {});
          setCopied(true);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 3000);
        }}
        className='text-faint hover:text-primary'
      >
        {copied ? (
          <Check size={11} className='text-success' />
        ) : (
          <Copy size={11} />
        )}
      </button>
    </span>
  );
}

/**
 * Contract↔base converter: shows contracts (same basis as the exchange
 * App), multiplier from instrument rules (static, cached 5 minutes, same
 * source as the amend dialog). When rules haven't arrived / can't be
 * fetched, falls back to coin units — read-only rows from exchanges other
 * than OKX/Deribit have no instrument-rules API, and coin is the only
 * computable basis.
 */
function useOptionLots(exchange: ExchangeId, symbol: string, asset: string) {
  const instQ = useOptionInstrument(exchange, symbol);
  const ctMult =
    Number(instQ.data?.contractMultiplier) > 0
      ? Number(instQ.data?.contractMultiplier)
      : 0;
  const unit = ctMult > 0 ? t('order-contracts-unit') : asset;
  return {
    unit,
    toLots: (v: string) =>
      `${ctMult > 0 ? fmtQty(decStr(Number(v) / ctMult)) : fmtQty(v)} ${unit}`,
  };
}

/**
 * ## Alignment: data and headers in both the open orders / positions tables
 * are left-aligned
 *
 * Except the trailing "操作" (Actions) column — it stays pinned to the
 * scroll viewport's right edge, and its positioning dictates right
 * alignment. The definition (along with the fixed column widths +
 * horizontal scrolling below, primary/secondary in stacked columns, cards
 * on small screens) all follows the perp panel, whose comments are
 * authoritative: a user switching between the "合约" (Perps) and "期权"
 * (Options) tabs should see two data sets in one table, not two layouts.
 */

/**
 * Column widths of the open orders table's content area (eight columns,
 * excluding actions — the actions column is carved out by the outer grid,
 * see `ORDERS_OUTER_COLS`).
 *
 * **Fixed widths + horizontal scrolling**, never squeezing numbers away:
 * option contract codes (BTC-26SEP25-60000-C) are twice as long as perp
 * pairs, plus three stacked columns; fr flexible columns at normal viewport
 * widths would truncate prices — and a truncated price is more dangerous
 * than none.
 */
const ORDERS_CONTENT_COLS =
  'grid-cols-[1.9fr_1.2fr_0.6fr_0.6fr_1fr_1fr_1.05fr_1fr]';

/**
 * Outer grid: content area (the eight columns above) + actions column, just
 * two tracks. Split into two layers so hover highlighting doesn't stack
 * colors (the always-present opaque `bg-card` of the actions column hides
 * the columns sliding behind it); reasons identical to the perp panel's
 * `ACTIVE_ORDER_OUTER_COLS`, whose comment is authoritative.
 *
 * Wider than the perp side's 130px: this row has three **bordered** buttons,
 * and the TP/SL one also puts its state in the label. The width must fit
 * **the longest label** (each row is its own grid, so auto can't be used or
 * the header and rows misalign), with two widths by language (2026-10-16
 * user feedback: too much blank space on the left in Chinese; same as the
 * positions table's `POSITIONS_OUTER_COLS`). Measured natural widths of the
 * whole cell (incl. pl-2 / pr-3):
 * - Chinese: not set 184, ·near expiry 211, ·set / ·exchange 222 → track
 *   212 (cell 224);
 * - English: not set 192, · set 216, · exchange 247, · near expiry 255 →
 *   track 250 (cell 262).
 * Too narrow and the label wraps onto two lines inside the button.
 */
const ORDERS_ACTION_TRACK = currentLang() === 'zh' ? 212 : 250;
const ORDERS_OUTER_COLS =
  currentLang() === 'zh' ? 'grid-cols-[1fr_212px]' : 'grid-cols-[1fr_250px]';

/**
 * Actual width of the actions column = the track above + the 12px offset
 * by `-mr-3`; see `ScrollXHints`
 */
const ORDERS_ACTION_W = ORDERS_ACTION_TRACK + 12;

/**
 * Minimum width of the wide-screen open orders table: scroll horizontally
 * when short, never compress or truncate (same criterion as above)
 */
const ORDERS_MIN_W = 'md:min-w-[1240px]';

/**
 * One open-order row: a card on small screens (skeleton in `OrderCard`,
 * shared with the perp panel), an eight-column horizontally scrolling table
 * row on wide screens.
 *
 * Small screens used to be a table too — a 1000px-wide table squeezed into
 * a 375px screen, with the cancel button two screens away. The card holds
 * only the cells users actually look at on phones (order price / order qty
 * / filled qty / avg fill price); derivable numbers like value are left to
 * wide screens.
 */
function OptionOrderRow({
  order: o,
  highlighted,
  busy,
  onAmend,
  onCancel,
}: {
  order: ActivityOrder;
  /** The row just placed: whole row lightly highlighted + a small chip */
  highlighted: boolean;
  /**
   * Cancel/amend request in flight: buttons disabled (the panel shares one
   * mutation)
   */
  busy: boolean;
  onAmend: () => void;
  onCancel: () => void;
}) {
  const s = parseOptionSymbol(o.ref.symbol);
  const actionable = ACTIONABLE_EXCHANGES.includes(o.ref.exchange);
  /** Trade note (#1984): written on this order's layer */
  const noteTarget = { kind: 'order' as const, orderId: o.localOrderId };
  const notes = o.note ? [o.note] : undefined;
  const { toLots } = useOptionLots(o.ref.exchange, o.ref.symbol, s.asset);
  /** What the note is about, shown above the editor (the premium's unit) */
  const noteFacts = [
    {
      label: t('trade-note-fact-order-price'),
      value: o.price ? `${fmtPx(o.price)} ${s.unit}` : t('order-market'),
    },
    { label: t('trade-note-fact-order-qty'), value: toLots(o.quantity) },
    {
      label: t('trade-note-fact-order-value'),
      value: `${fmtValue(o.price, o.quantity, s.unit)} ${s.unit}`,
    },
  ];
  const note = useTradeNoteAddAction(
    noteTarget,
    notes,
    o.ref.symbol,
    noteFacts,
  );
  // Near-expiry reminder for surviving legs: an untriggered premium
  // stop-loss + the contract entering the decay warning window
  const decayNotice = summaryHasPremiumSlExposure(o.tpsl)
    ? premiumDecayInForceNotice(parseOptionExpiryTs(o.ref.symbol))
    : undefined;
  /**
   * Order type takes **the tab the user picked at the time** (`orderType`)
   * rather than `type`: option market orders are also limit at the exchange
   * layer, so printing by `type` shows "限价" (Limit) for the whole column.
   * Historical rows from before this column launched lack it and fall back
   * to `type` (those rows can only be limit).
   */
  const isMarket = (o.orderType ?? o.type) === 'market';
  const buy = o.side === 'buy';
  /**
   * Only opening (buy) orders have protection to speak of; sell orders are
   * close / placed-on-behalf orders.
   *
   * **No TP/SL action on an open order** (#1492 stage 7, decision d): option
   * TP/SL is edited per position, and an order that hasn't filled has no
   * position to edit — adding protection or switching strategy before the
   * fill is gone. Legs attached at entry are still listed under the
   * "止盈止损" (TP/SL) tab, where each leg can be amended or cancelled. What
   * remains here is the state: the wide-screen actions column shows it as a
   * label (with the near-expiry reminder on its hint), the card as a chip.
   */
  const tpslLabel = o.tpsl?.exchangeAttached
    ? t('option-tp-sl-exchange')
    : o.tpsl?.legs.length
      ? decayNotice
        ? t('option-tp-sl-near-expiry')
        : t('option-tp-sl-set')
      : undefined;
  /**
   * Protection state on the card's chip row; not shown when no leg is
   * attached (that's the default state, not worth a chip)
   */
  const tpslState = o.tpsl?.exchangeAttached
    ? t('option-tp-sl-exchange')
    : o.tpsl?.legs.length
      ? t('option-tp-sl-set')
      : undefined;
  /**
   * What "交易所" (exchange) in the label means. The per-order dialog said
   * it until #1492 stage 7 removed it: the label only proves the exchange
   * accepted the TP/SL at order time — Hoko has no algo reconciliation, so
   * it can't see a later fire or cancel, nor amend or cancel it. Without
   * this the label reads as "protection is still there".
   */
  const exchangeHint = o.tpsl?.exchangeAttached
    ? t('option-tp-sl-exchange-hint')
    : undefined;
  return (
    <div
      className={`border-border/60 border-b last:border-0 ${
        highlighted ? 'bg-accent/60' : ''
      }`}
    >
      {/* Small screens: card (skeleton shared with the perp panel, see
          OrderCard) */}
      <OrderCard
        name={
          <>
            {o.ref.symbol}
            {/* Not actionable = no action row to hold "添加笔记": the dim
                pen beside the name is the entry then */}
            <TradeNoteEntry
              opensEditor
              facts={noteFacts}
              notes={notes}
              target={noteTarget}
              subtitle={o.ref.symbol}
              addable={!actionable}
              className='ml-2'
            />
          </>
        }
        nameOwnLine
        /* Prefer the real exchange-side order time (from reconciliation
           read-back); before reconciliation fall back to the local storage
           time — they aren't the same time source, see
           activityOrder.exchangeCreatedTs */
        meta={fmtTime(o.exchangeCreatedTs ?? o.createdTs)}
        chips={
          <>
            <CardChip tone={buy ? 'up' : 'down'}>
              {buy ? t('order-buy') : t('order-sell')}
            </CardChip>
            <CardChip tone='accent'>
              {isMarket ? t('order-market') : t('order-limit')}
            </CardChip>
            {/* Remaining validity time. Same chip as perp cards (shared
                TtlRemaining); the hint goes through CardChip's hint — touch
                has no hover, see hint.tsx */}
            {o.ttlMinutes ? (
              <CardChip hint={ttlHintText(o.ttlMinutes)}>
                <TtlRemaining
                  createdTs={o.createdTs}
                  ttlMinutes={o.ttlMinutes}
                />
              </CardChip>
            ) : null}
            <ExchangeTag
              exchange={o.ref.exchange}
              simulated={o.simulated}
              className={CHIP_SIZE}
            />
            {/* Protection state goes in the chip row, **not the button
                label**: the row below is full-width buttons split three
                ways, and the seven characters "止盈止损·已设置" (TP/SL·Set)
                would wrap onto two lines at 1/3 width. The button only says
                "止盈止损" (TP/SL) (what it does); "what state it's in" belongs
                to the chip row — the same division of labor as perp cards
                (where state goes through OrderTpslNote's chip). The
                near-expiry state isn't shown here: it has its own
                warning-colored chip (see below). */}
            {buy && !decayNotice && tpslState ? (
              <CardChip tone='accent' hint={exchangeHint}>
                {tpslState}
              </CardChip>
            ) : null}
            {/* **No order status chip**: orders in this tab are all open, so
                printing it on every card prints the same word on every card
                (same criterion as perp cards, see the OrderCard comment);
                what's really worth seeing, "how much filled", is in the
                filled qty cell below. The wide-screen table keeps that
                column */}
            {highlighted ? (
              <CardChip tone='accent'>{t('option-just-placed')}</CardChip>
            ) : null}
            {decayNotice ? (
              <CardChip tone='warning' hint={decayNotice.detail}>
                {decayNotice.badge}
              </CardChip>
            ) : null}
          </>
        }
        actions={
          actionable ? (
            /* Secondary first (see CardActionItems): amend / cancel. The
               TP/SL entry left with #1492 stage 7 (see tpslLabel) */
            <CardActionItems
              actions={[
                ...(note.addAction ? [note.addAction] : []),
                {
                  key: 'amend',
                  label: t('option-amend'),
                  disabled: busy,
                  onSelect: onAmend,
                },
                {
                  key: 'cancel',
                  label: t('order-cancel-order-action'),
                  disabled: busy,
                  onSelect: onCancel,
                },
              ]}
            />
          ) : (
            <span className='flex items-center font-sans text-[12px]'>
              <NotActionable exchange={o.ref.exchange} />
            </span>
          )
        }
      >
        <CardFields>
          <CardField
            label={t('tpsl-order-price')}
            value={o.price ? `${fmtPx(o.price)} ${s.unit}` : t('order-market')}
          />
          <CardField
            label={t('perp-order-size-col')}
            value={toLots(o.quantity)}
            align='end'
          />
          <CardField
            label={t('option-filled-size')}
            value={toLots(o.filledQuantity)}
          />
          <CardField
            label={t('tpsl-avg-fill-price')}
            value={o.avgFillPrice ? `${fmtPx(o.avgFillPrice)} ${s.unit}` : '—'}
            align='end'
          />
        </CardFields>
      </OrderCard>

      {/* Wide screens: table row. The outer grid carves only two tracks
          (content area + actions column), with `group` on this layer — the
          two sub-areas each respond to the same hover without overlapping;
          see ORDERS_OUTER_COLS */}
      <div
        className={`group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid ${ORDERS_OUTER_COLS}`}
      >
        <div
          className={`grid items-center gap-2 group-hover:bg-secondary/40 ${ORDERS_CONTENT_COLS}`}
        >
          {/* The instrument column has two lines: contract name above,
              source-exchange badge below (same as the perp panel). The
              exchange used to be its own column; merging it here freed width
              for the contract name — a truncated option contract code is
              worse than one fewer column. Call/put isn't labeled
              separately: it's the C/P suffix of the contract code */}
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>{o.ref.symbol}</span>
              <TradeNoteEntry
                opensEditor
                facts={noteFacts}
                notes={notes}
                target={noteTarget}
                subtitle={o.ref.symbol}
                addable
                className='ml-1.5'
              />
            </span>
            <span className='flex min-w-0 items-center gap-1.5'>
              <ExchangeTag
                exchange={o.ref.exchange}
                simulated={o.simulated}
                className=''
              />
              {highlighted && (
                <span className='text-[10px] text-primary'>
                  {t('option-just-placed')}
                </span>
              )}
            </span>
          </span>
          <span className='text-[11px] text-muted-foreground'>
            {fmtTime(o.exchangeCreatedTs ?? o.createdTs)}
          </span>
          {/* Side colored by buy/sell (buy green, sell red); call/put is
              already in the contract code's C/P suffix */}
          <span
            className={`font-sans text-[11px] ${buy ? 'text-up' : 'text-down'}`}
          >
            {buy ? t('order-buy') : t('order-sell')}
          </span>
          {/* Order type + remaining validity (second line, laid out like the
              perp table) */}
          <span className='flex flex-col items-start gap-0.5 font-sans text-[11px] text-muted-foreground'>
            <span>{isMarket ? t('order-market') : t('order-limit')}</span>
            {o.ttlMinutes ? (
              <Hint
                className='whitespace-nowrap rounded bg-secondary px-1 text-[10px]'
                text={ttlHintText(o.ttlMinutes)}
              >
                <TtlRemaining
                  createdTs={o.createdTs}
                  ttlMinutes={o.ttlMinutes}
                />
              </Hint>
            ) : null}
          </span>
          <StackedCell
            top={o.avgFillPrice ? `${fmtPx(o.avgFillPrice)} ${s.unit}` : '—'}
            bottom={`${o.price ? fmtPx(o.price) : '—'} ${s.unit}`}
          />
          <StackedCell
            top={toLots(o.filledQuantity)}
            bottom={toLots(o.quantity)}
          />
          <StackedCell
            top={withUnit(
              fmtValue(o.avgFillPrice, o.filledQuantity, s.unit),
              s.unit,
            )}
            bottom={`${fmtValue(o.price, o.quantity, s.unit)} ${s.unit}`}
          />
          <span>
            <span className='font-sans text-[11px] text-muted-foreground'>
              {OPEN_ORDER_STATUS_TEXT[o.status]}
            </span>
            <br />
            <OrderIdCopy orderId={o.orderId} />
          </span>
        </div>
        {/* Pinned to the scroll viewport's right edge: cancel/amend are the
            only actions on this table with real financial consequences, and
            when scrolled to the middle columns they're out of sight — users
            either swipe back or give up. The full set of sticky-positioning
            trade-offs is in the comment in the perp panel's ActiveOrderRow
            (authoritative) */}
        {/* Row buttons all take pointer-coarse:min-h-7 (28px on touch).
            They used to mix tap-h (40px) with plain ones (~24px), so on
            iPad one button in a row stood almost twice as tall as its
            neighbor; 28px with the gap-1 spacing is still finger-sized. */}
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-1 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {!actionable ? (
            <NotActionable exchange={o.ref.exchange} />
          ) : (
            <>
              {buy && tpslLabel && (
                // State only, not an action (see tpslLabel). The near-expiry
                // reminder overrides normal coloring and takes the hint (the
                // more urgent of the two); otherwise an exchange-side label
                // explains itself (Hint: readable on touch too)
                <Hint
                  text={decayNotice?.detail ?? exchangeHint}
                  className={`whitespace-nowrap px-1 ${
                    decayNotice ? 'text-warning' : 'text-primary'
                  }`}
                >
                  {tpslLabel}
                </Hint>
              )}
              <button
                type='button'
                disabled={busy}
                onClick={onAmend}
                className='pointer-coarse:min-h-7 rounded border border-input px-2.5 py-1 text-muted-foreground hover:border-primary/60 hover:text-primary disabled:opacity-60'
              >
                {t('option-amend')}
              </button>
              <button
                type='button'
                disabled={busy}
                onClick={onCancel}
                className='pointer-coarse:min-h-7 rounded border border-input px-2.5 py-1 text-muted-foreground hover:border-destructive/60 hover:text-destructive disabled:opacity-60'
              >
                {t('order-cancel-order-action')}
              </button>
            </>
          )}
        </span>
      </div>
      {note.dialog}
    </div>
  );
}

function OrdersTable({
  orders,
  positions,
  highlightOrderId,
}: {
  orders: ActivityOrder[];
  /**
   * Current positions (all, cross-exchange): the amend dialog uses closable
   * position quantity to compute "最多可委托" (Max orderable) for sell orders
   */
  positions: Position[];
  highlightOrderId?: string;
}) {
  const cancel = useCancelOptionOrder();
  const amend = useAmendOptionOrder();
  // Cancel confirmation: ModalSheet (bottom Sheet, backdrop not
  // click-to-close, same shape as amend / TP/SL)
  const [confirmOrder, setConfirmOrder] = useState<
    (Order & { accountId: string }) | null
  >(null);
  // Amending goes through a price + quantity form dialog (see
  // AmendOrderDialog), same shape as close
  const [amendOrder, setAmendOrder] = useState<
    (Order & { accountId: string }) | null
  >(null);
  // The list refreshes on 10s polling: while the dialog is open the latest
  // snapshot wins (filled quantity moves with it); if the row vanishes
  // (filled / canceled), the old snapshot is kept, and submit is stopped by
  // the server with an order_gone notice
  const amending =
    amendOrder &&
    (orders.find((o) => o.orderId === amendOrder.orderId) ?? amendOrder);

  return (
    <>
      {/* ScrollXHints handles the scrollbar reskin and the two direction
          arrows (hints of "which way there's more to see"); the header must
          scroll with the rows, so it shares the rows' min-w container. min-w
          and the header only apply at md and up: small screens render cards,
          which shouldn't get a scrollbar from the table width */}
      <ScrollXHints actionWidth={ORDERS_ACTION_W} empty={orders.length === 0}>
        <div className={ORDERS_MIN_W}>
          <div
            data-scroll-header
            className={`hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid ${ORDERS_OUTER_COLS}`}
          >
            <div className={`grid items-center gap-2 ${ORDERS_CONTENT_COLS}`}>
              {/* Stacked columns' names shown on one line, with | matching
                  the upper/lower values in the cell */}
              <span>{t('misc-instrument')}</span>
              <span>{t('option-placed')}</span>
              <span>{t('option-side')}</span>
              <span>{t('order-order-type')}</span>
              <span>{t('option-avg-fill-order-price')}</span>
              <span>{t('perp-filled-size-order-size')}</span>
              <span>{t('perp-filled-value-order-value')}</span>
              <span>{t('option-status-id')}</span>
            </div>
            <ActionHeader sticky={orders.length > 0} />
          </div>
          {orders.map((o) => (
            <OptionOrderRow
              key={o.orderId}
              order={o}
              highlighted={o.orderId === highlightOrderId}
              busy={amend.isPending || cancel.isPending}
              onAmend={() => setAmendOrder(o)}
              onCancel={() => setConfirmOrder(o)}
            />
          ))}
        </div>
      </ScrollXHints>
      {/* Cancel/amend success/failure notices go through global toasts (see
          useCancelOptionOrder/useAmendOptionOrder) */}

      {/* Content is portaled to body, so being outside the scroll container
          doesn't affect positioning */}
      {confirmOrder && (
        <ModalSheet
          onClose={() => {
            // Can't close while the cancel request is in progress, so users
            // don't think it was called off
            if (!cancel.isPending) setConfirmOrder(null);
          }}
          closable={!cancel.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('order-cancel-order-confirm')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('order-order-stop-waiting-fill-anything-already')}
            </div>
            <ConfirmDetail rows={cancelDetailRows(confirmOrder)} />
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setConfirmOrder(null)}
                disabled={cancel.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('order-keep-order')}
              </button>
              <button
                type='button'
                disabled={cancel.isPending}
                onClick={() => {
                  cancel.mutate(
                    {
                      // Exchange comes from this row (the panel spans
                      // exchanges), not the order exchange selected on the
                      // page
                      exchange: confirmOrder.ref.exchange,
                      accountId: confirmOrder.accountId,
                      symbol: confirmOrder.ref.symbol,
                      orderId: confirmOrder.orderId,
                    },
                    { onSuccess: () => setConfirmOrder(null) },
                  );
                }}
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {cancel.isPending
                  ? t('order-canceling')
                  : t('order-cancel-order')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}

      {amending && (
        <AmendOrderDialog
          order={amending}
          orders={orders}
          positions={positions}
          exchangeName={
            EXCHANGE_NAMES[amending.ref.exchange] ?? amending.ref.exchange
          }
          amend={amend}
          onClose={() => setAmendOrder(null)}
        />
      )}
    </>
  );
}

/**
 * Position size cell: shown in contracts; tap/hover expands contracts /
 * coin / value $ bases.
 *
 * Uses `Hint` rather than computing coordinates on mouseenter to draw an
 * overlay: that approach **can't open at all** on touch (no hover), and
 * phones are exactly where this table is used most. Definition matches the
 * perp panel's cell of the same name.
 */
function PositionSizeCell({ p, asset }: { p: Position; asset: string }) {
  const usd = Number(p.notionalUsd);
  const whole = useOptionWholeContracts(p.ref.exchange, p.ref.symbol);
  const row = (label: string, value: string) => (
    <>
      <span className='text-faint'>{label}</span>
      <span className='text-right font-mono text-foreground'>{value}</span>
    </>
  );
  return (
    <span className='flex items-center'>
      <Hint
        className='underline decoration-faint decoration-dotted underline-offset-4'
        text={
          <span className='grid grid-cols-[auto_auto] gap-x-6 gap-y-1 font-sans text-[11px]'>
            {/* No "持有张数" where a lot isn't whole contracts (Deribit):
                it would repeat the coin row as "0.1 张" */}
            {whole !== false &&
              row(
                t('option-contracts-held'),
                p.contracts
                  ? t('option-v0-contract', { v0: fmtQty(p.contracts) })
                  : '—',
              )}
            {row(t('perp-coins-held'), `${fmtQty(p.quantity)} ${asset}`)}
            {row(
              t('perp-position-value'),
              usd > 0
                ? `$${truncTo(usd, 2).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
                : '—',
            )}
          </span>
        }
      >
        {optionPositionQtyText(p, undefined, whole)}
      </Hint>
    </span>
  );
}

/**
 * Summary rows of the cancel confirm dialog; with a partial fill, add a
 * "已成交" (Filled) row — only the unfilled part is canceled
 */
function cancelDetailRows(o: Order): [string, string][] {
  const s = parseOptionSymbol(o.ref.symbol);
  const rows: [string, string][] = [
    [t('misc-instrument'), o.ref.symbol],
    // Same definition as the list's "交易方向" (Side) column: buy/sell only;
    // call/put is in the contract code
    [t('order-side'), o.side === 'buy' ? t('order-buy') : t('order-sell')],
    [t('perp-exchange'), EXCHANGE_NAMES[o.ref.exchange] ?? o.ref.exchange],
    [t('order-order-price'), o.price ? `${fmtPx(o.price)} ${s.unit}` : '—'],
    [t('perp-order-size-col'), `${fmtQty(o.quantity)} ${s.asset}`],
  ];
  if (Number(o.filledQuantity) > 0) {
    rows.push([
      t('perp-filled-done'),
      `${fmtQty(o.filledQuantity)} ${s.asset}`,
    ]);
  }
  return rows;
}

/**
 * Column widths of the positions table's content area (five columns,
 * excluding actions — the actions column is carved out by the outer grid).
 * Trade-offs (fixed widths + horizontal scrolling, left alignment, cards on
 * small screens) are the same as the open orders table; see the note above
 * `ORDERS_CONTENT_COLS`.
 *
 * "交易所" (Exchange) used to be its own column and is now merged into the
 * second line of the instrument column (same as the perp panel): that
 * column held a single short word per row while taking the width the
 * option contract code needs most.
 */
/*
 * The last column (TP/SL) is wider than it seems it should be: it's not a
 * number but a whole cell of "three states + x/y contracts + ⓘ + an edit
 * pencil"; in English "Protected 1/1 contract(s)" alone takes 165px, and the
 * two icons eat a dozen-plus pixels each. Too narrow and the three states
 * get truncated to "Protected 1/1 co…" — protection state is the last thing
 * on this table that should be unclear.
 */
const POSITIONS_CONTENT_COLS =
  'grid-cols-[2fr_1fr_1.3fr_1.2fr_1fr_1.35fr_1.2fr_2fr]';

/**
 * Outer grid: content area + actions column stuck to the right edge, same
 * reasons as `ORDERS_OUTER_COLS`.
 *
 * Actions column width **has two values by language** (2026-10-16 user
 * feedback: in Chinese the two buttons took only a sliver on the right,
 * leaving a big blank on the left). Measured actual widths (11px IBM Plex
 * Sans, buttons px-2.5 + border, gap 4, cell pl-2 / pr-3): Chinese "平仓" +
 * "市价全平" about 135px, English "Close" + "Close all at market" about
 * 193px. Each row is its own grid, so column width can't be auto —
 * actionable rows and "暂不支持操作" (Action not supported) rows differ in
 * width and the header would misalign with rows; language is fixed at page
 * load (switching language reloads the whole page, see i18n's currentLang),
 * so a fixed value per language can't misalign that way.
 * Both class names are written as literals so Tailwind can scan them.
 */
const POSITIONS_ACTION_TRACK = currentLang() === 'zh' ? 128 : 188;
const POSITIONS_OUTER_COLS =
  currentLang() === 'zh' ? 'grid-cols-[1fr_128px]' : 'grid-cols-[1fr_188px]';

/**
 * Actual width of the actions column = the track above + the 12px offset
 * by `-mr-3`
 */
const POSITIONS_ACTION_W = POSITIONS_ACTION_TRACK + 12;

/**
 * Minimum width of the wide-screen positions table: scroll horizontally
 * when short, never compress or truncate
 */
const POSITIONS_MIN_W = 'md:min-w-[1620px]';

/**
 * Explanations on two "当前仓位" (Positions) field labels (avg entry / mark
 * price), one copy shared by both breakpoints: on small screens on the card
 * cell's label, on wide screens on the column header, both via `LabelHint`'s
 * dotted underline. Same approach as the perp table, but **the copy uses the
 * option definition** — prices here are premiums, not underlying prices;
 * options also have no margin or liquidation price columns, hence only two.
 *
 * Evaluated once at module level: switching language reloads the whole
 * page (see setLang in i18n/index.ts).
 */
const OPTION_ENTRY_PRICE_HINT = t(
  'option-entry-price-average-premium-position-which',
);
const OPTION_MARK_PRICE_HINT = t(
  'option-mark-price-theoretical-premium-exchange-derives',
);

/**
 * Second-line text of PnL converted to USD (`≈ -$15.48`): shared by both
 * the unrealized and realized columns.
 *
 * The converted value comes from the exchange (`unrealizedPnlUsd` /
 * `realizedPnlUsd`), not multiplied locally — coin-margined options need
 * the underlying index price to get dollars, and this row doesn't have it
 * (`notionalUsd` is notional value; substituting it would be off by an
 * order of magnitude). If upstream doesn't provide it, the whole segment
 * is omitted rather than falling back to a self-computed number.
 */
function approxUsdText(v: string | undefined): string | undefined {
  const n = Number(v);
  if (v === undefined || !Number.isFinite(n)) return undefined;
  return `≈ ${n < 0 ? '-' : ''}$${truncTo(Math.abs(n), 2).toLocaleString(
    'en-US',
    { maximumFractionDigits: 2 },
  )}`;
}

/**
 * One position row: small-screen card + wide-screen five-column
 * horizontally scrolling row, aligned with the perp panel's position row.
 *
 * Only two actions, "平仓" (Close) and "市价全平" (Market close all) (options
 * have no reverse and no adjustable margin), identical word for word to
 * before the redesign — this changed the columns and phone layout, not
 * what can be done.
 */
function OptionPositionRow({
  position: p,
  orders,
  closing,
  marketClosing,
  onClose,
  onCloseAll,
}: {
  position: OptionPanelPosition;
  /**
   * Open orders (all, cross-exchange): used to total the quantity taken by
   * "平仓挂单中" (Close orders resting)
   */
  orders: (Order & { accountId: string })[];
  /**
   * The panel shares one close mutation: both buttons are disabled while a
   * request is in flight
   */
  closing: boolean;
  /**
   * The row being market-closed (symbol:side); only it reads "平仓中…"
   * (Closing…)
   */
  marketClosing: string | undefined;
  onClose: () => void;
  onCloseAll: (args: {
    qtyText: string;
    vars: CloseOptionPositionRequest;
  }) => void;
}) {
  const s = parseOptionSymbol(p.ref.symbol);
  // Long/short shown by direction relative to the underlying (buy call /
  // sell put = long, buy put / sell call = short): p.side is the holding
  // side of the option position, and showing "多" (Long) for "买入看跌" (Buy
  // put) by it would read as bullish on the underlying
  const bullish = isBullishOnUnderlying(p.side, s.isPut);
  const actionable = ACTIONABLE_EXCHANGES.includes(p.ref.exchange);
  /**
   * Trade note (#1984): written on the position layer (the round's first
   * lot); no anchor = notes shown, no editor
   */
  const noteTarget = p.noteAnchorLotId
    ? { kind: 'position' as const, anchorLotId: p.noteAnchorLotId }
    : undefined;
  const pendingBase = pendingCloseBaseQty(p, orders);
  const availBase = Math.max(0, Number(p.quantity) - pendingBase);
  // Converge float residue by quantity precision: fully taken counts as
  // entirely posted
  const fullyPending = pendingBase > 0 && availBase < 1e-12;
  /**
   * Sizes in one unit with the size cell and the TP/SL dialog (张 only where
   * a lot is whole contracts, `optionPositionQtyText`)
   */
  const whole = useOptionWholeContracts(p.ref.exchange, p.ref.symbol);
  const lots = (base: number) => optionPositionQtyText(p, base, whole);
  const pendingQtyText = lots(pendingBase);
  const availQtyText = lots(availBase);
  const up = Number(p.unrealizedPnl) >= 0;
  const ratio = Number(p.unrealizedPnlRatio);
  const ratioText =
    Number.isFinite(ratio) && p.unrealizedPnlRatio !== undefined
      ? `${ratio >= 0 ? '+' : '-'}${truncFixed(Math.abs(ratio * 100), 2)}%`
      : undefined;
  const usdText = approxUsdText(p.unrealizedPnlUsd);
  /**
   * Realized PnL: **only the number the exchange itself gives** (see
   * `Position.realizedPnl`); if upstream doesn't give it the whole cell is
   * "—", never computed separately from the local fills ledger — once the
   * two disagree, users always trust the one in the exchange App. Same
   * definition as the perp column.
   *
   * The main value, like unrealized PnL, is in the **settlement currency**
   * (`s.unit`; for coin-margined that's the underlying coin), with the USD
   * conversion only as a second-line reference: two columns side by side,
   * one in coin and one in dollars, would read as two different things.
   *
   * 0 gets its own color (neither up nor down): on OKX a freshly opened
   * option position shows "-opening fee" here, while on Deribit it's always
   * 0 (the two differ; see the comment on DeribitPositionRaw); coloring
   * everything by up/down would make a table of never-closed positions look
   * patchy red and green.
   */
  const realized = p.realizedPnl;
  const realizedNum = Number(realized);
  const realizedTone =
    realized === undefined || !Number.isFinite(realizedNum) || realizedNum === 0
      ? 'text-muted-foreground'
      : realizedNum > 0
        ? 'text-up'
        : 'text-down';
  const realizedText =
    realized === undefined ? '—' : fmtSignedPnl(realized, s.unit);
  const realizedUsdText = approxUsdText(p.realizedPnlUsd);
  /**
   * "Where this money came from": close proceeds / fees (+ an unreconciled
   * difference). Shares one implementation with perps
   * (`realizedPnlBreakdown`), just filling in option dimensions:
   * - The difference threshold is half the last digit of display precision
   *   (8 digits) — the perp 0.00005 is four dollars on coin-margined, and a
   *   genuinely that large difference would instead be hidden as a float
   *   tail;
   * - **The funding fee row is hidden**: options charge no funding fee, and
   *   OKX's `fundingFee` is always '0'; listing it would make people think
   *   options charge it too (the equation correspondingly becomes two
   *   terms). A genuinely non-zero value is still shown, otherwise the
   *   equation wouldn't balance on the spot.
   *
   * Deribit gives only the total, no components; `realizedPnlParts` absent
   * → no breakdown entry at all.
   */
  const realizedBreakdown = realizedPnlBreakdown({
    total: realized,
    parts: p.realizedPnlParts,
    epsilon: 0.000000005,
    dropZeroFunding: true,
  });
  /**
   * How each breakdown item prints: same precision and unit as the main
   * value, just without `+` on positives (see fmtPnlAmt)
   */
  const fmtPart = (v: string | number) => fmtPnlAmt(v, s.unit);
  /**
   * Explanation of the return rate. Both breakpoints share the same node (on
   * the card label on small screens, on the row's percentage on wide
   * screens): it carries **this row's own** fee and opening premium, so it
   * can't be lifted to module level.
   */
  const posUsd = Number(p.notionalUsd);
  /**
   * This position's opening premium = avg entry × position base quantity.
   * Same basis as the close dialog's "预计收益" (Est. PnL) (there
   * `(close price − avg entry) × base qty`; with close price 0 it's this
   * number), so the two places never give mismatched amounts.
   *
   * Deliberately not converted to USD: coin-margined premiums need the
   * underlying index price to get dollars, and this row doesn't have it —
   * `notionalUsd` is notional value (strike basis), not premium;
   * substituting it would be off by an order of magnitude. A USD basis would
   * need another data chain, outside this column's job.
   */
  const entryPremium = Number(p.entryPrice) * Number(p.quantity);
  const entryPremiumText = fmtPremiumAmt(entryPremium, s.unit);
  /**
   * What the note is about, shown above the editor. Options have no margin
   * on the buy side: the premium paid and the position value stand in
   */
  const noteFacts = [
    {
      label: t('trade-note-fact-entry-price'),
      value: `${fmtPx(p.entryPrice)} ${s.unit}`,
    },
    {
      label: t('trade-note-fact-position-qty'),
      value: optionPositionQtyText(p, undefined, whole),
    },
    { label: t('trade-note-fact-entry-premium'), value: entryPremiumText },
    {
      label: t('trade-note-fact-position-value'),
      value:
        posUsd > 0
          ? `$${truncTo(posUsd, 2).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
          : '—',
    },
  ];
  // Called here, after the figures it shows (hooks only need a fixed order)
  const note = useTradeNoteAddAction(
    noteTarget,
    p.notes,
    p.ref.symbol,
    noteFacts,
  );
  const ratioHint = (
    <OptionRatioHintBody
      position={p}
      entryPremium={entryPremium}
      format={fmtPart}
    />
  );
  /**
   * Open time uses the exchange's **position creation time**
   * (`position.openedTs`, OKX cTime / Bitget createdTime), not the snapshot
   * update time — adding to or partially closing a position bumps the
   * latter, and using it would show a three-day-old position as "just
   * opened" after every add. Same definition as the perp panel.
   *
   * Date and time split onto two lines (rather than shrunk to "09-20
   * 10:48"): that's the string's only natural break point, and dropping the
   * year makes cross-year positions impossible to tell between last year
   * and this — long-dated options can rest up to a year ahead, so this
   * column especially can't drop the year.
   */
  const openedText = p.openedTs ? fmtTime(p.openedTs) : '—';
  const [openedDate = openedText, openedClock] = openedText.split(' ');
  const openedNode = (
    <span className='flex flex-col'>
      <span>{openedDate}</span>
      {openedClock ? <span>{openedClock}</span> : null}
    </span>
  );
  const isMarketClosing = marketClosing === `${p.ref.symbol}:${p.side}`;
  const fireCloseAll = () =>
    onCloseAll(optionMarketCloseVars(p, pendingBase, whole));
  /**
   * Realized PnL breakdown Sheet (entry only on small-screen cards; the
   * wide-screen column uses a hover popover)
   */
  const [realizedOpen, setRealizedOpen] = useState(false);
  /**
   * Unfilled close orders take closable quantity: when present this row must
   * say so, otherwise "市价全平" (Market close all) can't close it
   */
  const pendingNote =
    pendingBase > 0 ? (
      <Hint
        className='font-sans text-[10px] text-warning'
        text={t('option-close-orders-already-placed-see-open')}
      >
        {tNodes('option-close-orders-resting-pendingqtytext', {
          pendingQtyText,
        })}
      </Hint>
    ) : null;
  /**
   * The wide-screen column: main value + return rate on the same line + USD
   * conversion on the next (same definition as the perp "未实现盈亏 (回报率)"
   * (Unrealized PnL (ROE)))
   */
  const pnlNode = (
    <>
      {fmtSignedPnl(p.unrealizedPnl, s.unit)}
      {ratioText && (
        // The explanation hangs on the **value**, not the column header: this
        // column's header governs two numbers, and the after-fee tier is
        // per-row (fee and opening premium both belong to this row). Same
        // trade-off as realizedNode
        <Hint
          className='ml-1 text-[10px] underline decoration-faint decoration-dotted underline-offset-4 opacity-80'
          text={ratioHint}
        >
          {ratioText}
        </Hint>
      )}
      {usdText && (
        <>
          <br />
          <span className='text-[10px] opacity-80'>{usdText}</span>
        </>
      )}
    </>
  );
  /**
   * The wide-screen "已实现盈亏" (Realized PnL) column: main value + USD
   * conversion on the next line, laid out like the unrealized PnL to its
   * left (the only difference is no return rate — realized PnL divided by
   * anything isn't a number an exchange gives). With a breakdown the value
   * gets a dotted underline and a hover popover; without, just the number
   * (see realizedBreakdown).
   */
  const realizedNode = (
    <>
      {realizedBreakdown ? (
        <Hint
          className='underline decoration-faint decoration-dotted underline-offset-4'
          text={
            <RealizedPnlHintBody
              breakdown={realizedBreakdown}
              format={fmtPart}
            />
          }
        >
          {realizedText}
        </Hint>
      ) : (
        realizedText
      )}
      {realizedUsdText && (
        <>
          <br />
          <span className='text-[10px] opacity-80'>{realizedUsdText}</span>
        </>
      )}
    </>
  );
  /**
   * "市价全平" (Market close all) goes straight through: no dialog, no
   * quantity question; a tap closes the closable position immediately at
   * the book (the confirm dialog is at table level). With resting close
   * orders, only the remainder is closed — sending the quantity they take as
   * well would exceed the position and be rejected by the exchange with
   * 51018.
   */
  const closeAllHint = fullyPending
    ? t('option-close-orders-already-out-whole-position')
    : undefined;

  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card. The title row only holds "what it is"
          (contract + source exchange + long/short · call), PnL on the right */}
      <div className='flex flex-col gap-2.5 p-3 md:hidden'>
        {/* The contract code **gets its own line**: an option contract code
            (BTC-25SEP26-65000-C) is three times the length of a perp pair,
            and beside anything else it gets truncated to
            "BTC-25SEP26-65…" — eating exactly the strike and call/put, the
            two most important fields */}
        <div className='flex flex-col gap-0.5'>
          <span className='truncate font-mono font-semibold text-[13px]'>
            {p.ref.symbol}
            {/* Not actionable = no action row to hold "添加笔记": the dim
                pen beside the name is the entry then */}
            <TradeNoteEntry
              opensEditor
              facts={noteFacts}
              notes={p.notes}
              target={noteTarget}
              subtitle={p.ref.symbol}
              addable={!actionable}
              className='ml-2'
            />
          </span>
          <span className='flex min-w-0 items-center gap-1.5'>
            <ExchangeTag
              exchange={p.ref.exchange}
              simulated={p.simulated}
              className=''
            />
            <span
              className={`font-sans text-[10px] ${bullish ? 'text-up' : 'text-down'}`}
            >
              {bullish ? t('positions-long') : t('positions-short')}·{s.kind}
            </span>
          </span>
        </div>
        {/* Labels match the wide-screen table word for word: the same number
            under two names at two breakpoints makes users relearn it on
            every device switch.

            **The first row is three PnLs** (unrealized / return rate /
            realized), same order as perp cards: they're the first numbers
            to see on this card; previously unrealized PnL and return rate
            were crammed into the top-right of the title row ("-0.0768 USDT
            -10.50% ≈ -$15.48", three numbers in a row, guessing which is
            which by sign).

            The rows below **stay two columns** (deliberately not aligned with
            the first row's column edges): options are counted in
            **contracts**, in English a cell reads "1 contract(s)", and at
            375px three columns leave only 109px per cell, breaking between
            number and unit. The three PnL numbers are short and fit in three
            columns. The last column is always right-aligned (like the
            panel's other cards): each hugs its edge, scanning down as two
            straight lines */}
        <div className='grid grid-cols-3 gap-x-3 gap-y-2.5'>
          <Cell
            label={t('option-unrealized-pnl-unit', { unit: s.unit })}
            tone={up ? 'text-up' : 'text-down'}
            value={
              /* Each part doesn't wrap internally, and when the whole doesn't
                 fit the ≈$ block moves to the next line: otherwise
                 "-0.0002016" would break mid-number */
              <span className='flex min-w-0 flex-wrap items-baseline gap-x-1'>
                <span className='whitespace-nowrap'>
                  {fmtSignedPnl(p.unrealizedPnl, '').trimEnd()}
                </span>
                {usdText && (
                  <span className='whitespace-nowrap text-[10px] opacity-80'>
                    {usdText}
                  </span>
                )}
              </span>
            }
          />
          <Cell
            label={<LabelHint text={ratioHint}>{t('option-roe')}</LabelHint>}
            tone={up ? 'text-up' : 'text-down'}
            value={ratioText ?? '—'}
          />
          {/* The realized PnL **label** is tappable and opens a breakdown in
              a bottom Sheet (same as that cell on perp cards): wide screens
              hang it on the value with a hover popover, small screens on the
              label with a Sheet — phones have no hover, and at 375px a
              popover is just a narrow strip against the screen edge. With no
              breakdown available, no entry at all (Deribit only gives the
              total) */}
          <Cell
            label={
              realizedBreakdown ? (
                <button
                  type='button'
                  onClick={() => setRealizedOpen(true)}
                  className='tap-area cursor-help underline decoration-faint decoration-dotted underline-offset-4 [text-align:inherit]'
                >
                  {t('option-realized-pnl-unit', { unit: s.unit })}
                </button>
              ) : (
                t('option-realized-pnl-unit', { unit: s.unit })
              )
            }
            align='end'
            tone={realizedTone}
            value={
              <span className='flex min-w-0 flex-wrap items-baseline justify-end gap-x-1'>
                <span className='whitespace-nowrap'>
                  {realized === undefined
                    ? '—'
                    : fmtSignedPnl(realized, '').trimEnd()}
                </span>
                {realizedUsdText && (
                  <span className='whitespace-nowrap text-[10px] opacity-80'>
                    {realizedUsdText}
                  </span>
                )}
              </span>
            }
          />
        </div>
        <div className='grid grid-cols-2 gap-x-3 gap-y-2.5'>
          <Cell
            label={t('positions-position-size')}
            value={optionPositionQtyText(p, undefined, whole)}
          />
          <Cell
            label={
              <LabelHint text={OPTION_ENTRY_PRICE_HINT}>
                {t('perp-avg-entry-price')}
              </LabelHint>
            }
            align='end'
            value={fmtPx(p.entryPrice)}
          />
          {/* The three "open" facts in a row (same order as the wide-screen
              columns): premium is avg price × position size, and open time is
              the moment the three share */}
          <Cell label={t('option-entry-premium')} value={entryPremiumText} />
          <Cell label={t('perp-opened')} align='end' value={openedText} />
          <Cell
            label={
              <LabelHint text={OPTION_MARK_PRICE_HINT}>
                {t('positions-mark-price')}
              </LabelHint>
            }
            value={fmtMarkPx(p.markPrice)}
          />
          <Cell
            label={t('perp-position-value')}
            align='end'
            value={
              posUsd > 0
                ? `$${truncTo(posUsd, 2).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
                : '—'
            }
          />
        </div>
        {pendingNote}
        <span className='font-sans text-[11px]'>
          <PositionProtectionCell position={p} />
        </span>
        {actionable ? (
          /* Shape identical word for word to order cards (full-width
             buttons, see CardButton / CardActions): within one panel, the
             position and look of "what you can do" shouldn't split by card
             kind. Option positions have only these two actions and no
             secondary ones, so no "⋯" menu. The reason "市价全平" (Market
             close all) won't respond goes through CardButton's `hint`
             (DisabledHint inside) — Radix tooltips don't open on touch, and
             this card is used mainly on phones */
          <CardActions>
            {/* Secondary, so first (three at most with the two below) */}
            {note.addAction ? (
              <CardButton onClick={note.addAction.onSelect}>
                {note.addAction.label}
              </CardButton>
            ) : null}
            <CardButton onClick={onClose} disabled={closing}>
              {t('positions-close')}
            </CardButton>
            <CardButton
              onClick={fireCloseAll}
              disabled={closing}
              hint={closeAllHint}
            >
              {isMarketClosing
                ? t('positions-closing')
                : t('perp-close-all-market')}
            </CardButton>
          </CardActions>
        ) : (
          <span className='font-sans text-[11px]'>
            <NotActionable exchange={p.ref.exchange} />
          </span>
        )}
      </div>

      {/* Wide screens: table row. The outer grid carves only two tracks
          (content area + actions column), with `group` on this layer — the
          two sub-areas each respond to the same hover without overlapping;
          see POSITIONS_OUTER_COLS */}
      <div
        className={`group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid ${POSITIONS_OUTER_COLS}`}
      >
        <div
          className={`grid items-center gap-2 group-hover:bg-secondary/40 ${POSITIONS_CONTENT_COLS}`}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>{p.ref.symbol}</span>
              <TradeNoteEntry
                opensEditor
                facts={noteFacts}
                notes={p.notes}
                target={noteTarget}
                subtitle={p.ref.symbol}
                addable
                className='ml-1.5'
              />
              <span
                className={`ml-1 shrink-0 font-normal font-sans text-[10px] ${
                  bullish ? 'text-up' : 'text-down'
                }`}
              >
                {bullish ? t('positions-long') : t('positions-short')}·{s.kind}
              </span>
            </span>
            <ExchangeTag
              exchange={p.ref.exchange}
              simulated={p.simulated}
              className=''
            />
            {pendingNote}
          </span>
          <PositionSizeCell p={p} asset={s.asset} />
          {/* Avg entry and mark price merged into one column (primary above,
              secondary below, assembled like the order table's three stacked
              columns): these two numbers only mean something **compared to
              each other**. The second line keeps the font size, only dims the
              color a step */}
          <span>
            {fmtPx(p.entryPrice)}
            <br />
            <span className='text-muted-foreground'>
              {fmtMarkPx(p.markPrice)}
            </span>
          </span>
          {/* Opening premium is its own column rather than the second line of
              the cell above: that cell is "two prices compared", and premium
              is an amount, not a price; stacked in, it would read like a
              third price track */}
          <span className='truncate'>{entryPremiumText}</span>
          <span className='text-muted-foreground'>{openedNode}</span>
          <span className={up ? 'text-up' : 'text-down'}>{pnlNode}</span>
          <span className={realizedTone}>{realizedNode}</span>
          {/* Three protection states: computed by **covered quantity** (not
              order count), with "张" (contracts) converted by the server. The
              pencil beside the value opens the position TP/SL dialog
              (all-position / partial-position tabs), and telling causes
              apart moved into the dialog: with no gap, the all-position tab
              states truthfully whether "every order is protected" or "this
              platform has no opening orders", no longer guessed by this
              cell */}
          <span className='font-sans text-[11px]'>
            <PositionProtectionCell position={p} />
          </span>
        </div>
        {/* Pinned to the scroll viewport's right edge, same sticky
            positioning as the open orders table (the comment in the perp
            panel's ActiveOrderRow is authoritative): market close all
            results in a real fill on tap, and when scrolled to the middle
            columns it's out of sight — users either swipe back or give up */}
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-1 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {!actionable ? (
            <NotActionable exchange={p.ref.exchange} />
          ) : (
            <>
              <button
                type='button'
                disabled={closing}
                onClick={onClose}
                className='pointer-coarse:min-h-7 rounded border border-input px-2.5 py-1 text-muted-foreground hover:border-destructive/60 hover:text-destructive disabled:opacity-60'
              >
                {t('positions-close')}
              </button>
              <Tooltip>
                {/* Disabled-state hint follows the established approach in
                    tooltip.tsx's comment: a span wrapper as the trigger, with
                    disabled:pointer-events-none on the button so pointer
                    events land on the span (Radix doesn't dispatch events to
                    disabled elements) */}
                <TooltipTrigger asChild>
                  <span className='inline-block'>
                    <button
                      type='button'
                      disabled={closing || fullyPending}
                      onClick={fireCloseAll}
                      className='pointer-coarse:min-h-7 rounded border border-destructive/60 px-2.5 py-1 font-semibold text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-60'
                    >
                      {isMarketClosing
                        ? t('positions-closing')
                        : t('perp-close-all-market')}
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent className='max-w-64'>
                  {closeAllHint ??
                    t('option-closes-scope-position-against-book-qty', {
                      scope:
                        pendingBase > 0
                          ? t('option-still-closable')
                          : t('option-close-scope-all'),
                      qty:
                        pendingBase > 0
                          ? availQtyText
                          : optionPositionQtyText(p, undefined, whole),
                    })}
                </TooltipContent>
              </Tooltip>
            </>
          )}
        </span>
      </div>

      {/* The breakdown Sheet's only entry is on small-screen cards (the
          wide-screen column uses a hover popover), mounted at row level:
          the card and table row each render an entry, but there can only be
          one dialog */}
      {realizedOpen && realizedBreakdown && (
        <RealizedPnlSheet
          breakdown={realizedBreakdown}
          format={fmtPart}
          onClose={() => setRealizedOpen(false)}
        />
      )}
      {note.dialog}
    </div>
  );
}

function PositionsTable({
  positions,
  orders,
}: {
  positions: OptionPanelPosition[];
  /**
   * Open orders (all, cross-exchange): used to total, per position, the
   * quantity taken by "平仓挂单中" (Close orders resting)
   */
  orders: (Order & { accountId: string })[];
}) {
  const close = useCloseOptionPosition();
  // Closing goes through a price + quantity form dialog (see
  // ClosePositionDialog), not a one-line confirm: option spreads are wide
  // and partial closes common, which "OK/Cancel" can't express
  const [closingPos, setClosingPos] = useState<
    (Position & { accountId: string }) | null
  >(null);
  /**
   * Confirmation for market close all. "平仓" (Close) enters a price +
   * quantity form dialog, which is naturally a confirmation; close-all goes
   * straight through — a tap fills at the book, and one mis-tap is a real
   * market order, hence an added confirm dialog. The target row is stored
   * together with **the order params computed at that moment**: closable
   * quantity subtracts what resting close orders take, and recomputing in
   * the dialog could mismatch the row the user saw.
   */
  const [closeAll, setCloseAll] = useState<{
    position: OptionPanelPosition;
    /**
     * Close quantity shown in the confirm dialog (contracts or base, same
     * basis as the row)
     */
    qtyText: string;
    vars: CloseOptionPositionRequest;
  } | null>(null);
  /**
   * Open state and target are two states: closing has an exit animation,
   * and clearing the target meanwhile would collapse the summary first
   */
  const [closeAllOpen, setCloseAllOpen] = useState(false);
  /**
   * The row being market-closed (symbol:side). "平仓中…" (Closing…) may only
   * appear on the tapped row — the panel shares one mutation, and going by
   * isPending would turn the whole table into closing.
   */
  const marketClosing =
    close.isPending && close.variables?.execution === 'market'
      ? `${close.variables.symbol}:${close.variables.positionSide}`
      : undefined;
  // The list refreshes on 10s polling: while the dialog is open the latest
  // snapshot wins (quantity / floating PnL move with it)
  const closing =
    closingPos &&
    (positions.find(
      (p) =>
        p.ref.symbol === closingPos.ref.symbol && p.side === closingPos.side,
    ) ??
      closingPos);

  return (
    <>
      {/* The header must scroll with the rows, so it shares the rows' min-w
          container; min-w and the header only apply at md and up, small
          screens render cards. For ScrollXHints see the comment on the open
          orders table */}
      <ScrollXHints
        actionWidth={POSITIONS_ACTION_W}
        empty={positions.length === 0}
      >
        <div className={POSITIONS_MIN_W}>
          <div
            data-scroll-header
            className={`hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid ${POSITIONS_OUTER_COLS}`}
          >
            <div
              className={`grid items-center gap-2 ${POSITIONS_CONTENT_COLS}`}
            >
              <span>{t('misc-instrument')}</span>
              <span>{t('positions-position-size')}</span>
              {/* Each half of the merged header has its own explanation: the
                  two lines in this cell are two different prices, and one
                  sentence can't explain two numbers. The divider stays
                  outside both triggers — it's a separator belonging to
                  neither side (same as the perp positions table) */}
              <span>
                <LabelHint text={OPTION_ENTRY_PRICE_HINT}>
                  {t('perp-avg-entry-price')}
                </LabelHint>
                {' | '}
                <LabelHint text={OPTION_MARK_PRICE_HINT}>
                  {t('perp-mark-price-merged-header')}
                </LabelHint>
              </span>
              <span>{t('option-entry-premium')}</span>
              <span>{t('perp-opened')}</span>
              <span>{t('perp-unrealized-pnl-roe')}</span>
              <span>{t('positions-realized-pnl')}</span>
              <span>{t('tpsl-tp-sl')}</span>
            </div>
            <ActionHeader sticky={positions.length > 0} />
          </div>
          {positions.map((p) => (
            <OptionPositionRow
              key={`${p.ref.symbol}:${p.side}`}
              position={p}
              orders={orders}
              closing={close.isPending}
              marketClosing={marketClosing}
              onClose={() => setClosingPos(p)}
              onCloseAll={(args) => {
                setCloseAll({ position: p, ...args });
                setCloseAllOpen(true);
              }}
            />
          ))}
        </div>
      </ScrollXHints>
      {/* Close success/failure notices go through global toasts (see
          useCloseOptionPosition) */}

      {/* Content is portaled to body, so being outside the scroll container
          doesn't affect positioning */}
      {closeAllOpen && (
        <ModalSheet
          onClose={() => {
            // Can't close while the close request is in progress, so users
            // don't think it was called off
            if (!close.isPending) setCloseAllOpen(false);
          }}
          closable={!close.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('perp-close-whole-position-market')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('option-closes-closable-size-against-book-right')}
            </div>
            {closeAll && (
              <OptionCloseAllDetail
                position={closeAll.position}
                close={closeAll}
              />
            )}
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setCloseAllOpen(false)}
                disabled={close.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('perp-not-now')}
              </button>
              <button
                type='button'
                disabled={close.isPending}
                onClick={() => {
                  if (!closeAll) return;
                  close.mutate(closeAll.vars, {
                    onSuccess: () => setCloseAllOpen(false),
                  });
                }}
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {close.isPending ? t('positions-closing') : t('perp-close-all')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}

      {closing && (
        <ClosePositionDialog
          position={closing}
          exchangeName={
            EXCHANGE_NAMES[closing.ref.exchange] ?? closing.ref.exchange
          }
          pendingOrders={pendingCloseOrders(closing, orders)}
          close={close}
          onClose={() => setClosingPos(null)}
        />
      )}
    </>
  );
}

/**
 * Three-state protection cell for position rows.
 *
 * The "x/y 张" (x/y contracts) shown is converted by the server from the
 * same position snapshot (markets lacking `position.contracts` show only
 * the three states, no contract count — no guessing). The exchange-side
 * attached part is labeled "交易所侧" (Exchange side): showing it as
 * unprotected would push users to attach again, directly causing both
 * sides to close once each; but with no algo reconciliation, we only know
 * "the exchange accepted it at order time" — whether it has since
 * triggered/been canceled is unknown, so the badge also carries the
 * qualifier "状态以交易所为准" (exchange is authoritative on status), never
 * phrased as if protection were always in place.
 */
function PositionProtectionCell({
  position: p,
}: {
  position: OptionPanelPosition;
}) {
  const cov = p.coverage;
  const [managing, setManaging] = useState(false);
  const label =
    p.protection === 'full'
      ? t('option-protected')
      : p.protection === 'partial'
        ? t('option-partly-protected')
        : t('option-unprotected');
  const tone =
    p.protection === 'full'
      ? 'text-success'
      : p.protection === 'partial'
        ? 'text-warning'
        : 'text-muted-foreground';
  const qty =
    cov?.coveredContracts !== undefined && cov.totalContracts !== undefined
      ? t('option-v0-v1-contract', {
          v0: fmtQty(cov.coveredContracts),
          v1: fmtQty(cov.totalContracts),
        })
      : undefined;
  const exchangeSide = cov?.orders?.some((o) => o.exchangeAttached) ?? false;
  // Near-expiry reminder for surviving legs: applies if any opening order
  // still has an untriggered premium stop-loss (including exchange side)
  const decayNotice = cov?.orders?.some((o) =>
    summaryHasPremiumSlExposure(o.tpsl),
  )
    ? premiumDecayInForceNotice(parseOptionExpiryTs(p.ref.symbol))
    : undefined;
  /**
   * The pencil beside the value: this cell's **only entry**. The icon
   * matches the pencil beside values in the perp open orders table
   * (AmendIconButton): 12px, with the hit area enlarged to 44px by tap-area.
   *
   * A long position opens the **position-level protection set editor**
   * (#1492 phase 5, `OptionProtectionSetDialog`): every live leg on the
   * position in one list, submitted as one set. It needs no opening order
   * of ours — the set's base is the live position — so a position opened
   * outside Hoko can be protected too (the ⓘ still says it includes such a
   * position).
   *
   * A short has **no pencil** (#1492 stage 7): option protection sets are a
   * buyer's (the endpoint refuses shorts, `short_position_unsupported`) and
   * the per-order dialog it used to open is gone with per-order editing
   * (decision d). Its legs, if any, stay amendable and cancellable one by
   * one in the "止盈止损" (TP/SL) tab.
   */
  const editable = p.side === 'long';
  const editLabel =
    p.protection === 'none' ? t('tpsl-set-tp-sl') : t('tpsl-edit-tp-sl');
  /**
   * The qualifiers beyond the three states go into the ⓘ beside the value
   * (hover and tap paths, see Hint).
   *
   * Previously they were three or four lines of 10px text under the three
   * states, and appearing together they could stretch the whole table's row
   * height; while each is a "read this number this way" qualifier, not a
   * second fact alongside the state. Inside the ⓘ, the cell is always one
   * line: state + contract count + ⓘ + ✏️.
   *
   * **One qualifier per short line, no explanatory paragraphs**: why it
   * can't be attached (protection hangs on opening orders, the position
   * itself isn't an attachment point, positions opened elsewhere / before
   * a rebind / fill quantity not backfilled…) belongs in product docs;
   * crammed into a table cell's tooltip it can be neither finished nor
   * remembered. Only the **conclusion** goes here.
   */
  const notes: { text: string; tone?: string }[] = [];
  if (decayNotice)
    notes.push({ text: decayNotice.badge, tone: 'text-warning' });
  if (exchangeSide)
    notes.push({
      text: t(
        'option-includes-exchange-side-protection-exchange-authoritative',
      ),
    });
  if (cov?.foreignPosition)
    notes.push({ text: t('option-includes-position-not-opened-through-hoko') });
  return (
    // Left-aligned: data and headers in this table are all left-aligned
    // (same as the perp panel); on small-screen cards it also forms its own
    // line
    <span className='inline-flex flex-col items-start gap-0.5'>
      <span className={`flex items-center gap-1 ${tone}`}>
        <span>
          {label}
          {qty && <span className='ml-1 font-mono text-[10px]'>{qty}</span>}
        </span>
        {notes.length > 0 && (
          <Hint
            className={`shrink-0 ${notes.some((n) => n.tone) ? 'text-warning' : 'text-faint'}`}
            text={
              <span className='flex flex-col gap-1'>
                {notes.map((n) => (
                  <span key={n.text} className={n.tone}>
                    {n.text}
                  </span>
                ))}
              </span>
            }
          >
            {/* 12px, the same size as the edit pencil beside it: in this cell
                they're a pair (one explains, one acts), and different sizes
                would read as two kinds of thing */}
            <Info className='size-3' />
          </Hint>
        )}
        {editable && (
          /* tapToOpen={false}: this tap means "open the dialog", not "view
             the hint". On touch both would happen together — the dialog
             covers the screen with the hint still hanging over it, needing
             another tap to dismiss (see @hoko/ui tooltip.tsx) */
          <Tooltip tapToOpen={false}>
            <TooltipTrigger asChild>
              <button
                type='button'
                onClick={() => setManaging(true)}
                aria-label={editLabel}
                /* tap-area: the icon itself is only 12px, and on phones a
                   press mostly lands beside it. There's no other clickable
                   element within 44px of this cell, so enlarging it steals no
                   one's clicks */
                className='tap-area shrink-0 text-faint hover:text-primary'
              >
                <Pencil className='size-3' />
              </button>
            </TooltipTrigger>
            <TooltipContent>{editLabel}</TooltipContent>
          </Tooltip>
        )}
      </span>
      {managing && (
        <OptionProtectionSetDialog
          position={p}
          onClose={() => setManaging(false)}
        />
      )}
    </span>
  );
}

/**
 * One-line description of a conditional order's trigger (timed close shows
 * the time, price triggers show source ≥/≤ price)
 */
function conditionalTriggerText(c: ConditionalOrderView): string {
  if (c.kind === 'timed_close' && c.triggerAt !== undefined) {
    return t('option-close-v0', { v0: fmtTime(c.triggerAt) });
  }
  if (!c.trigger) {
    // A dormant breakeven backstop has no line until the first TP fills
    // (#1488); once armed it reads like any fixed stop below
    return isBreakevenBackstop(c) ? t('tpsl-breakeven-backstop-dormant') : '—';
  }
  const src = triggerSourceLabel(c.trigger);
  // Audit E9: a trailing TP/SL leg's trigger.price is actually the
  // **activation price**, and showing it directly as the trigger price
  // misleads users. Before activation it's explicitly labeled "激活价"
  // (Activation price); after activation, show the extreme and the actual
  // trigger price derived from it (pullback X%).
  if (c.trailing) {
    // The callback has two forms (percentage / absolute price gap, see
    // conditionalTrailing); option legs are always percentage, the absolute
    // form comes from perps' standalone trailing orders
    const pct = c.trailing.callbackPct;
    const cb =
      pct !== undefined
        ? t('option-fires-v0-retracement', { v0: fmtPct(pct) })
        : t('option-fires-v0-retracement-abs', {
            v0: fmtPx(c.trailing.callbackAbs ?? '0'),
          });
    const up = legFavorableUp(c);
    /**
     * Effective floor: of the hard stop line (stop tracked from open, #734)
     * and the breakeven line, take the side that **exits earlier** — engine's
     * own `trailingEffectiveFloor` (same as the perp panel's trailFloor).
     * Before activation this is what guards — previously this only printed
     * "未激活 · 激活价" (Not activated · Activation price), so a
     * tracked-from-open leg read as "no stop-loss yet", while it actually
     * guards a line from the moment of opening.
     */
    const floor = trailingEffectiveFloor({
      favorableUp: up,
      hardStop: Number(c.trailing.hardStopPrice),
      breakevenFloor: Number(c.effectiveTriggerPrice),
    });
    if (c.trailingExtreme === undefined) {
      if (floor !== undefined) {
        return t('option-cb-src-stop-line-v2-trails', {
          cb,
          src,
          v2: fmtPx(String(floor)),
          v3: fmtPx(c.trailing.activationPrice),
        });
      }
      return t('option-cb-not-active-src-activation-v2', {
        cb,
        src,
        v2: fmtPx(c.trailing.activationPrice),
      });
    }
    // After activation the pullback line and floor likewise take the side
    // that exits earlier (engine trailingTriggerLevel)
    const level = trailingTriggerLevel({
      favorableUp: up,
      extreme: Number(c.trailingExtreme),
      ...(pct !== undefined
        ? { callbackPct: Number(pct) }
        : { callbackAbs: Number(c.trailing.callbackAbs ?? 0) }),
      ...(floor !== undefined ? { breakevenFloor: floor } : {}),
    });
    return t('option-cb-active-src-extreme-v2-v3', {
      cb,
      src,
      v2: fmtPx(c.trailingExtreme),
      v3: fmtPx(String(level)),
    });
  }
  // #1511: a fixed stop held at the breakeven floor prints the user's own
  // price after it (trigger.price is the line in effect)
  return `${src} ${c.trigger.direction === 'risesTo' ? '≥' : '≤'} ${fmtPx(c.trigger.price)}${fixedLegFloorSuffix(c)}`;
}

/**
 * `conditionalTriggerText` plus the ⓘ behind its "（保本线）" tag (#1536):
 * the user's own price and why the floor fires live in the tooltip, not in
 * the cell
 */
function ConditionalTrigger({ leg }: { leg: ConditionalOrderView }) {
  const tip = leg.trigger ? fixedLegFloorTip(leg, fmtPx) : undefined;
  return (
    <>
      {conditionalTriggerText(leg)}
      {tip ? <InfoTip text={tip} className='ml-0.5' /> : null}
    </>
  );
}

/** Percentage display: drop meaningless trailing zeros ("5.00" → "5") */
function fmtPct(v: string): string {
  const n = Number(v);
  return Number.isFinite(n) ? String(truncTo(n, 2)) : v;
}

/**
 * Derived values for a group of conditional-order rows, **one copy shared
 * by card and wide-screen table**.
 *
 * Extracted because the group's two forms can't share one component: the
 * small-screen card is a `<div>`, the wide-screen row a `<tr>`, and `<tr>`
 * can only live in `<tbody>`. Computing in both places means criteria like
 * "which legs can still be canceled" or "what this group is called" would
 * sooner or later be missed on one side.
 */
function condGroupView(legs: ConditionalOrderView[]) {
  // Group-level fields from the first leg: legs from the same order
  // necessarily share contract/exchange
  const head = legs[0] as ConditionalOrderView;
  /**
   * The breakeven backstop (#1488) isn't a user leg: not amendable (api
   * `field_not_amendable`), no say in the group's kind or scope. Cancelling
   * the group still takes it along — it belongs to the group
   */
  const userLegs = legs.filter((l) => !isBreakevenBackstop(l));
  /**
   * Triggered legs can't be canceled or amended (the placed order is in
   * flight); the whole group is judged by "are there still legs that can
   * move"
   */
  const actionable = legs.filter(
    (l) => l.status === 'pending' || l.status === 'active',
  );
  return {
    head,
    actionable,
    /**
     * TP/SL legs amend protection; entry triggers / timed closes (the "计划委托"
     * (Plan orders) tab, #1454) amend an order not yet placed, through their
     * own dialog (see ConditionalsTable's amend dispatch)
     */
    amendable: actionable.filter(
      (l) =>
        ((l.kind === 'tp' || l.kind === 'sl') && !isBreakevenBackstop(l)) ||
        isAmendablePlanLeg(l),
    ),
    /**
     * "已改" (Amended) if any leg in the group was amended: the button is
     * group-level, so the badge can only be group-level
     */
    amended: legs.some((l) => l.amendedAt),
    /**
     * Type: a single leg still says what it is; multiple legs are a whole
     * protection set, written as one word — per-leg "止盈/止损" (TP/SL) is in
     * each line's leg name, and listing it again in this cell prints the same
     * information twice. Staged (multi-tier TP) is labeled separately: users
     * see it as a different thing from "one TP, one SL".
     */
    kindLabel: !userLegs[0]
      ? // Only the backstop left in the list (its stops are gone)
        t('tpsl-breakeven-backstop')
      : userLegs.length === 1
        ? CONDITIONAL_KIND_TEXT[userLegs[0].kind]
        : userLegs.filter((l) => l.kind === 'tp').length > 1
          ? t('tpsl-staged-tp-sl')
          : t('tpsl-tp-sl'),
    /**
     * **How much this group covers**: a TP/SL leg's `quantity` is a ratio
     * (%), based on the filled quantity of the opening order it's attached
     * to. All legs at 100% → whole order; any one short → partial.
     *
     * `undefined` = can't tell (some leg reported no ratio, or the group
     * isn't tp/sl at all) — then this chip isn't drawn. **No guessing**:
     * drawing "can't read" as "全部" (All) makes users think protection is
     * full.
     *
     * Same definition as the perp panel's `whole`, but **worded
     * differently**: on perps one position is one order, hence "全部仓位"
     * (Whole position); option protection hangs on **opening orders**, and a
     * net position can be built from several orders each with its own
     * protection set, so here we only dare say "all/part of this order".
     */
    scope: userLegs.every((l) => l.kind === 'tp' || l.kind === 'sl')
      ? userLegs.some((l) => l.quantity === undefined)
        ? undefined
        : userLegs.every((l) => Number(l.quantity) >= 100)
      : undefined,
    /**
     * Position-level set (#1492, `scope: 'position'`): the ratio is of the
     * position frozen at write time, not of an order, so the chip above
     * must say "position" — "whole order" would name an order that doesn't
     * exist. Only when every user leg says so; legs from an api that
     * predates the field read as order legs, as before.
     */
    ofPosition:
      userLegs.length > 0 && userLegs.every((l) => l.scope === 'position'),
  };
}

/**
 * Leg name (TP/SL) in the per-leg small text. English uses the short TP /
 * SL rather than full words (dedicated strings perp-leg-tp / perp-leg-sl,
 * same as the perp panel's legShort): it's **printed on every line** in
 * both the trigger condition and quantity cells, and `Take-profit` alone
 * eats nearly half that cell's width, truncating the trigger price
 * instead. Entry triggers / timed closes have no "leg" (one per group in
 * that tab), returning undefined.
 */
function condLegTag(l: ConditionalOrderView): string | undefined {
  // The breakeven backstop (#1488) is named for what it is: printing "SL"
  // next to "Remaining" would read as a second stop the user set
  if (isBreakevenBackstop(l)) return t('tpsl-breakeven-backstop');
  if (l.kind === 'tp') return t('perp-leg-tp');
  if (l.kind === 'sl') return t('perp-leg-sl');
  return undefined;
}

function condLegColor(kind: ConditionalOrderView['kind']): string {
  return kind === 'tp' ? 'text-up' : 'text-down';
}

/**
 * One leg's quantity cell: entry triggers in contracts, TP/SL as a
 * percentage
 */
function condQtyText(l: ConditionalOrderView): string {
  // Whole leg: "group base − what the group already closed" (#1488)
  if (isBreakevenBackstop(l)) return t('tpsl-breakeven-backstop-remaining');
  if (l.quantity === undefined) return t('misc-all');
  return l.kind === 'entry'
    ? t('option-quantity-contract', { quantity: l.quantity })
    : `${l.quantity}%`;
}

/**
 * Near-expiry reminder for surviving legs (leg-level criterion;
 * trigger.source is on the row): an untriggered stop-loss leg on the
 * **premium axis** (option mark price / option last price — theta erodes
 * the premium itself, pressing on both tracks) + the contract entering the
 * decay warning window. TP isn't flagged — decay only makes it harder to
 * trigger, not collateral damage.
 */
function condDecayNotice(l: ConditionalOrderView) {
  return l.kind === 'sl' &&
    (l.status === 'pending' || l.status === 'active') &&
    isPremiumAxisSource(l.trigger?.source)
    ? premiumDecayInForceNotice(parseOptionExpiryTs(l.symbol))
    : undefined;
}

/**
 * "最近失效" (Recently terminated) divider in the small-screen card list
 * (on wide screens it's a full td row in the table)
 */
function TerminatedDivider() {
  return (
    <div className='px-1 pt-3 pb-1 text-[10px] text-faint'>
      {t('tpsl-recently-voided-last-24h')}
    </div>
  );
}

/** One leg's status node (the table's status cell) */
function CondLegStatus({ leg: l }: { leg: ConditionalOrderView }) {
  return (
    <CondStatusView
      status={l.status}
      decayNotice={condDecayNotice(l)}
      reason={conditionalFailReason(l)}
    />
  );
}

/**
 * When a group's legs all share one status, print a single value
 * (2026-10-16 user feedback: "止盈 监控中 / 止损 监控中" (TP Monitoring / SL
 * Monitoring) on two lines say the same thing). Execution failures aren't
 * merged: failure reasons differ per leg and must each print under their
 * own line. Returns undefined = can't merge; the caller splits per leg as
 * before.
 */
function condMergedStatus(legs: ConditionalOrderView[]): ReactNode | undefined {
  const [first] = legs;
  if (
    !first ||
    legs.length < 2 ||
    first.status === 'failed' ||
    legs.some((l) => l.status !== first.status)
  ) {
    return undefined;
  }
  return (
    <CondStatusView
      status={first.status}
      // The near-expiry reminder only applies to stop-loss legs; if any leg
      // in the group matches, hang it after the merged status
      decayNotice={legs.map(condDecayNotice).find(Boolean)}
      reason={undefined}
    />
  );
}

function CondStatusView({
  status,
  decayNotice,
  reason,
}: {
  status: ConditionalOrderView['status'];
  decayNotice: ReturnType<typeof condDecayNotice>;
  reason: string | undefined;
}) {
  return (
    <>
      {/* The near-expiry reminder is collapsed into an ⓘ after the status
          value (2026-10-16 user feedback): the whole sentence "临近到期 12h ·
          止损可能被衰减提前触发" (Expiring in 12h · SL may trigger early from
          decay) was long and loud in this column, stretching one status line
          into two. The full explanation is in the hover / tap hint; screen
          readers still read the short phrase (sr-only) */}
      <span className='inline-flex items-center gap-1'>
        <span
          className={
            status === 'triggered'
              ? 'text-warning'
              : status === 'active'
                ? 'text-primary'
                : status === 'failed'
                  ? 'text-destructive'
                  : 'text-muted-foreground'
          }
        >
          {CONDITIONAL_STATUS_TEXT[status]}
        </span>
        {decayNotice && (
          <Hint
            className='inline-flex items-center text-warning'
            text={decayNotice.detail}
          >
            <Info aria-hidden className='size-3' />
            <span className='sr-only'>{decayNotice.badge}</span>
          </Hint>
        )}
      </span>
      {/* "执行失败" (Execution failed) by itself explains nothing — the
          reason is on the row, so print it */}
      {reason && (
        <span className='block text-[10px] text-muted-foreground'>
          {reason}
        </span>
      )}
      {status === 'pending' && (
        <span className='block text-[10px] text-faint'>
          {t('option-takes-effect-once-entry-fills')}
        </span>
      )}
    </>
  );
}

/**
 * Conditional order table: entry triggers / timed closes / TP/SL legs
 * monitored platform-side by the engine, split by intent into the plan /
 * TP/SL / trailing·chase subtabs under "当前委托" (Open orders) (same table,
 * different rows). pending (TP/SL legs awaiting the opening fill) and active
 * are cancelable; triggered is read-only (placed order in flight).
 *
 * ## One row = one group
 *
 * Grouping is done by the caller (see the panel's `condRows`, which also
 * feeds tab counts and empty-state criteria): in the "止盈止损" (TP/SL) tab
 * one row is **all legs of one placement** — one opening order's set, or a
 * position-level set (#1492) — (criterion same as the perp panel's
 * `groupPlatformCondByOrder`, which is authoritative) — a
 * staged TP template lays down three legs, "2 TP tiers + 1 SL"; one leg
 * per row shows users three unrelated orders, while they were placed
 * together and should be canceled together. In the other two tabs each leg
 * is its own group, rendering identically to before the merge.
 *
 * ## Small-screen cards / wide-screen table
 *
 * Same shape as "限价 | 市价" (Limit | Market) and "当前仓位" (Positions)
 * (skeleton in `OrderCard`): on small screens one group is one card, "what
 * it is" goes in the chip row, "what price / how much" in the field area,
 * "what you can do" as full-width bottom buttons. Previously these three
 * tabs were a 520px-wide horizontally scrolling table on phones — four
 * subtabs under one "当前委托" (Open orders), each switch changing the
 * layout, and the right columns (quantity / status / actions) were simply
 * invisible at 375px.
 */
function ConditionalsTable({
  groups,
  terminated = [],
  positions,
  openOrderIds,
}: {
  /**
   * One group = one row; `legs` has at least one, with in-group leg order
   * set by the grouping function (TP first, SL after)
   */
  groups: { key: string; legs: ConditionalOrderView[] }[];
  /**
   * **Recently terminated** rows (within 24h, see the server's
   * TERMINATED_VISIBLE_MS), placed after managed rows, separated by a
   * divider note.
   *
   * Mixing them into `groups` won't do: tab counts and empty-state criteria
   * rest on "every row in this tab is still alive", and these rows can't be
   * canceled nor represent any protection still in effect. But hiding them
   * entirely is worse — after a user's plan order is rejected on trigger,
   * the panel goes blank, with no way to confirm "it ever existed".
   */
  terminated?: { key: string; legs: ConditionalOrderView[] }[];
  /**
   * Current positions and the open option orders' ids (`undefined` =
   * unknown): with them every tab decides whether a row's TP/SL legs belong
   * to a long position's protection set (#1492 phase 6, see
   * `optionRowTpslEditTarget`). The trailing tab needs it as much as the
   * TP/SL tab: a trailing leg can be a member of the set too.
   */
  positions: readonly OptionPanelPosition[];
  openOrderIds: ReadonlySet<string> | undefined;
}) {
  // Shares the same cancel dispatcher as the position management page (see
  // lib/activity-actions.ts): only the platform-side half is used here;
  // exchange-side plan orders currently exist only for perps
  const trigger = useCancelTriggerOrder();
  /**
   * Target legs to cancel (single legs also go through the confirm dialog;
   * see the note on the button below)
   */
  const [confirming, setConfirming] = useState<ConditionalOrderView[] | null>(
    null,
  );
  /**
   * Amend managed legs (trigger price / pullback size): submit carries these
   * rows' revisions for CAS
   */
  const [amending, setAmending] = useState<string[] | null>(null);
  const targetOf = (legs: ConditionalOrderView[]) =>
    optionRowTpslEditTarget(legs, positions, openOrderIds);
  /**
   * The position's protection set editor opened from a row (#1492 phase 6):
   * its amend, or its cancel with the row's legs taken out of the list
   * (`removeLegIds`) — removing a member of a set goes through the set like
   * any other edit, so breakeven and its backstop stay consistent; the api
   * refuses the per-leg cancel for it (`position_protection_active`).
   * Position snapshot kept for identity; the dialog gets the live row
   */
  const [setEdit, setSetEdit] = useState<{
    position: OptionPanelPosition;
    removeLegIds?: string[];
  } | null>(null);
  const setEditPosition =
    setEdit &&
    (positions.find(
      (p) =>
        p.side === 'long' &&
        p.accountId === setEdit.position.accountId &&
        p.ref.exchange === setEdit.position.ref.exchange &&
        p.ref.symbol === setEdit.position.ref.symbol,
    ) ??
      setEdit.position);
  const openAmend = (
    legs: ConditionalOrderView[],
    amendable: ConditionalOrderView[],
  ) => {
    const target = targetOf(legs);
    if (target.kind === 'set') setSetEdit({ position: target.position });
    else setAmending(amendable.map((l) => l.id));
  };
  const openCancel = (
    legs: ConditionalOrderView[],
    actionable: ConditionalOrderView[],
  ) => {
    const target = targetOf(legs);
    if (target.kind === 'set') {
      setSetEdit({
        position: target.position,
        // The backstop isn't a card (server-managed): it follows whatever
        // the submit leaves, cancelled once its stops are gone
        removeLegIds: actionable
          .filter((l) => !isBreakevenBackstop(l))
          .map((l) => l.id),
      });
    } else setConfirming(actionable);
  };
  /**
   * The amend button: legacy rows whose position-level legs have no long
   * position on the panel can't be amended anywhere (the api refuses the
   * single-leg PATCH; the set needs the position) — only cancelled
   */
  const canAmend = (legs: ConditionalOrderView[]) => {
    const target = targetOf(legs);
    return target.kind === 'set' || target.amendable;
  };
  /**
   * The first leg, used repeatedly in the confirm dialog (with a single leg
   * it's everything); `confirming` is always a non-empty array
   */
  const head0 = confirming?.[0] as ConditionalOrderView | undefined;
  // The list polls every 10s: while the dialog is open the latest snapshot
  // wins (revision changes as the engine advances)
  const amendingLive = amending
    ? groups.flatMap((g) => g.legs).filter((l) => amending.includes(l.id))
    : [];
  /**
   * Managed rows first, terminated after. `dead` only affects how the row is
   * drawn (greyed + no buttons), not grouping — both batches arrive already
   * grouped.
   */
  const allGroups = [
    ...groups.map((g) => ({ ...g, dead: false })),
    ...terminated.map((g) => ({ ...g, dead: true })),
  ];
  /**
   * Insert a note before the first terminated row: without it, grey rows
   * read as "still awaiting trigger"
   */
  const firstDead = terminated.length > 0 ? groups.length : -1;
  /**
   * Labels and placement of the amend/cancel buttons, shared by card and
   * table row (rendered in two looks)
   */
  const amendLabel = (amended: boolean) =>
    tNodes('option-amend-v0', {
      v0: amended && (
        <span className='ml-1 text-[9px] text-primary'>
          {t('option-amended')}
        </span>
      ),
    });

  return (
    <>
      {/* Small screens: cards (skeleton in OrderCard, same as the other
          three subtabs) */}
      <div className='md:hidden'>
        {allGroups.map(({ key, legs, dead }, i) => {
          const {
            head,
            actionable,
            amendable,
            amended,
            kindLabel,
            scope,
            ofPosition,
          } = condGroupView(legs);
          /**
           * The one or two chips at the start of the chip row.
           *
           * **The word "止盈止损" (TP/SL) isn't printed**: users came in from
           * the "止盈止损" (TP/SL) subtab, so every card in this tab saying
           * the same word says nothing. What really can't be seen is
           * coverage — whether this protection set covers all or part of
           * that order — so the slot goes to it.
           *
           * "分批止盈止损" (Staged TP/SL), "入场触发" (Entry trigger), "定时平
           * 仓" (Timed close), "止盈" (TP), "止损" (SL) **are still printed**:
           * they say something the tab hasn't. Coverage then follows as
           * another chip; both are present. When coverage can't be told
           * (some leg reported no ratio, or the group isn't tp/sl at all)
           * there's only the type name.
           */
          const showKind = kindLabel !== t('tpsl-tp-sl');
          const scopeText =
            scope === undefined
              ? undefined
              : ofPosition
                ? scope
                  ? t('perp-whole-position')
                  : t('perp-partial-position')
                : scope
                  ? t('option-whole-order')
                  : t('option-part-order');
          return (
            <Fragment key={key}>
              {i === firstDead && <TerminatedDivider />}
              <div
                className={cn(
                  'border-border/60 border-b last:border-0',
                  dead && 'opacity-70',
                )}
              >
                <OrderCard
                  name={head.symbol}
                  nameOwnLine
                  meta={fmtTime(head.createdAt)}
                  chips={
                    <>
                      {/* Neither chip is impossible: when showKind is false
                        kindLabel is always "止盈止损" (TP/SL), which must be
                        a tp/sl group, and scope either has a value or is
                        "some leg reported no ratio" — the latter falls back
                        to the type name, so the chip row never opens empty */}
                      {showKind || scopeText === undefined ? (
                        <CardChip tone='accent'>{kindLabel}</CardChip>
                      ) : null}
                      {scopeText && (
                        <CardChip
                          tone={showKind ? 'neutral' : 'accent'}
                          hint={t(
                            'option-percentage-measured-against-entry-orders-filled',
                          )}
                        >
                          {scopeText}
                        </CardChip>
                      )}
                      <ExchangeTag
                        exchange={head.exchange}
                        simulated={head.simulated}
                        className={CHIP_SIZE}
                      />
                      {/* Platform-side conditional order status is the star of
                        this tab ("待激活" (Pending activation) = still waiting
                        for the opening fill, different from "监控中"
                        (Monitoring)), unlike the other tabs where everything
                        is uniformly open — so status is printed here. When
                        multiple legs share a status, print only one */}
                      {[...new Set(legs.map((l) => l.status))].map((s) => (
                        <CardChip
                          key={s}
                          tone={
                            s === 'triggered'
                              ? 'warning'
                              : s === 'active'
                                ? 'accent'
                                : 'neutral'
                          }
                          {...(s === 'pending'
                            ? {
                                hint: t('option-takes-effect-once-entry-fills'),
                              }
                            : {})}
                        >
                          {CONDITIONAL_STATUS_TEXT[s]}
                        </CardChip>
                      ))}
                      {/* Near-expiry reminder judged per leg; if any leg in
                          the group matches, hang one (details in the hint) */}
                      {(() => {
                        const notice = legs.map(condDecayNotice).find(Boolean);
                        return notice ? (
                          <CardChip tone='warning' hint={notice.detail}>
                            {notice.badge}
                          </CardChip>
                        ) : null;
                      })()}
                    </>
                  }
                  actions={
                    actionable.length > 0 ? (
                      <>
                        {amendable.length > 0 && canAmend(legs) && (
                          <CardButton
                            onClick={() => openAmend(legs, amendable)}
                            disabled={trigger.isPending}
                          >
                            {amendLabel(amended)}
                          </CardButton>
                        )}
                        <CardButton
                          onClick={() => openCancel(legs, actionable)}
                          disabled={trigger.isPending}
                        >
                          {t('positions-cancel')}
                        </CardButton>
                      </>
                    ) : undefined
                  }
                >
                  <CardFields>
                    {legs.map((l) => {
                      const tag = condLegTag(l);
                      const label = (text: string) =>
                        tag ? (
                          <>
                            <span className={condLegColor(l.kind)}>{tag}</span>{' '}
                            {text}
                          </>
                        ) : (
                          text
                        );
                      return (
                        <Fragment key={l.id}>
                          {/* A trailing leg's trigger condition is a full
                            sentence (pullback / activation price / extreme),
                            spanning two columns — squeezed into half a
                            column it'd just be truncated */}
                          <CardField
                            span={l.trailing ? 2 : undefined}
                            label={label(t('option-trigger'))}
                            value={<ConditionalTrigger leg={l} />}
                            // Wrap the trigger price when it doesn't fit,
                            // never truncate (see CardField's wrap)
                            wrap
                          />
                          <CardField
                            label={label(t('order-quantity'))}
                            value={condQtyText(l)}
                            align={l.trailing ? 'start' : 'end'}
                            {...(l.trailing ? { span: 2 as const } : {})}
                          />
                        </Fragment>
                      );
                    })}
                  </CardFields>
                </OrderCard>
              </div>
            </Fragment>
          );
        })}
      </div>

      {/* Wide screens: table */}
      <div className='hidden overflow-x-auto md:block'>
        <table className='w-full min-w-130 text-left text-xs'>
          <thead>
            <tr className='border-border border-b text-[11px] text-muted-foreground'>
              <th className='py-2 pr-3 font-normal'>{t('misc-instrument')}</th>
              <th className='py-2 pr-3 font-normal'>{t('positions-type')}</th>
              <th className='py-2 pr-3 font-normal'>{t('option-trigger')}</th>
              <th className='py-2 pr-3 font-normal'>{t('order-quantity')}</th>
              <th className='py-2 pr-3 font-normal'>{t('order-status')}</th>
              <th className='py-2 font-normal' />
            </tr>
          </thead>
          <tbody>
            {allGroups.map(({ key, legs, dead }, i) => {
              const { head, actionable, amendable, amended, kindLabel } =
                condGroupView(legs);
              /**
               * One line per leg: the three cells' line order comes from the
               * same legs, so scanning one line across matches the three
               * numbers
               */
              const legLines = (
                render: (l: ConditionalOrderView) => ReactNode,
              ) =>
                legs.length === 1 ? (
                  render(head)
                ) : (
                  <span className='flex flex-col gap-0.5 leading-tight'>
                    {legs.map((l) => (
                      <span
                        key={l.id}
                        className='flex items-baseline gap-1 whitespace-nowrap'
                      >
                        {/* The leg name follows the value (TP in up color,
                            SL in down color): merged into one row, this is
                            the only place left that says "which leg this
                            number belongs to" */}
                        <span
                          className={`shrink-0 text-[10px] ${condLegColor(l.kind)}`}
                        >
                          {condLegTag(l)}
                        </span>
                        <span className='min-w-0'>{render(l)}</span>
                      </span>
                    ))}
                  </span>
                );
              return (
                <Fragment key={key}>
                  {i === firstDead && (
                    <tr>
                      <td
                        colSpan={6}
                        className='pt-3 pb-1 text-[10px] text-faint'
                      >
                        {t('tpsl-recently-voided-last-24h')}
                      </td>
                    </tr>
                  )}
                  <tr
                    className={cn(
                      'border-border/60 border-b',
                      dead && 'opacity-70',
                    )}
                  >
                    <td className='py-2.5 pr-3'>
                      {/* No wrapping: on narrow screens an option contract
                        code would fold into three lines
                        "BTC-/25SEP26-/80000-C". This table scrolls sideways
                        anyway (min-w); better scroll than fold */}
                      <div className='whitespace-nowrap font-mono font-semibold text-[11px]'>
                        {head.symbol}
                      </div>
                      <div className='text-[10px] text-faint'>
                        {EXCHANGE_NAMES[head.exchange] ?? head.exchange}
                        {head.simulated && (
                          <span className='ml-1 font-semibold text-warning'>
                            {t('shell-demo')}
                          </span>
                        )}
                      </div>
                    </td>
                    {/* Same as above: "分批止盈止损" (Staged TP/SL) would fold
                        into a column of single characters on narrow screens */}
                    <td className='whitespace-nowrap py-2.5 pr-3'>
                      {kindLabel}
                    </td>
                    <td className='py-2.5 pr-3 font-mono text-[11px]'>
                      {legLines((l) => (
                        <ConditionalTrigger leg={l} />
                      ))}
                    </td>
                    <td className='py-2.5 pr-3 font-mono text-[11px]'>
                      {legLines((l) => condQtyText(l))}
                    </td>
                    {/* Merged into one value when statuses agree, otherwise
                        one line per leg (see condMergedStatus) */}
                    <td className='py-2.5 pr-3'>
                      {condMergedStatus(legs) ??
                        legLines((l) => <CondLegStatus leg={l} />)}
                    </td>
                    <td className='py-2.5 text-right'>
                      {actionable.length > 0 && (
                        <span className='inline-flex items-center gap-1'>
                          {amendable.length > 0 && canAmend(legs) && (
                            <button
                              type='button'
                              onClick={() => openAmend(legs, amendable)}
                              className='pointer-coarse:min-h-7 rounded border border-input px-2 py-1 text-[11px] text-muted-foreground hover:border-primary hover:text-primary'
                            >
                              {amendLabel(amended)}
                            </button>
                          )}
                          <button
                            type='button'
                            // Canceling always asks first, single legs
                            // included: what's canceled is **protection still
                            // in effect**, and a mis-tap leaves the order
                            // naked from then on. Perps cancel single legs
                            // directly; options don't follow — they always
                            // asked every time. A protection set's legs
                            // open the set editor instead (its confirm is
                            // the ask)
                            onClick={() => openCancel(legs, actionable)}
                            disabled={trigger.isPending}
                            className='pointer-coarse:min-h-7 rounded border border-input px-2 py-1 text-[11px] text-muted-foreground hover:border-destructive hover:text-destructive disabled:opacity-50'
                          >
                            {t('positions-cancel')}
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Plan rows are one leg each (entry trigger / timed close): their own
          dialog, not the protection-leg one (#1454) */}
      {amendingLive.length === 1 &&
      amendingLive[0] &&
      (amendingLive[0].kind === 'entry' ||
        amendingLive[0].kind === 'timed_close') ? (
        <OptionPlanAmendDialog
          leg={amendingLive[0]}
          onClose={() => setAmending(null)}
        />
      ) : (
        amendingLive.length > 0 && (
          // Group-level entry: the dialog lays out the form per leg itself
          // (identical to before the merge for a single leg). In the TP/SL
          // tab this is what a `legacy` row opens (#1492 stage 7: the
          // per-order TP/SL dialogs are gone; a `set` row opens the
          // protection set editor below instead)
          <AmendConditionalDialog
            items={amendingLive}
            onClose={() => setAmending(null)}
          />
        )
      )}
      {setEdit && setEditPosition && (
        <OptionProtectionSetDialog
          position={setEditPosition}
          removeLegIds={setEdit.removeLegIds}
          onClose={() => setSetEdit(null)}
        />
      )}
      {/* A single leg keeps the original sentence (what it is, where, what
          canceling does — it already says it all); multiple legs switch to
          "cancel together" wording and list every leg — the user tapped
          one row, but two or three get canceled */}
      {confirming && (
        <ModalSheet onClose={() => setConfirming(null)} className='md:w-100'>
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('option-cancel-conditional-order')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {confirming.length > 1
                ? t('option-these-legs-all-sit-one-order')
                : tNodes('option-v0-v1-v2-once-canceled-no', {
                    v0: head0 ? conditionalKindText(head0) : '—',
                    v1: head0?.symbol ?? '—',
                    v2: head0 ? conditionalTriggerText(head0) : '—',
                    v3:
                      head0?.kind === 'tp' || head0?.kind === 'sl'
                        ? t('option-legs-tp-sl-protection-goes')
                        : '',
                  })}
            </div>
            {confirming.length > 1 && (
              <ConfirmDetail
                rows={[
                  [t('misc-instrument'), head0?.symbol ?? '—'],
                  ...confirming.map(
                    (l) =>
                      [conditionalKindText(l), conditionalTriggerText(l)] as [
                        string,
                        string,
                      ],
                  ),
                ]}
              />
            )}
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setConfirming(null)}
                disabled={trigger.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('positions-keep')}
              </button>
              <button
                type='button'
                disabled={trigger.isPending}
                onClick={() =>
                  confirming.length > 1
                    ? trigger.cancelPlatformGroup(
                        confirming.map((l) => l.id),
                        { onSuccess: () => setConfirming(null) },
                      )
                    : trigger.cancelPlatformSide(head0?.id ?? '', {
                        onSuccess: () => setConfirming(null),
                      })
                }
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {trigger.isPending
                  ? t('positions-canceling')
                  : t('positions-cancel')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
    </>
  );
}

/**
 * One settlement row (row contract of the server's /options/settlements;
 * environment badge frozen per row)
 */
interface SettlementRow {
  exchange: string;
  symbol: string;
  side?: 'long' | 'short';
  quantity?: string;
  settlementPrice?: string;
  pnl: string;
  pnlCurrency: string;
  simulated: boolean;
  settledTs: number;
}

/**
 * Settlements tab: settlement history of expiry settlement/exercise,
 * display-only. Quantity is in base (the server stores base; Deribit
 * contracts equal base); OKX expired contracts are often delisted and the
 * multiplier unavailable, so quantity and settlement price may be absent —
 * PnL is the star of this table.
 */
function SettlementsTable({
  rows,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  rows: SettlementRow[];
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  /**
   * One row's derived values, shared by card and table row (extracted for
   * the same reason as condGroupView)
   */
  const view = (r: SettlementRow) => {
    const s = parseOptionSymbol(r.symbol);
    return {
      s,
      // Same definition as the positions table: shown by direction relative
      // to the underlying (buy call / sell put = long)
      bullish: r.side ? isBullishOnUnderlying(r.side, s.isPut) : undefined,
      up: Number(r.pnl) >= 0,
      qtyText: r.quantity ? `${fmtQty(r.quantity)} ${s.asset}` : '—',
      priceText: r.settlementPrice
        ? `${fmtPx(r.settlementPrice)} ${s.unit}`
        : '—',
    };
  };
  return (
    <div>
      {/* Small screens: cards (skeleton in OrderCard, same as the panel's
          other tabs) */}
      <div className='md:hidden'>
        {rows.map((r) => {
          const { s, bullish, up, qtyText, priceText } = view(r);
          return (
            <div
              key={`${r.exchange}:${r.symbol}:${r.settledTs}`}
              className='border-border/60 border-b last:border-0'
            >
              <OrderCard
                name={r.symbol}
                nameOwnLine
                meta={fmtTime(r.settledTs)}
                chips={
                  <>
                    {bullish === undefined ? (
                      <CardChip
                        hint={t('option-entries-such-worthless-expiry-do-not')}
                      >
                        —
                      </CardChip>
                    ) : (
                      <CardChip tone={bullish ? 'up' : 'down'}>
                        {bullish ? t('positions-long') : t('positions-short')}·
                        {s.kind}
                      </CardChip>
                    )}
                    <ExchangeTag
                      exchange={r.exchange}
                      simulated={r.simulated}
                      className={CHIP_SIZE}
                    />
                  </>
                }
              >
                <CardFields>
                  <CardField label={t('order-quantity')} value={qtyText} />
                  <CardField
                    label={t('option-settlement-price')}
                    value={priceText}
                    align='end'
                  />
                  <CardField
                    label={t('option-settlement-pnl')}
                    value={fmtSignedPnl(r.pnl, r.pnlCurrency)}
                    tone={up ? 'text-up' : 'text-down'}
                  />
                </CardFields>
              </OrderCard>
            </div>
          );
        })}
      </div>

      {/* Wide screens: table */}
      <div className='hidden overflow-x-auto md:block'>
        <table className='w-full min-w-130 text-left text-xs'>
          <thead>
            <tr className='border-border border-b text-[11px] text-muted-foreground'>
              <th className='py-2 pr-3 font-normal'>{t('misc-instrument')}</th>
              <th className='py-2 pr-3 font-normal'>{t('order-side')}</th>
              <th className='py-2 pr-3 text-right font-normal'>
                {t('order-quantity')}
              </th>
              <th className='py-2 pr-3 text-right font-normal'>
                {t('option-settlement-price')}
              </th>
              <th className='py-2 pr-3 text-right font-normal'>
                {t('option-settlement-pnl')}
              </th>
              <th className='py-2 text-right font-normal'>
                {t('option-settled')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const { s, bullish, up, qtyText, priceText } = view(r);
              return (
                <tr
                  key={`${r.exchange}:${r.symbol}:${r.settledTs}`}
                  className='border-border/60 border-b font-mono text-[11px]'
                >
                  <td className='py-2.5 pr-3'>
                    <div className='font-semibold'>{r.symbol}</div>
                    <div className='font-sans text-[10px] text-faint'>
                      {EXCHANGE_NAMES[r.exchange] ?? r.exchange}
                      {r.simulated && (
                        <span className='ml-1 font-semibold text-warning'>
                          {t('shell-demo')}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className='py-2.5 pr-3 font-sans'>
                    {bullish === undefined ? (
                      <Hint
                        className='text-faint'
                        text={t('option-entries-such-worthless-expiry-do-not')}
                      >
                        —
                      </Hint>
                    ) : (
                      <span className={bullish ? 'text-up' : 'text-down'}>
                        {bullish ? t('positions-long') : t('positions-short')}·
                        {s.kind}
                      </span>
                    )}
                  </td>
                  <td className='py-2.5 pr-3 text-right'>{qtyText}</td>
                  <td className='py-2.5 pr-3 text-right'>{priceText}</td>
                  <td
                    className={`py-2.5 pr-3 text-right ${up ? 'text-up' : 'text-down'}`}
                  >
                    {fmtSignedPnl(r.pnl, r.pnlCurrency)}
                  </td>
                  <td className='py-2.5 text-right'>{fmtTime(r.settledTs)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {/* "加载更多" (Load more): cursor-pagination entry, disappears on the
          last page (same shape as the perp panel) */}
      {hasMore && (
        <div className='border-border/60 border-t px-3 py-2.5 text-center'>
          <button
            type='button'
            onClick={onLoadMore}
            disabled={loadingMore}
            className='tap-h text-[12px] text-primary hover:brightness-110 disabled:opacity-40'
          >
            {loadingMore ? t('shell-loading') : t('order-load-more')}
          </button>
        </div>
      )}
    </div>
  );
}

export function OptionActivityPanel({
  highlightOrderId,
  initialTab,
}: {
  /**
   * Exchange order ID just placed: the panel highlights that row, working
   * with the success view's navigation to point out "your order is here"
   */
  highlightOrderId?: string;
  /**
   * Which tab to start on at mount (initial value only, see
   * lib/trade-page-carry.ts); defaults to "当前委托" (Open orders)
   */
  initialTab?: 'positions';
}) {
  const [tab, setTab] = useState<
    'orders' | 'positions' | 'orderHistory' | 'fillHistory' | 'settlements'
  >(initialTab ?? 'orders');
  /**
   * Subtab under "当前委托" (Open orders); switching main tabs doesn't reset
   * it (users come back to the tab they were on)
   */
  const [sub, setSub] = useState<OrderSubTab>('plain');
  const rootRef = useRef<HTMLElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);

  const ordersQ = useOptionOpenOrders();
  const orders = ordersQ.data?.orders ?? [];
  const ordersError = ordersQ.data?.error
    ? (ACTIVITY_ERROR_TEXT[ordersQ.data.error] ??
      t('option-open-orders-unavailable-right-now'))
    : undefined;

  const posQ = useOptionPositions();
  const positions = posQ.data?.positions ?? [];
  const posError = posQ.data?.error;

  const conditionalsQ = useConditionalOrders();
  const conditionals = conditionalsQ.data?.items ?? [];
  const terminated = conditionalsQ.data?.terminated ?? [];
  /**
   * Conditional orders are split into three subtabs by **what the order is
   * for** (criteria shared with the perp panel, see lib/order-subtabs.ts):
   * entry triggers and timed closes are "计划委托" (Plan orders), fixed /
   * staged TP/SL legs are "止盈止损" (TP/SL), legs with trailing are
   * "移动/追踪委托" (Trailing/Chase orders). Options have no exchange-side
   * plan orders; all three tabs' rows come from this one platform-side
   * list.
   */
  const condBy = {
    plan: conditionals.filter((o) => platformOrderSubTab(o) === 'plan'),
    tpsl: conditionals.filter((o) => platformOrderSubTab(o) === 'tpsl'),
    trail: conditionals.filter((o) => platformOrderSubTab(o) === 'trail'),
  };
  /**
   * Each tab's **rows**: the "止盈止损" (TP/SL) tab groups by placement
   * (one row = all legs of one set, see ConditionalsTable), the other two
   * tabs have one leg per row — plan orders are independent entry/timed
   * orders, and trailing legs sit in their own tab (merging across tabs
   * would draw another tab's legs here).
   *
   * Grouping happens once here, **shared by tab counts, empty-state criteria
   * and rendering**: counting by leg while rendering by group would show
   * (30) on the tab with only 15 rows in the table (the perp panel hit this;
   * see the comment on platformTpslGroups there).
   */
  const condRows = {
    plan: condBy.plan.map((c) => ({ key: c.id, legs: [c] })),
    tpsl: groupPlatformCondByOrder(condBy.tpsl),
    trail: condBy.trail.map((c) => ({ key: c.id, legs: [c] })),
  };
  /**
   * Recently terminated rows, split into the three tabs by the same
   * criteria, **one per row** (not grouped): they won't move anymore, so
   * "cancel together" no longer exists, and grouping only served that.
   *
   * Why separate from `condRows`: see ConditionalsTable's `terminated` — tab
   * counts and empty-state criteria only count managed rows.
   */
  const condDead = {
    plan: terminated
      .filter((o) => platformOrderSubTab(o) === 'plan')
      .map((c) => ({ key: c.id, legs: [c] })),
    tpsl: terminated
      .filter((o) => platformOrderSubTab(o) === 'tpsl')
      .map((c) => ({ key: c.id, legs: [c] })),
    trail: terminated
      .filter((o) => platformOrderSubTab(o) === 'trail')
      .map((c) => ({ key: c.id, legs: [c] })),
  };

  /**
   * Order history / trade history: options previously **didn't have these
   * two tabs at all** — not missing data; the `/options/*` half simply
   * never had this query written. With fetching consolidated into
   * `/positions/*`, filtering by `marketType='option'` gets it; see
   * lib/activity.ts.
   */
  // includeConditionals: also merges terminated plan orders / protection legs
  // into this timeline. The managed list only holds live rows; without this
  // switch, a plan order rejected on trigger would be nowhere in the UI
  const orderHistoryQ = useActivityOrderHistory('option', {
    includeConditionals: true,
  });
  const orderHistory = (orderHistoryQ.data?.pages ?? []).flatMap(
    (p) => p.orders,
  );
  const orderHistoryConds = (orderHistoryQ.data?.pages ?? []).flatMap(
    (p) => p.conditionals ?? [],
  );
  /**
   * Attribution defaults to "仅本平台" (This platform only), with the toggle
   * on this page — same reason as the perp panel: the data has long been
   * synced into the DB (other clients' fills stored with
   * `source='external'`), the toggle used to live only on the position
   * management page, and users refreshing here a hundred times couldn't see
   * their fills from the exchange App.
   */
  const [fillAttribution, setFillAttribution] =
    useState<FillAttribution>('hoko');
  const fillHistoryQ = useActivityFills('option', fillAttribution);
  const fillHistory = (fillHistoryQ.data?.pages ?? []).flatMap((p) => p.fills);

  const settlementsQ = useOptionSettlements();
  const settlements = (settlementsQ.data?.pages ?? []).flatMap(
    (p) => p.settlements,
  );

  /**
   * On tab switch, scroll the current tab into view: the small-screen tab
   * bar scrolls sideways (see the container comment below), and with full
   * labels only the first two show at 375px, so tabs on the right stay out
   * of view after being tapped.
   *
   * Not `scrollIntoView`: it also aligns **vertically**, so tapping a tab
   * with the panel at the bottom of the page would jump the whole page.
   * Only this container's scrollLeft changes here; vertical stays put.
   *
   * Direct assignment rather than `scrollTo({behavior:'smooth'})`: smooth
   * scrolling **doesn't scroll at all** in headless / reduced-motion
   * environments (same as the scrollToOptionActivity comment; observed), and
   * the tab would stay out of view — switching tabs swaps content instantly
   * anyway, not worth that risk for an animation.
   */
  useEffect(() => {
    const sc = tabsRef.current;
    const el = sc?.querySelector<HTMLElement>(`[data-tab="${tab}"]`);
    if (!sc || !el) return;
    // Leave a little margin after scrolling into place, so the tab doesn't
    // hug the container edge
    const pad = 8;
    // Position computed from rects, not offsetLeft: offsetLeft is relative to
    // the nearest **positioned ancestor**; this scroll container sets no
    // position, so the measurement would include outer offsets, and the
    // first tab couldn't return to 0
    const scLeft = sc.getBoundingClientRect().left;
    const elRect = el.getBoundingClientRect();
    const left = elRect.left - scLeft + sc.scrollLeft;
    const right = left + elRect.width;
    if (left < sc.scrollLeft) {
      sc.scrollLeft = Math.max(0, left - pad);
    } else if (right > sc.scrollLeft + sc.clientWidth) {
      sc.scrollLeft = right - sc.clientWidth + pad;
    }
  }, [tab]);

  const sync = useSyncOptionActivity();
  // Both queries share a source and moment (the same server sync); show
  // "更新于" (Updated at) from whichever arrives first
  const syncedAt = ordersQ.data?.syncedAt ?? posQ.data?.syncedAt;
  // Sync failed but local data exists: the list shows as usual, with a note
  // under the header that data may be stale
  const syncError = ordersQ.data?.syncError ?? posQ.data?.syncError;
  // The deterministic short code is shown alongside the copy: "交易所暂时不可
  // 用" (Exchange temporarily unavailable) is the collapsed wording, and if
  // the real cause (e.g. contract_meta_unavailable) isn't in the UI, the
  // only option is digging through server logs
  const syncErrorDetail =
    ordersQ.data?.syncErrorDetail ?? posQ.data?.syncErrorDetail;

  // Bottom-pinned pill: appears only when the panel has scrolled out of view
  // and actually has content (users with no positions never notice it).
  // Not IntersectionObserver: in the embedded preview environment its
  // callback was observed not to fire; a scroll listener is reliable
  // everywhere and decides synchronously on the first frame (no pill flash
  // when the panel is already in view)
  useEffect(() => {
    const check = () => {
      const el = rootRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setInView(r.top < window.innerHeight && r.bottom > 0);
    };
    check();
    window.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    return () => {
      window.removeEventListener('scroll', check);
      window.removeEventListener('resize', check);
    };
  }, []);
  const chipParts = [
    orders.length > 0 && t('option-orders-length', { length: orders.length }),
    positions.length > 0 &&
      t('option-positions-length', { length: positions.length }),
  ].filter(Boolean);

  /**
   * Subtabs under "当前委托" (Open orders). Previously "条件单" (Conditional
   * orders) was a tab at the same level as "当前委托", interleaving entry
   * triggers, timed closes and TP/SL legs by submit time in one table — to
   * cancel a stop-loss users had to dig through entry triggers first. Here
   * tabs are split by **the order's intent**, same definition as the perp
   * panel.
   */
  const subTabs: { key: OrderSubTab; label: string }[] = [
    {
      key: 'plain',
      label: t('perp-limit-market-length', { length: orders.length }),
    },
    {
      key: 'plan',
      label: t('perp-trigger-orders-length', { length: condRows.plan.length }),
    },
    {
      key: 'tpsl',
      label: t('perp-tp-sl-length', { length: condRows.tpsl.length }),
    },
    {
      key: 'trail',
      label: t('perp-trailing-orders-length', {
        length: condRows.trail.length,
      }),
    },
  ];

  // Labels are the same at both ends (small screens use full names too):
  // overflow is handled by the tab container's horizontal scrolling, no
  // abbreviations
  const tabs = [
    {
      // The count is the sum of the four subtabs: the main tab should show
      // how many orders are open in total, not just the limit/market tab's
      // count
      key: 'orders' as const,
      label: t('option-open-orders'),
      // Count = how many **rows** in this tab (not legs): TP/SL legs are
      // already merged into groups
      count:
        orders.length +
        condRows.plan.length +
        condRows.tpsl.length +
        condRows.trail.length,
    },
    {
      key: 'positions' as const,
      label: t('option-positions'),
      count: positions.length,
    },
    // The two history tabs show no count: a paginated list's "count" is only
    // the sum of pages loaded so far, and showing it would read as the total
    {
      key: 'orderHistory' as const,
      label: t('positions-order-history'),
      count: 0,
    },
    {
      key: 'fillHistory' as const,
      label: t('positions-trade-history'),
      count: 0,
    },
    {
      // Expired rows disappear straight from the position snapshot;
      // settlement PnL has somewhere to be seen in this tab (TODO:159).
      // The count doesn't go into the bottom pill: history isn't a "pending"
      // quantity
      key: 'settlements' as const,
      label: t('option-settled-status'),
      count: settlements.length,
    },
  ];

  return (
    <>
      {/* scroll-mt leaves a little breathing room after anchor scrolling */}
      <section
        id={OPTION_ACTIVITY_ANCHOR}
        ref={rootRef}
        className='mt-4 scroll-mt-4 rounded-lg border border-input bg-card p-4'
      >
        {/* items-end: tabs and the sync area on the right differ in height;
            center alignment would lift the tabs and their underline off the
            bottom border */}
        <div className='mb-3 flex items-end gap-1 border-border border-b'>
          {/* Tabs scroll horizontally: when they don't fit on small screens,
              swipe to see them, never make room by compressing buttons —
              flex compresses buttons by default, folding text and count onto
              a second line (measured at 375px: three tabs + sync area overflow
              by about 81px). min-w-0 lets this container shrink below content
              width, and the sync area on the right (shrink-0) stays fully
              visible, not scrolling away with the tabs.
              -mb-px sits on the outer container rather than each button: on
              buttons it would push their bottom edge 1px out of the scroll
              container (measured scrollHeight 40 / clientHeight 39), making
              the tab bar draggable vertically — and scroll-x-only's vertical
              hidden would also shave 1px off the selected underline */}
          {/* Paging arrows at both ends come from TabScrollX: horizontal
              scrolling had no visible handle before, so "历史成交 / 已交割"
              (Trade history / Settled) on the right effectively didn't exist
              on narrow screens (see that component) */}
          <TabScrollX
            className='-mb-px min-w-0'
            trackClassName='flex items-end gap-0.5 sm:gap-1'
            scrollRef={tabsRef}
          >
            {tabs.map((item) => (
              <button
                key={item.key}
                type='button'
                data-tab={item.key}
                onClick={() => setTab(item.key)}
                className={`tap-h shrink-0 whitespace-nowrap border-b-2 px-2 pb-2 text-[13px] sm:px-3 ${
                  tab === item.key
                    ? 'border-primary font-bold text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                {item.label}
                {item.count > 0 && (
                  <span className='ml-1 font-mono text-[11px]'>
                    ({item.count})
                  </span>
                )}
              </button>
            ))}
          </TabScrollX>
          <span className='mb-2 ml-auto flex shrink-0 items-center gap-2'>
            {/* The environment tag is only on rows (exchange column): the
                panel spans exchanges, and one header badge can't represent
                "this one demo, that one live". A summary badge once lived
                here and was removed */}
            {syncedAt !== undefined && (
              <SyncCountdown
                className='whitespace-nowrap font-mono text-[10px] text-faint'
                syncedAt={syncedAt}
                syncing={sync.isPending}
              />
            )}
            <Tooltip>
              {/* Radix Trigger doesn't dispatch pointer events to disabled
                  elements: don't disable while syncing, intercept in onClick
                  instead; the spinning icon already conveys progress */}
              <TooltipTrigger asChild>
                <button
                  type='button'
                  aria-label={t('perp-sync')}
                  onClick={() => {
                    if (!sync.isPending) sync.mutate();
                  }}
                  className='tap-area rounded border border-input p-1 text-muted-foreground hover:border-primary/60 hover:text-primary'
                >
                  <RefreshCw
                    className={`size-3 ${sync.isPending ? 'animate-spin' : ''}`}
                  />
                </button>
              </TooltipTrigger>
              <TooltipContent>
                {sync.isPending
                  ? t('perp-syncing')
                  : t('option-sync-latest-orders-positions-from-exchange')}
              </TooltipContent>
            </Tooltip>
          </span>
        </div>
        {sync.isError && (
          <div className='mb-2 text-right text-[11px] text-warning'>
            {sync.error.message}
          </div>
        )}
        {!sync.isError && syncError && (
          <div className='mb-2 text-right text-[11px] text-warning'>
            {tNodes('option-sync-failed-so-list-may-stale', {
              v0:
                ACTIVITY_ERROR_TEXT[syncError] ??
                t(
                  'option-exchange-temporarily-unavailable-retry-automatically',
                ),
              v1: syncErrorDetail && (
                <span className='text-faint'>
                  {tNodes('option-syncerrordetail', { syncErrorDetail })}
                </span>
              ),
            })}
          </div>
        )}

        {tab === 'orders' && (
          <>
            {/* Subtabs: a pill segmented control, distinguishing level from
                the main tabs' underline style. Scrolls sideways rather than
                wrapping, same reason as the main tabs (English labels are
                more than twice as long). 28px on touch, matching the
                Origin toggle / page-size select. */}
            <TabScrollX
              className='mb-3'
              trackClassName='flex gap-1 text-[11px]'
            >
              {subTabs.map((item) => (
                <button
                  key={item.key}
                  type='button'
                  onClick={() => setSub(item.key)}
                  className={`pointer-coarse:min-h-7 shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 transition-colors ${
                    sub === item.key
                      ? 'bg-secondary font-semibold text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </TabScrollX>
            {sub === 'plain' ? (
              <>
                <StatusRow
                  isPending={ordersQ.isPending}
                  isError={ordersQ.isError}
                  refetch={() => void ordersQ.refetch()}
                  errorText={ordersError}
                  emptyText={t('option-no-orders')}
                  reportLabel={t('option-open-orders')}
                  isEmpty={orders.length === 0}
                />
                {orders.length > 0 && (
                  <OrdersTable
                    orders={orders}
                    positions={positions}
                    highlightOrderId={highlightOrderId}
                  />
                )}
              </>
            ) : (
              <>
                <StatusRow
                  isPending={conditionalsQ.isPending}
                  isError={conditionalsQ.isError}
                  refetch={() => void conditionalsQ.refetch()}
                  emptyText={
                    sub === 'plan'
                      ? t('perp-no-trigger-orders')
                      : sub === 'tpsl'
                        ? t('perp-no-tp-sl-orders')
                        : t('perp-no-trailing-orders')
                  }
                  reportLabel={t('option-open-orders')}
                  isEmpty={
                    condRows[sub].length === 0 && condDead[sub].length === 0
                  }
                />
                {(condRows[sub].length > 0 || condDead[sub].length > 0) && (
                  <ConditionalsTable
                    groups={condRows[sub]}
                    terminated={condDead[sub]}
                    positions={positions}
                    openOrderIds={ordersQ.openIds}
                  />
                )}
              </>
            )}
          </>
        )}
        {tab === 'positions' && (
          <>
            <StatusRow
              isPending={posQ.isPending}
              isError={posQ.isError}
              refetch={() => void posQ.refetch()}
              errorText={
                positions.length === 0 && posError
                  ? (ACTIVITY_ERROR_TEXT[posError] ??
                    t('option-positions-unavailable-right-now'))
                  : undefined
              }
              emptyText={t('option-no-positions-they-appear-here-once')}
              reportLabel={t('option-positions')}
              isEmpty={positions.length === 0}
            />
            {positions.length > 0 && (
              <PositionsTable positions={positions} orders={orders} />
            )}
          </>
        )}
        {tab === 'orderHistory' && (
          <>
            <StatusRow
              isPending={orderHistoryQ.isPending}
              isError={orderHistoryQ.isError}
              refetch={() => void orderHistoryQ.refetch()}
              emptyText={t('option-no-order-history-filled-canceled-expired')}
              reportLabel={t('positions-order-history')}
              isEmpty={
                orderHistory.length === 0 && orderHistoryConds.length === 0
              }
            />
            <PageSizeBar
              left={<OrderHistoryScopeNote />}
              pageSize={orderHistory.length > 0 || orderHistoryConds.length > 0}
            />
            {(orderHistory.length > 0 || orderHistoryConds.length > 0) && (
              <OrderHistoryTable
                rows={orderHistory}
                conditionals={orderHistoryConds}
                hasMore={orderHistoryQ.hasNextPage}
                loadingMore={orderHistoryQ.isFetchingNextPage}
                onLoadMore={() => void orderHistoryQ.fetchNextPage()}
              />
            )}
          </>
        )}
        {tab === 'fillHistory' && (
          <>
            <StatusRow
              isPending={fillHistoryQ.isPending}
              isError={fillHistoryQ.isError}
              refetch={() => void fillHistoryQ.refetch()}
              emptyText={t('positions-no-trade-history')}
              reportLabel={t('positions-trade-history')}
              isEmpty={fillHistory.length === 0}
            />
            <PageSizeBar
              left={
                <FillAttributionToggle
                  value={fillAttribution}
                  onChange={setFillAttribution}
                />
              }
              pageSize={fillHistory.length > 0}
            />
            {fillHistory.length > 0 && (
              <FillHistoryTable
                rows={fillHistory}
                hasMore={fillHistoryQ.hasNextPage}
                loadingMore={fillHistoryQ.isFetchingNextPage}
                onLoadMore={() => void fillHistoryQ.fetchNextPage()}
              />
            )}
          </>
        )}
        {tab === 'settlements' && (
          <>
            <StatusRow
              isPending={settlementsQ.isPending}
              isError={settlementsQ.isError}
              refetch={() => void settlementsQ.refetch()}
              emptyText={t('option-no-settled-records-settlement-entries-from')}
              reportLabel={t('option-settled-status')}
              isEmpty={settlements.length === 0}
            />
            {settlements.length > 0 && (
              <>
                <PageSizeBar />
                <SettlementsTable
                  rows={settlements}
                  hasMore={settlementsQ.hasNextPage}
                  loadingMore={settlementsQ.isFetchingNextPage}
                  onLoadMore={() => void settlementsQ.fetchNextPage()}
                />
              </>
            )}
          </>
        )}
      </section>

      {/* Small-screen bottom-pinned pill: z-40 yields to the order confirm
          dialog (z-50 full-screen backdrop); positioned above the bottom tab
          bar (tab bar ≈ 4rem + Home indicator safe area) */}
      {!inView && chipParts.length > 0 && (
        <button
          type='button'
          onClick={scrollToOptionActivity}
          className='fixed right-4 bottom-[calc(var(--tabbar-h)+0.625rem)] z-40 rounded-full border border-input bg-card px-3.5 py-2 font-semibold text-xs shadow-lg md:hidden'
        >
          {chipParts.join(' · ')} ↓
        </button>
      )}
    </>
  );
}
