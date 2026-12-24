import type {
  ActivityFill,
  ActivityOrder,
  ConditionalOrderView,
  ConditionalTriggerSource,
  ExchangeId,
  FillAttribution,
  Order,
  PerpPanelPosition,
  PerpPanelTpslLeg,
  PerpPlanOrder,
  Position,
  TradeNoteView as TradeNoteRecord,
} from '@hoko/schemas';
import {
  canAmendPlanAttachedTpsl,
  canCancelAttachedPositionTpsl,
  displaySymbol,
  isBreakevenBackstop,
  isPerpTriggerSource,
  planTpslUnreadable,
} from '@hoko/schemas';
import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { Check, Copy, Pencil, Plus, X } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { CardAction, ChipTone } from '@/components/activity-layout';
import {
  ActionHeader,
  CARD_ACTIONS,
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
  ExecKindTag,
  ExternalFillTag,
  OrderOriginTag,
} from '@/components/activity-tables';
import {
  breakEvenClosePrice,
  ClosePerpPositionDialog,
  limitCloseCrosses,
} from '@/components/close-perp-position-dialog';
import { ConfirmDetail } from '@/components/confirm-detail';
import {
  FillAttributionToggle,
  OrderHistoryScopeNote,
} from '@/components/fill-attribution-toggle';
import { ActionHint, DisabledHint, Hint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import { PageSizeBar } from '@/components/page-size-select';
import { PerpMarginDialog } from '@/components/perp-margin-dialog';
import {
  RealizedPnlHintBody,
  RealizedPnlSheet,
  realizedPnlBreakdown,
} from '@/components/realized-pnl';
import { InfoTip } from '@/components/stat-row';
import { fmtAgo, SyncCountdown } from '@/components/sync-countdown';
import { AmendConditionalDialog } from '@/components/tpsl/amend-conditional-dialog';
import {
  BackstopInline,
  BackstopName,
} from '@/components/tpsl/breakeven-backstop';
import { PerpOrderTpslDialog } from '@/components/tpsl/perp-order-tpsl-dialog';
import { AmendPlanOrderDialog } from '@/components/tpsl/perp-plan-amend-dialog';
import { AmendPlanTpslDialog } from '@/components/tpsl/perp-plan-tpsl-amend-dialog';
import { AmendPlanTpslGroupDialog } from '@/components/tpsl/perp-plan-tpsl-group-amend-dialog';
import { PerpPositionTpslDialog } from '@/components/tpsl/perp-position-tpsl-dialog';
import { PerpRowTpslAmendDialog } from '@/components/tpsl/perp-row-tpsl-amend-dialog';
import { TpslNote } from '@/components/tpsl-note';
import { TradeNoteEntry, useTradeNoteAddAction } from '@/components/trade-note';
import { planTtl, TtlRemaining, ttlHintText } from '@/components/ttl-remaining';
import { useAccountPositionsStream } from '@/hooks/use-account-stream';
import { usePositionTicker } from '@/hooks/use-position-ticker';
import { currentLang, joinSep, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { useActivityTriggerOrders } from '@/lib/activity';
import { useCancelTriggerOrder } from '@/lib/activity-actions';
import {
  backstopArmedPrice,
  backstopStateText,
} from '@/lib/breakeven-backstop';
import {
  fixedLegFloorSuffix,
  fixedLegFloorTip,
} from '@/lib/breakeven-floor-hint';
import { useNeedsConfirm } from '@/lib/confirm-prefs';
import { fmtDateSecond } from '@/lib/display-time';
import { exchangeName } from '@/lib/exchanges';
import { snapToStep } from '@/lib/grid';
import {
  closeDirectionOf,
  groupPlanTpslByOco,
  groupPlatformCondByOrder,
  groupPositionTpslByOrder,
  legTriggerUp,
  type OrderSubTab,
  planLegOf,
  planOrderSubTab,
  platformOrderSubTab,
  type TradeDirection,
  tradeDirection,
} from '@/lib/order-subtabs';
import {
  decStr,
  fmtCcyAmount,
  fmtPct,
  fmtSignedCcyAmount,
  fmtSize,
  fmtUsd,
  orderLeverageBadge,
  parsePerpSymbol,
  perpTifBadge,
} from '@/lib/perp-format';
import { platformLegQty } from '@/lib/perp-leg-drafts';
import { livePositionPnl } from '@/lib/perp-live-pnl';
import { orderMarginEstimate } from '@/lib/perp-margin';
import {
  isDeterministicPerpReject,
  perpReadErrorText,
  useAmendPerpOrder,
  useCancelPerpOrder,
  useCancelPerpPlanOrder,
  useCancelPerpPlanOrderGroup,
  useCancelPerpPositionTpsl,
  useChasePerpOrder,
  useClosePerpPosition,
  usePerpActivity,
  usePerpAutoSync,
  usePerpIdempotencyKey,
  usePerpInstrument,
  usePerpTickSizes,
  useReversePerpPosition,
  useStopChasePerpOrder,
} from '@/lib/perp-orders';
import {
  exchangeRowAmend,
  planRowAmend,
  platformLegsPositionQty,
  platformRowAmend,
  type RowAmend,
} from '@/lib/perp-row-tpsl-targets';
import { trailingFloorOf, trailingLineOf } from '@/lib/perp-trailing-line';
import { positionRowKey } from '@/lib/position-row-key';
import { decimalsOf, fmtPrice, priceDecimals } from '@/lib/price-format';
import { tradeEnvSuffix } from '@/lib/trade-env-label';
import { truncTo } from '@/lib/truncate';
import { useOrderHover } from '@/stores/order-hover';

/**
 * Open orders / open positions / history panel (full-width at the page
 * bottom).
 *
 * "当前委托" (Open orders) has four sub-tabs: limit|market, plan orders, TP/SL,
 * trailing/tracking orders (classification criteria in lib/order-subtabs.ts).
 * The former sibling "条件单" (Conditional orders) tab was merged into the last
 * three sub-tabs — that table interleaved opening trigger orders with position
 * stop-losses, so canceling one stop-loss meant digging through opening
 * orders first.
 *
 * Data is read from the **local snapshot** (maintained by the server's
 * three-way reconciliation in lib/perp-activity.ts), not fetched from the
 * exchange on every render. This enables two things previously impossible:
 * cross-exchange merging is done in SQL so lists can be cursor-paginated, and
 * history orders/fills can be kept longer than the exchanges' 3–7 day query
 * windows.
 *
 * The cost is data may lag by tens of seconds, so the header always shows
 * "更新于" (Updated); a reconciliation round is pushed automatically when
 * stale (usePerpAutoSync), and StaleBar appears only when auto-retry also
 * failed to catch up.
 * Close/flip correctness **doesn't depend** on this snapshot — the server
 * checks the position live before placing the reduceOnly order.
 *
 * On read failure, **no empty list is shown**: an empty list is visually
 * indistinguishable from "not read", and in the latter case users would think
 * their positions were closed.
 *
 * The panel is a **cross-exchange** view, independent of the "下单交易所"
 * (Order exchange) at the top of the page (fetching in usePerpActivity): the
 * switcher changes where the next order goes, and orders already placed
 * shouldn't vanish from view because the exchange was switched. The cost is
 * the same contract may appear in two rows, so each row is tagged with its
 * source exchange and environment (see ExchangeTag).
 */

/**
 * One row in the cross-exchange panel: data + which exchange it belongs to
 */
interface Row<T> {
  exchange: ExchangeId;
  item: T;
}

function Empty({ text }: { text: string }) {
  return (
    <div className='px-3 py-10 text-center text-muted-foreground text-xs'>
      {text}
    </div>
  );
}

/**
 * Empty-list text. On fetch failure we **must not** say "当前没有…" (There
 * are no…) — that's an assertion, when right now we know nothing; users would
 * conclude their positions were closed.
 */
function emptyText(empty: string, errors: { code: string }[]): string {
  return errors.length > 0
    ? t('perp-state-cannot-confirmed-no-data-please')
    : empty;
}

/**
 * Read-failure bar.
 *
 * Before the rework this was one bar per exchange (a cross-exchange panel must
 * name which exchange wasn't read). Now the panel reads the local snapshot,
 * one request covers all accounts, and a read failure is a **total** failure
 * (database/network) that can't name an exchange, nor should pretend to. What
 * needs saying about a specific exchange's reconciliation failure moved to
 * StaleBar below.
 */
function ErrorBars({ errors }: { errors: { code: string }[] }) {
  if (errors.length === 0) return null;
  return errors.map((e) => (
    <div
      key={e.code}
      className='border-warning/30 border-b bg-warning/8 px-3 py-2 text-[11px] text-warning'
    >
      {perpReadErrorText(e.code)}
    </div>
  ));
}

/**
 * The "auto-sync didn't recover" bar.
 *
 * Staleness by itself **no longer** shows this bar: once data goes stale it
 * reconciles on its own (usePerpAutoSync), and a banner offering only "立即同步"
 * (Sync now) would push onto the user what should happen automatically.
 *
 * But when several rounds of auto-reconciliation fail to catch up, the bar
 * must show — a list that hasn't synced successfully for minutes looks
 * identical to one just reconciled; auto-retry has stopped by now, and users
 * have no other way to notice they're looking at stale data. The header's
 * "更新于 x 前" (Updated x ago) is present in both cases as the everyday
 * freshness scale; this banner only marks "already tried automatically, and
 * failed".
 *
 * Buttons aren't disabled by it — close/flip check the position live on the
 * server before placing the reduceOnly order, returning no_position if it's
 * gone. The real guard is there, not here; and the local snapshot can always
 * lag by tens of seconds, so disabling on "might not be fresh" would leave
 * every button half-disabled all the time.
 */
function StaleBar({
  show,
  syncedAt,
  onSync,
  syncing,
}: {
  show: boolean;
  syncedAt?: number;
  onSync: () => void;
  syncing: boolean;
}) {
  if (!show) return null;
  return (
    <div className='flex items-center gap-2 border-warning/30 border-b bg-warning/8 px-3 py-2 text-[11px] text-warning'>
      <span>
        {tNodes('perp-automatic-sync-failed-so-data-may', {
          v0: syncedAt
            ? t('perp-last-reconciled-v0', { v0: fmtAgo(syncedAt) })
            : '',
        })}
      </span>
      <button
        type='button'
        onClick={onSync}
        disabled={syncing}
        className='underline underline-offset-2 disabled:opacity-40'
      >
        {syncing ? t('perp-syncing') : t('shell-retry')}
      </button>
    </div>
  );
}

/**
 * "加载更多" (Load more): the cursor pagination entry. Disappears on the last
 * page rather than leaving an untappable button
 */
function LoadMore({
  hasMore,
  loading,
  onLoad,
}: {
  hasMore: boolean;
  loading: boolean;
  onLoad: () => void;
}) {
  if (!hasMore) return null;
  return (
    <div className='border-border/60 border-t px-3 py-2.5 text-center'>
      <button
        type='button'
        onClick={onLoad}
        disabled={loading}
        className='text-[12px] text-primary hover:brightness-110 disabled:opacity-40'
      >
        {loading ? t('shell-loading') : t('order-load-more')}
      </button>
    </div>
  );
}

/**
 * Tap a contract name → the upper half of the page (market bar / order book /
 * order panel) switches to this row's contract.
 *
 * Why context rather than props down each level: clickable contract names are
 * spread across seven row components (positions + the four open-order
 * sub-tabs, each split into wide-screen table and small-screen card), and
 * passing the callback down from the panel top to each means one extra param
 * on seven component signatures and a dozen-plus call sites forwarding it —
 * with no other relationship between them. Default `undefined` = this panel
 * has no linked order area (as on the position management page), in which
 * case contract names stay plain text and don't pretend to be clickable.
 */
const PickInstrumentContext = createContext<
  ((exchange: ExchangeId, symbol: string) => void) | undefined
>(undefined);

/**
 * Instrument name in lists: contract name + the "永续" (Perp) product suffix.
 * `name` is displaySymbol's result (BTCUSDT) — just the pair, no product, so
 * beside options/spot you can't tell what kind of thing it is. The suffix is
 * one color step down and not bold: the eye scanning the list should catch
 * the pair first, not the "永续" (Perp) that's the same on every row.
 *
 * With `pick` and a linked page, the whole thing becomes a button: tapping it
 * switches the market/order book/order panel above to this contract
 * (cross-exchange — this table is account-level, and the row's exchange may
 * not be the current order exchange).
 * The underline only shows on hover: normally it's first a column of data,
 * not a row of links.
 */
function SymbolName({
  name,
  pick,
}: {
  name: string;
  /**
   * Which exchange and contract this row belongs to; omitted = not clickable
   * (the history tabs don't get this entry)
   */
  pick?: { exchange: ExchangeId; symbol: string };
}) {
  const onPick = useContext(PickInstrumentContext);
  const body = (
    <>
      {name}
      <span className='ml-1 font-normal text-muted-foreground'>
        {t('order-perp')}
      </span>
    </>
  );
  if (!onPick || !pick) return body;
  return (
    // A hint gives wide-screen users an explanation — a text button with only
    // a hover underline isn't self-explanatory
    <ActionHint text={t('order-show-contract-switch-order-form')}>
      <button
        type='button'
        // Nothing else on the row (card, table row) has click semantics, so no
        // need to stop propagation here
        onClick={() => onPick(pick.exchange, pick.symbol)}
        className='text-left hover:underline'
      >
        {body}
      </button>
    </ActionHint>
  );
}

// ---------- Amend dialog ----------

/**
 * Perp amend dialog. Shared by the order table's "修改" (Amend) and dragging an
 * order line on the candlestick chart (#942): the chart only picks the price;
 * submission still goes through the snapping, validation and confirmation
 * here (decided: no new submission path).
 */
export function AmendOrderDialog({
  order,
  exchange,
  onClose,
  initialPrice,
  onSubmitted,
  onFailed,
}: {
  order: Order & { accountId: string };
  exchange: ExchangeId;
  onClose: () => void;
  /**
   * Price where the line was released on the chart (snapped to tickSize):
   * prefilled into the price box, qty unchanged
   */
  initialPrice?: string;
  /**
   * The amend request was sent: the chart line shows "改单中" (Amending)
   * accordingly. Carries the values **actually submitted** — the user may
   * have changed the drag-prefilled price again in the dialog, or changed only
   * the qty (no newPrice), and the line must be drawn per what was sent
   */
  onSubmitted?: (sent: { newPrice?: string; newQuantity?: string }) => void;
  /**
   * Amend failed (rejected / timeout / network): the chart line snaps back
   * accordingly. The failure message still comes from the mutation's toast
   */
  onFailed?: () => void;
}) {
  const { base } = parsePerpSymbol(order.ref.symbol);
  const amend = useAmendPerpOrder();
  const instQ = usePerpInstrument(exchange, order.ref.symbol);
  const tickSize = Number(instQ.data?.tickSize) || 0;
  const lotSize = Number(instQ.data?.lotSize) || 0;
  const priceDp = decimalsOf(instQ.data?.tickSize);
  const qtyDp = decimalsOf(instQ.data?.lotSize);

  const [price, setPrice] = useState(initialPrice ?? order.price ?? '');
  const [qty, setQty] = useState(order.quantity);

  const priceNum = Number(price);
  const qtyNum = Number(qty);
  const priceValid = priceNum > 0;
  const qtyValid = qtyNum > 0;

  /**
   * Both price and qty must sit on the exchange grid (tickSize / lotSize), and
   * the snapped values are what's submitted.
   * Qty uses snapToStep (amending an existing order, nearest snap; the
   * open/close paths use floorToStep because rounding up there could exceed
   * available margin); decStr only rounds by decimals, so when lotSize isn't a
   * power of 10 (e.g. 0.005) the formatted value is still off-grid and gets
   * rejected by the exchange.
   */
  const snappedPrice =
    priceValid && tickSize > 0
      ? snapToStep(priceNum, tickSize, priceDp)
      : priceNum;
  const snappedQty =
    qtyValid && lotSize > 0 ? snapToStep(qtyNum, lotSize, qtyDp) : qtyNum;
  const priceOffGrid =
    priceValid &&
    tickSize > 0 &&
    Math.abs(priceNum - snappedPrice) > tickSize / 1e6;
  const qtyOffGrid =
    qtyValid && lotSize > 0 && Math.abs(qtyNum - snappedQty) > lotSize / 1e6;

  /**
   * "Changed or not" is judged on the **snapped** values, not the input
   * strings: on a contract with tickSize=0.1, changing 79858.1 to 79858.15
   * snaps back to 79858.1, and sending it gets rejected by the exchange as "no
   * change before and after the amend" (Bitget 25571). Such input should be
   * blocked locally with the reason explained.
   */
  const oldPrice = Number(order.price ?? 0);
  const changedPrice = priceValid && snappedPrice !== oldPrice;
  const changedQty = qtyValid && snappedQty !== Number(order.quantity);
  const invalid = !changedPrice && !changedQty;
  // Input was touched but snaps back to the original: a different case from
  // "never touched", and the button must say which
  const dirty = price !== (order.price ?? '') || qty !== order.quantity;

  /**
   * Input falls between two ticks and snaps exactly back to the original
   * (79858.15 → 79858.1). These don't auto-snap on blur: silently reverting
   * what the user just typed is more confusing than leaving non-conforming
   * input — leaving it in place with an explanation and "改用下一档" (Use the
   * next tick) lets users see what they're missing.
   */
  const priceSnapsBack = priceOffGrid && snappedPrice === oldPrice;
  const qtySnapsBack = qtyOffGrid && snappedQty === Number(order.quantity);
  /**
   * The nearest valid tick in the direction of the user's input (typing up
   * gives the tick above)
   */
  const nextTick =
    priceSnapsBack && tickSize > 0
      ? Number(
          (oldPrice + (priceNum > oldPrice ? tickSize : -tickSize)).toFixed(
            priceDp,
          ),
        )
      : 0;
  const noOpAfterSnap =
    invalid &&
    dirty &&
    priceValid &&
    qtyValid &&
    !priceSnapsBack &&
    !qtySnapsBack;

  const submit = () => {
    if (invalid) return;
    const sent = {
      ...(changedPrice ? { newPrice: decStr(snappedPrice, priceDp || 8) } : {}),
      ...(changedQty ? { newQuantity: decStr(snappedQty, qtyDp || 8) } : {}),
    };
    onSubmitted?.(sent);
    amend.mutate(
      {
        exchange,
        accountId: order.accountId,
        symbol: order.ref.symbol,
        orderId: order.orderId,
        ...sent,
      },
      { onSuccess: onClose, onError: () => onFailed?.() },
    );
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-96'
    >
      {/* On small screens it's a bottom Sheet: the last row's buttons must
          clear the iOS Home indicator */}
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {tNodes('perp-amend-v0', { v0: displaySymbol(order.ref.symbol) })}
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {t('perp-amending-alternative-cancel-replace-once-exchange')}
        </div>
        <div>
          <label
            className={cn(
              'flex items-center justify-between rounded-md border bg-background px-3 py-2 text-xs',
              priceOffGrid
                ? 'border-warning'
                : 'border-input focus-within:border-primary',
            )}
          >
            <span className='text-muted-foreground'>
              {t('order-order-price')}
            </span>
            <input
              inputMode='decimal'
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              // Snap to the grid only on blur: digits jumping while typing is
              // more confusing than non-conforming input
              onBlur={() => {
                if (priceOffGrid && !priceSnapsBack) {
                  setPrice(decStr(snappedPrice, priceDp || 8));
                }
              }}
              className='w-32 bg-transparent text-right font-mono outline-none'
            />
          </label>
          {priceSnapsBack ? (
            <div className='mt-1 text-[11px] text-warning'>
              {tNodes('perp-contracts-tick-size-v0-so-price', {
                v0: instQ.data?.tickSize,
                v1: decStr(oldPrice, priceDp || 8),
                v2: nextTick > 0 && (
                  <button
                    type='button'
                    onClick={() => setPrice(decStr(nextTick, priceDp || 8))}
                    className='ml-1 underline underline-offset-2 hover:text-primary'
                  >
                    {tNodes('perp-use-v0-instead', {
                      v0: decStr(nextTick, priceDp || 8),
                    })}
                  </button>
                ),
              })}
            </div>
          ) : priceOffGrid ? (
            <div className='mt-1 text-[11px] text-warning'>
              {tNodes('perp-contracts-tick-size-v0-so-price-adjusted', {
                v0: instQ.data?.tickSize,
                v1: decStr(snappedPrice, priceDp || 8),
              })}
            </div>
          ) : (
            tickSize > 0 && (
              <div className='mt-1 text-[11px] text-faint'>
                {tNodes('perp-tick-size-v0-v1', {
                  v0: instQ.data?.tickSize,
                  v1:
                    lotSize > 0
                      ? t('perp-size-step-lotsize-base', {
                          lotSize: instQ.data?.lotSize,
                          base,
                        })
                      : '',
                })}
              </div>
            )
          )}
        </div>
        <div>
          <label
            className={cn(
              'flex items-center justify-between rounded-md border bg-background px-3 py-2 text-xs',
              qtyOffGrid
                ? 'border-warning'
                : 'border-input focus-within:border-primary',
            )}
          >
            <span className='text-muted-foreground'>{t('order-quantity')}</span>
            <span className='flex items-center gap-1 font-mono'>
              <input
                inputMode='decimal'
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                onBlur={() => {
                  if (qtyOffGrid && !qtySnapsBack) {
                    setQty(decStr(snappedQty, qtyDp || 8));
                  }
                }}
                className='w-28 bg-transparent text-right outline-none'
              />
              <span className='text-faint'>{base}</span>
            </span>
          </label>
          {qtySnapsBack ? (
            <div className='mt-1 text-[11px] text-warning'>
              {tNodes('perp-contracts-size-step-v0-so-size', {
                v0: instQ.data?.lotSize,
                v1: order.quantity,
                base,
              })}
            </div>
          ) : (
            qtyOffGrid && (
              <div className='mt-1 text-[11px] text-warning'>
                {tNodes('perp-contracts-size-step-v0-so-size-adjusted', {
                  v0: instQ.data?.lotSize,
                  v1: decStr(snappedQty, qtyDp || 8),
                })}
              </div>
            )
          )}
        </div>
        {/* Say "this would be rejected if sent" before submitting, rather
            than making the user wait for the exchange's raw error */}
        {noOpAfterSnap && (
          <div className='text-[11px] text-warning'>
            {tNodes('perp-once-snapped-contracts-steps-both-price', {
              v0: decStr(snappedPrice, priceDp || 8),
              v1: decStr(snappedQty, qtyDp || 8),
              base,
              v3:
                tickSize > 0
                  ? t('perp-price-ticksize', {
                      tickSize: instQ.data?.tickSize,
                    })
                  : '',
            })}
          </div>
        )}
        <button
          type='button'
          onClick={submit}
          disabled={invalid || amend.isPending}
          className='disabled:disabled-skin rounded-md bg-primary py-2.5 font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
        >
          {amend.isPending
            ? t('auth-submitting')
            : noOpAfterSnap || priceSnapsBack || qtySnapsBack
              ? t('perp-same-current-order')
              : invalid
                ? t('perp-nothing-changed')
                : t('tpsl-amend')}
        </button>
      </div>
    </ModalSheet>
  );
}

// ---------- Rows (wide-screen table / small-screen cards) ----------

/**
 * ## Alignment: data and headers of the open orders / open positions tables
 * are all left-aligned
 *
 * Except the trailing "操作" (Actions) column — it stays pinned to the scroll
 * viewport's right edge (see `ACTIVE_ORDER_OUTER_COLS`), and its right
 * alignment follows from that positioning.
 *
 * Numeric columns not being right-aligned is a product decision, not an
 * oversight: the cost is integer digits no longer line up within a column,
 * so comparing takes a second look. So new columns follow this; don't add
 * `text-right` back out of the "numbers should be right-aligned" habit.
 * Exempt are the history orders / history fills tabs (`ORDER_COLS` /
 * `FILL_COLS` stay right-aligned).
 */

/**
 * Tables on wide screens, cards on small screens — two structures rather than
 * one table "squeezed to still work on small screens": these perp columns
 * (qty/entry price/mark price/liquidation price/margin/PnL), however
 * compressed at phone width, would squeeze key numbers like the liquidation
 * price onto two lines or truncate them, and a truncated price is more
 * dangerous than none.
 */
/**
 * Column widths of the positions table content area (seven columns, excluding
 * actions — the actions column is carved out by the outer grid, see
 * `POSITION_OUTER_COLS`).
 *
 * Same trade-off as the order table: **fixed column widths + horizontal
 * scrolling**, scroll rather than squeeze numbers away. The headers themselves
 * set the width floor here — English "Estimated liquidation price" and "Entry
 * price | mark price" are longer than the numbers in the cells, and sizing by
 * the numbers would wrap the whole header row onto two lines.
 */
const POSITION_CONTENT_COLS =
  'md:grid-cols-[1.7fr_1.15fr_1.4fr_1.4fr_1.2fr_1.35fr_1.15fr]';

/**
 * Outer grid: content area (the seven columns above) + actions column, just
 * two tracks. The reason for two layers is word-for-word the same as
 * `ACTIVE_ORDER_OUTER_COLS` (the actions column has a permanent opaque
 * background; sharing one parent background with the content area would
 * stack hover's translucency twice, making that cell darker than the whole
 * row; the hover background must also be the solid `bg-row-hover`), and the
 * comment there is authoritative.
 *
 * Much wider than the order table: this row is four text-only buttons (TP/SL
 * / close-reduce / market close-all / flip), longer still in English (Close
 * all at market alone is nearly 110px). Too narrow and each wraps onto two
 * lines, with "市价全平" (Market close all) and "反手" (Flip) crowded together
 * — mis-tapping either costs real money.
 *
 * **Two widths by language** (2026-10-16 user feedback: too much blank space
 * on the left in Chinese; each row is its own grid, so it can't be auto; fixed
 * when the language loads, same as `POSITIONS_OUTER_COLS` in the option
 * panel). Measured natural cell width (incl. pl-2 / pr-3, gap-x-2.5): Chinese
 * typical 212, longest "止盈止损 3 … 反手中…" 241 → track 232 (cell 244);
 * English typical 281, longest 308 → keep 300 (cell 312). The triggered
 * protection leg note (TriggeredTpslNote) is occasional; this cell is
 * flex-wrap and wraps to a second line when it doesn't fit.
 */
const POSITION_ACTION_TRACK = currentLang() === 'zh' ? 232 : 300;
const POSITION_OUTER_COLS =
  currentLang() === 'zh'
    ? 'md:grid-cols-[1fr_232px]'
    : 'md:grid-cols-[1fr_300px]';

/**
 * Actual width of the actions column = the track above + the 12px offset by
 * `-mr-3`, see `ScrollXHints`
 */
const POSITION_ACTION_W = POSITION_ACTION_TRACK + 12;

/**
 * Minimum width of the wide-screen positions table: scroll horizontally when
 * short of it, no compressing or truncating. Same criterion as the order
 * table (see `ACTIVE_ORDER_CONTENT_COLS`) — truncated prices and margin in
 * this table are more dangerous than none. Only applies at md and up; small
 * screens use cards and shouldn't get a scrollbar from this width.
 */
const POSITION_MIN_W = 'md:min-w-[1480px]';

/**
 * Explanations on four "当前仓位" (Open positions) field labels, **shared by
 * both breakpoints**: on small screens on the card cell labels, on wide
 * screens on the column headers (both via `LabelHint`'s dashed underline).
 * Writing them separately means a definition change only reaches one place,
 * and users read two versions on phone and desktop.
 *
 * None of these four numbers is "obvious at a glance": margin mixes in
 * reserved fees and manual additions/reductions, the liquidation price moves
 * with funds, the mark price isn't the last trade price, and the average
 * entry price is spread across multiple fills. Without explanation users can
 * only check with their own math, and when it doesn't match they think the
 * platform miscalculated.
 *
 * Evaluated once at module level: switching language does a full page reload
 * (see setLang in i18n/index.ts), so the language never changes in-process.
 */
const ENTRY_PRICE_HINT = t('perp-entry-price-average-price-position-which');
const MARK_PRICE_HINT = t('perp-mark-price-derived-from-live-index');
const LIQ_PRICE_HINT = t('perp-estimated-price-which-maintenance-margin-ratio');
const MARGIN_HINT = t('perp-margin-entry-price-position-size-leverage');

/**
 * TP/SL tag on order rows: one thing beyond TpslNote — legs **not registered
 * at the exchange** are marked red.
 *
 * `registered === false` is the result of read-back verification actually
 * reading "this leg isn't on the exchange" (see perpTpslLeg.registered in
 * schemas). Perps have no platform-side fallback, so the user is truly
 * unprotected; this is the only TP/SL state on this panel that warrants the
 * warning color.
 *
 * `undefined` (unverified) **must be kept apart from false**: showing
 * unverified as "未登记" (Not registered) would turn every old order and every
 * read-back timeout into a false alarm.
 *
 * `showValues=false`: only the two status badges (platform monitoring /
 * protection not placed), without trigger and order prices. The open orders
 * table uses this level — that table already has dedicated "止盈/止损触发价"
 * (TP/SL trigger price) and "止盈/止损委托价" (TP/SL order price) columns, and
 * printing the same numbers again in the contract column only stretches the
 * table's most crowded cell; the two badges answer "where is this protection
 * right now, and is it placed", which the dedicated columns don't, so they
 * stay.
 */
function OrderTpslNote({
  legs,
  tick,
  showValues = true,
  chipClassName = 'ml-1.5 rounded-sm px-1 py-px text-[10px]',
}: {
  legs: ActivityOrder['perpTpsl'];
  tick: string | undefined;
  showValues?: boolean;
  /**
   * Size classes for the two tags. The small-screen card label row passes
   * CHIP_SIZE: flush with the other tags, no left margin
   */
  chipClassName?: string;
}) {
  if (!legs?.length) return null;
  const missing = legs.filter((l) => l.registered === false);
  const platform = legs.some((l) => l.carrier === 'platform');
  return (
    <>
      {showValues ? (
        <TpslNote legs={legs} tick={tick} className='ml-1.5' />
      ) : null}
      {platform ? (
        <Hint
          className={cn(
            chipClassName,
            'bg-secondary font-normal text-muted-foreground',
          )}
          text={t('perp-staged-trailing-tp-sl-monitored-fired')}
        >
          {t('perp-hoko-monitored')}
        </Hint>
      ) : null}
      {missing.length ? (
        <Hint
          className={cn(
            chipClassName,
            'bg-destructive/15 font-normal text-destructive',
          )}
          text={
            platform
              ? t('perp-v0-requested-when-order-placed-but', {
                  v0: missing
                    .map((l) =>
                      l.leg === 'takeProfit'
                        ? t('perp-take-profit')
                        : t('perp-stop-loss'),
                    )
                    .join(joinSep()),
                })
              : t('perp-v0-requested-when-order-placed-but-reading', {
                  v0: missing
                    .map((l) =>
                      l.leg === 'takeProfit'
                        ? t('perp-take-profit')
                        : t('perp-stop-loss'),
                    )
                    .join(joinSep()),
                })
          }
        >
          {missing.length === legs.length
            ? t('perp-protection-not-placed')
            : t('perp-some-protection-not-placed')}
        </Hint>
      ) : null}
    </>
  );
}

/**
 * Position direction tag (optionally with leverage/margin mode).
 *
 * Each of the three segments **decides independently whether to render based
 * on having a value**: when `marginMode` is absent the segment is omitted,
 * not defaulted to "全仓" (Cross) — absent means "we didn't read which margin
 * mode this position uses", writing cross would be a platform-side
 * fabrication, and cross and isolated behave completely differently at
 * liquidation. Same criterion as `MarginModeBadge`.
 *
 * The wide-screen positions table uses only its direction segment (mode and
 * leverage are separate badges under the contract name, see `PositionRow`);
 * small-screen cards still get all three — there's no second line there.
 */
function SideTag({
  side,
  leverage,
  marginMode,
}: {
  side: 'long' | 'short';
  leverage?: number;
  marginMode?: 'cross' | 'isolated';
}) {
  return (
    <span
      className={cn('text-[10px]', side === 'long' ? 'text-up' : 'text-down')}
    >
      {side === 'long' ? t('positions-long') : t('positions-short')}
      {leverage ? ` ${leverage}x` : ''}
      {marginMode === undefined
        ? ''
        : marginMode === 'isolated'
          ? t('perp-isolated')
          : t('perp-cross')}
    </span>
  );
}

/**
 * The "isolated/cross + leverage" badge on order rows. Unlike `SideTag` it
 * carries no long/short direction — order rows already have a separate
 * "交易方向" (Trade direction) column; this only answers "which margin mode
 * and what leverage this order uses".
 *
 * When both fields are absent (no usable source found, see
 * `matchOrderPosition`) the whole badge isn't drawn, rather than inventing a
 * "全仓" (Cross).
 */
function MarginModeBadge({
  marginMode,
  className,
}: {
  marginMode?: 'cross' | 'isolated';
  /**
   * No margin by default (for use in flex+gap rows); pass 'ml-1.5' when it
   * directly follows another badge inline
   */
  className?: string;
}) {
  if (marginMode === undefined) return null;
  return (
    <span
      className={cn(
        'rounded-sm bg-secondary px-1 py-px font-normal text-[10px] text-muted-foreground',
        className,
      )}
    >
      {marginMode === 'isolated'
        ? t('positions-isolated')
        : t('positions-cross')}
    </span>
  );
}

/**
 * Leverage: deliberately **not** squeezed into the same badge as margin mode
 * — that would suggest two attributes of "one thing", when they answer two
 * different questions (which margin mode / how much leverage). Split apart it
 * no longer needs a background block; plain text colored by buy/sell
 * direction, the same colors as the "交易方向" (Trade direction) column.
 *
 * `buy` absent = **the direction itself is unknown** (in-flight plan orders
 * in Bitget net mode don't read back side, and when the ledger can't fill it
 * in either it's honestly left empty, see PerpPlanOrder.side). Then it's
 * neutral rather than defaulting to the "sell" red: color is a meaningful
 * dimension in this table, and using it to express something we don't know
 * is no different from printing a wrong direction label.
 */
function LeverageText({ leverage, buy }: { leverage?: number; buy?: boolean }) {
  if (!leverage) return null;
  return (
    <span
      className={cn(
        'ml-1.5 font-normal text-[10px]',
        buy === undefined
          ? 'text-muted-foreground'
          : buy
            ? 'text-up'
            : 'text-down',
      )}
    >
      {leverage}x
    </span>
  );
}

/**
 * Second level of the fallback chain (the first is the order's own frozen
 * value, see `orderLeverageBadge`): find the matching position in the
 * position snapshot by "exchange + contract + direction" (`usePerpActivity`
 * fetches positions unconditionally, regardless of the current tab).
 *
 * In hedge mode the same contract may hold both long and short positions: a
 * non-reduce-only buy / reduce-only sell guesses long, otherwise short; when
 * the direction can't be matched, fall back to any position on that
 * contract, better than showing nothing.
 */
function matchOrderPosition(
  order: ActivityOrder,
  exchange: ExchangeId,
  positions: Row<PerpPanelPosition>[],
): PerpPanelPosition | undefined {
  const wantLong = order.reduceOnly
    ? order.side === 'sell'
    : order.side === 'buy';
  const sameSymbol = positions.filter(
    (r) => r.exchange === exchange && r.item.ref.symbol === order.ref.symbol,
  );
  return (
    sameSymbol.find((r) => r.item.side === (wantLong ? 'long' : 'short'))
      ?.item ?? sameSymbol[0]?.item
  );
}

/**
 * Direction tag: open long / open short / close long / close short, colored
 * like directionCell
 */
function DirectionChip({ dir }: { dir: TradeDirection | undefined }) {
  const cell = directionCell(dir);
  return <CardChip tone={cell.tone}>{cell.label}</CardChip>;
}

/**
 * Isolated / cross tag; not drawn when absent (same reason as
 * MarginModeBadge)
 */
function MarginModeChip({ marginMode }: { marginMode?: 'cross' | 'isolated' }) {
  if (marginMode === undefined) return null;
  return (
    <CardChip>
      {marginMode === 'isolated'
        ? t('positions-isolated')
        : t('positions-cross')}
    </CardChip>
  );
}

/** Leverage tag; not drawn when absent */
function LeverageChip({ leverage }: { leverage?: number }) {
  if (!leverage) return null;
  return <CardChip>{leverage}x</CardChip>;
}

/**
 * Per-leg field labels: TP trigger price / SL trigger price / TP order price
 * / SL order price. When the leg can't be identified, fall back to "#n 触发价"
 * (#n trigger price) (same as labelOf in PlanTpslGroupRow).
 */
function legFieldLabel(
  leg: 'takeProfit' | 'stopLoss' | undefined,
  field: 'trigger' | 'price',
  index: number,
): string {
  if (leg === 'takeProfit')
    return field === 'trigger'
      ? t('tpsl-take-profit-trigger')
      : t('perp-tp-order-price');
  if (leg === 'stopLoss')
    return field === 'trigger'
      ? t('tpsl-stop-loss-trigger')
      : t('perp-sl-order-price');
  return `#${index + 1} ${field === 'trigger' ? t('positions-trigger-price') : t('tpsl-order-price')}`;
}

/**
 * A protection leg **has triggered and the closing order placed on its behalf
 * is still awaiting fill** (#421; data definition in triggeredTpslOrder in
 * schemas).
 *
 * Why it must be drawn separately: once a limit-execution TP/SL triggers, the
 * exchange-side protection disappears from the position-level list and `tpsl`
 * becomes empty — without this segment the position row says "未设止盈止损"
 * (No TP/SL set), and what users see is "price reached, not filled, and the
 * protection is gone" (2026-09-24 prod instance), whose first reaction is to
 * attach another one. And that order is an ordinary exchange order Hoko can
 * neither cancel nor amend, so the copy must say where to handle it.
 *
 * `compact`: in the wide-screen actions column only "止盈已触发 · 待成交" (TP
 * triggered · awaiting fill), with prices in the hint; the small-screen card
 * row is wide enough to print prices directly.
 */
function TriggeredTpslNote({
  orders,
  tick,
  compact,
}: {
  orders: NonNullable<PerpPanelPosition['triggeredTpsl']>;
  tick: string | undefined;
  compact?: boolean;
}) {
  return (
    <>
      {orders.map((o) => {
        const leg =
          o.leg === 'takeProfit'
            ? t('tpsl-tp-triggered')
            : t('tpsl-sl-triggered');
        const px = o.price ? fmtPrice(o.price, tick) : undefined;
        const partial =
          Number(o.filledQuantity) > 0
            ? t('tpsl-filled-qty-filled', {
                filled: o.filledQuantity,
                qty: o.quantity,
              })
            : undefined;
        const tip = px
          ? t('tpsl-exchange-has-triggered-protection-closing-order', {
              price: px,
            })
          : t('tpsl-exchange-has-triggered-protection-closing-order-still');
        const text = compact
          ? joinDot([leg, t('tpsl-awaiting-fill')])
          : joinDot([
              leg,
              px
                ? t('tpsl-awaiting-fill-price', { price: px })
                : t('tpsl-awaiting-fill-long'),
              ...(partial ? [partial] : []),
            ]);
        return (
          <Hint key={o.orderId} className='text-warning' text={tip}>
            {text}
          </Hint>
        );
      })}
    </>
  );
}

/**
 * Separator for "止盈已触发 · 待成交" (TP triggered · awaiting fill): spaces on
 * both sides of the middle dot, written the same in Chinese and English
 */
function joinDot(parts: string[]): string {
  return parts.join(' · ');
}

/**
 * The protection-leg line of small text on a position row, **tappable**.
 *
 * The line is an aggregate (multiple levels collapse to "3 档 7.1万~8.9万"
 * (3 levels 71K~89K)); it answers "does this position have protection". A net
 * position is built from many orders, each with its own set of protection,
 * and the user's next question is "exactly which ones, how much each covers,
 * can I remove one" — making it an entry expands the answer in place (list in
 * ListPane of PerpPositionTpslDialog).
 *
 * ## Small-screen cards only
 * This text has no length cap: one segment per carrier, trailing legs also
 * report activation price and breakeven line, so lengths like
 * "平台 止盈 移动·激活 80,355.1·保本线 79,900 / 止损 —" (Platform TP trailing
 * · activation 80,355.1 · breakeven line 79,900 / SL —) are normal. No column
 * in the wide-screen table can hold it (stuffing it into the contract column
 * gets it swallowed whole by `truncate`, and protection status is the last
 * thing that should be invisible), so there the entry is the leg count on
 * the row-end button ("止盈止损 2" (TP/SL 2), opening straight to the list) —
 * fixed button position, no column width taken.
 *
 * On cards it's **a row of its own**, tappable as a whole: on phones this row
 * is the only way into the dialog (the card's button row no longer repeats a
 * "止盈止损" (TP/SL), see cardActions in PositionRow), so **it must be
 * tappable even with no legs** — otherwise there's no way to attach TP/SL on
 * phones.
 *
 * The word "保护腿" (protection legs) isn't printed: the content on the right
 * ("止盈 … / 止损 …" (TP … / SL …), "未设止盈止损" (No TP/SL set)) already says
 * what it is, and a label only steals width from content on the narrowest
 * screens.
 *
 * The three states are still decided by TpslNote: when it draws nothing
 * (**not read**) this whole row is omitted — in that case the card's button
 * row gives "止盈止损" (TP/SL) back (as above).
 */
function TpslSummary({
  position: p,
  tick,
  onOpen,
}: {
  position: PerpPanelPosition;
  tick: string | undefined;
  /**
   * With legs attached, open the list pane; with none, open the default pane
   * (which is where the attach form is)
   */
  onOpen: (pane: 'default' | 'list') => void;
}) {
  // nested: the whole row below is a <button>, so the Hint in the "未设" (Not
  // set) state can't nest another button
  const note = (
    <TpslNote
      legs={p.tpsl}
      platformLegs={p.platformTpsl}
      backstops={p.platformBackstops}
      planLegs={p.planTpsl}
      awaitingCount={p.platformTpslAwaiting?.length ?? 0}
      tick={tick}
      nested
    />
  );
  // Count only legs on duty (#440): platform legs attached to unfilled orders
  // aren't protection for this position
  const count =
    (p.tpsl?.length ?? 0) +
    (p.platformTpsl?.length ?? 0) +
    (p.planTpsl?.length ?? 0);

  /**
   * The two no-leg cases must be displayed differently (see the three states
   * of perpPanelPosition.tpsl):
   * - `tpsl === undefined` **not read** → the row isn't drawn. Writing "未设"
   *   (Not set) is a false alarm, and a user's first reaction to a false alarm
   *   is to attach another, stacking two stop-losses on the same position;
   * - `tpsl === []` **read, and genuinely none** → TpslNote writes
   *   "未设止盈止损" (No TP/SL set).
   * Neither has a list to expand, so neither gets a button.
   */
  const triggered = p.triggeredTpsl?.length ? (
    <span className='flex flex-col gap-0.5 text-[10px]'>
      <TriggeredTpslNote orders={p.triggeredTpsl} tick={tick} />
    </span>
  ) : null;
  // Not read: the row isn't drawn (writing "未设" (Not set) is a false alarm,
  // and the user's first reaction is to attach another, stacking two
  // stop-losses on the same position). The triggered-awaiting-fill line is
  // unrelated to the protection leg states and still shows
  if (count === 0 && p.tpsl === undefined) return triggered;

  const row = (
    <button
      type='button'
      onClick={() =>
        onOpen(
          count === 0 && !p.platformTpslAwaiting?.length ? 'default' : 'list',
        )
      }
      /* The whole row is tappable: fingers must reach it on phones; the 44px
         height comes from min-h-9 plus vertical padding (the card itself also
         has a gap; any taller would spread the card apart) */
      className='-mx-1 flex min-h-9 w-full items-center gap-2 rounded-md px-1 text-left hover:bg-secondary/40'
    >
      {/* The outer level is 10px too: the text inside is 10px, and if the
          outer kept the card's 16px/24px line height, its line box (strut)
          would be 9px taller than the 10px text on the right — `items-center`
          centers the two unequal boxes separately, so the two texts don't
          look aligned (screenshot from 2026-09-13) */}
      <span className='min-w-0 flex-1 truncate text-left text-[10px]'>
        {note}
      </span>
      {/* The small text at the right end is both the leg count and the
          "tappable" marker; with no legs it says "设置" (Set up), opening the
          attach form rather than an empty list */}
      <span className='shrink-0 text-[10px] text-faint'>
        {count === 0 ? t('tpsl-set') : t('tpsl-count-leg', { count })}
      </span>
    </button>
  );
  return triggered ? (
    <div className='flex flex-col gap-1'>
      {triggered}
      {row}
    </div>
  ) : (
    row
  );
}

/**
 * Position size cell: only **one** number in the cell (coin qty + unit), with
 * other bases in the hover hint.
 *
 * This column used to be just "数量" (Qty), but "how big a position is" has
 * more than one basis for perps: we count in base, while risk exposure looks
 * at notional value, the two differing by a price. Putting both in the cell
 * would stretch the column to two or three lines, so one number stays and the
 * rest expands.
 *
 * Direction is in there too, and **only** there: the wide-screen table's
 * contract column no longer prints long/short (that cell is reserved for the
 * contract name and the mode/leverage badges), so the hint must read on its
 * own.
 *
 * Contract count is **deliberately omitted**: only OKX has it (Bitget's
 * contract qty is already in base, see CONTRACT_UNIT_EXCHANGES in
 * perp-qty-unit), so the two exchanges' hints would look different; and the
 * order panel's qty unit dropdown can already switch to "张" (contracts).
 */
function PositionSizeCell({
  position: p,
  base,
}: {
  position: PerpPanelPosition;
  base: string;
}) {
  const usd = Number(p.notionalUsd);
  const row = (label: string, value: string, tone?: string) => (
    <>
      <span className='text-faint'>{label}</span>
      <span className={cn('text-right font-mono text-foreground', tone)}>
        {value}
      </span>
    </>
  );
  return (
    <span className='flex items-center'>
      <Hint
        className='underline decoration-faint decoration-dotted underline-offset-4'
        text={
          <span className='grid grid-cols-[auto_auto] gap-x-6 gap-y-1 font-sans text-[11px]'>
            {row(
              t('option-side'),
              p.side === 'long' ? t('positions-long') : t('positions-short'),
              p.side === 'long' ? 'text-up' : 'text-down',
            )}
            {row(t('perp-coins-held'), `${fmtCellSize(p.quantity)} ${base}`)}
            {row(t('perp-position-value'), usd > 0 ? fmtUsd(usd) : '—')}
          </span>
        }
      >
        {fmtCellSize(p.quantity)}
        <span className='ml-1 text-faint'>{base}</span>
      </Hint>
    </span>
  );
}
/**
 * This row's realized PnL breakdown (closing PnL / funding fees / trading fees
 * + the residual that doesn't add up).
 * Data and both outlets' layouts live in `@/components/realized-pnl` (shared
 * with the option positions table); here we only fill in **perp units**: the
 * total prefers the USD-converted one, the residual threshold is half the
 * last digit of display precision (4 decimals), and the funding row is shown
 * — perps do have funding fees.
 */
function perpRealizedBreakdown(p: PerpPanelPosition) {
  return realizedPnlBreakdown({
    total: p.realizedPnlUsd ?? p.realizedPnl,
    parts: p.realizedPnlParts,
    epsilon: 0.00005,
  });
}

/**
 * ROE explanation: the formula + "what it is after fees".
 *
 * Why add an after-fee figure: the ROE the exchange (and this column) gives
 * is **gross** — fees have already been deducted from the account but aren't
 * in this percentage. A fresh position showing +0.10% is actually still at a
 * loss, which is exactly the most misread case.
 *
 * The denominator isn't recomputed; the "fees ÷ margin" term is added onto
 * the displayed ROE: `ratio` may come from the exchange's own `uplRatio`
 * (whose denominator is its own definition, not necessarily `marginUsed`),
 * and solving the denominator back as PnL ÷ ratio blows up when PnL is near
 * 0. Adding an increment is always well-conditioned, and the difference
 * between the two on-screen percentages is exactly the fee term.
 *
 * Fees are **the amount in the realized PnL breakdown** (OKX `fee` / Bitget
 * total open+close fees, see realizedPnlParts in schemas): money actually
 * deducted from the account. Closing the remaining position will cost another
 * fee, which **hasn't happened yet**, and isn't estimated from a rate like
 * 0.05% — an estimate would mix with the real figure here, and readers
 * couldn't tell which half is fact. When the breakdown is unavailable
 * (Deribit doesn't give these three) or margin can't be read, the whole block
 * is omitted, leaving only the formula: a percentage with a wrong denominator
 * is worse than none.
 */
function PnlRatioHintBody({
  position: p,
  ccy,
  ratio,
}: {
  position: PerpPanelPosition;
  ccy: string;
  ratio: number | undefined;
}) {
  const fee = Number(p.realizedPnlParts?.fee);
  const margin = Number(p.marginUsed);
  const net =
    ratio !== undefined && Number.isFinite(fee) && fee !== 0 && margin > 0
      ? ratio + fee / margin
      : undefined;
  return (
    <span className='flex flex-col gap-2 font-sans text-[11px]'>
      <span>{t('perp-roe-unrealized-pnl-initial-margin')}</span>
      {net !== undefined && (
        <>
          <span className='grid grid-cols-[auto_auto] gap-x-6 gap-y-1 border-input border-t pt-2'>
            <span className='text-faint'>{t('perp-after-fees')}</span>
            <span
              className={cn(
                'text-right font-mono',
                net >= 0 ? 'text-up' : 'text-down',
              )}
            >
              {fmtPct(net * 100)}
            </span>
            <span className='text-faint'>{t('positions-net-fees')}</span>
            <span className='text-right font-mono text-down'>
              {fmtCcyAmount(fee, ccy, { min: 4, max: 8 })}
            </span>
          </span>
          <span className='text-faint'>
            {t('perp-these-fees-actually-charged-opening-any')}
          </span>
        </>
      )}
    </span>
  );
}

/**
 * Realized PnL cell: the value is underlined, and hovering gives the "where
 * this money came from" breakdown, shaped like the same-named popover on both
 * exchanges' app position pages.
 *
 * When upstream gives no breakdown (old snapshots, or a future third exchange
 * lacking these fields) only the value is shown, with no hint: an entry that
 * opens onto nothing is worse than no entry (same criterion as TpslSummary).
 */
function RealizedPnlCell({
  position: p,
  ccy,
  tone,
}: {
  position: PerpPanelPosition;
  ccy: string;
  tone: string;
}) {
  const total = p.realizedPnlUsd ?? p.realizedPnl;
  if (total === undefined) return <span>—</span>;
  const value = fmtSignedCcyAmount(total, ccy);
  const breakdown = perpRealizedBreakdown(p);
  if (!breakdown) return <span className={tone}>{value}</span>;
  return (
    <span className={cn('flex items-center', tone)}>
      <Hint
        className='underline decoration-faint decoration-dotted underline-offset-4'
        text={
          <RealizedPnlHintBody
            breakdown={breakdown}
            format={(v) => fmtCcyAmount(v, ccy, { min: 4, max: 8 })}
          />
        }
      >
        {value}
      </Hint>
    </span>
  );
}

/**
 * Mark price / unrealized PnL / ROE for a position row: subscribes to this
 * row's contract `md:ticker` channel, computing live with a fresh mark price,
 * otherwise falling back to the snapshot (definitions and fallback rules in
 * lib/perp-live-pnl; subscription and re-render trade-offs in
 * hooks/use-position-ticker — the close dialog shares it with this row).
 */
function usePositionPnlView(p: PerpPanelPosition, exchange: ExchangeId) {
  return livePositionPnl(
    p,
    usePositionTicker(exchange, p.ref.symbol, p.simulated),
  );
}

function PositionRow({
  position: p,
  exchange,
  simulated,
  tick,
  onClose,
  onReverse,
  reversing,
  stale,
  onGoConditional,
}: {
  // A panel row rather than a bare Position: this reads the tpsl filled in on
  // the platform side (protection legs resting on the exchange)
  position: PerpPanelPosition;
  exchange: ExchangeId;
  simulated: boolean | undefined;
  /**
   * The contract's tick size; price decimals follow it (when unavailable
   * fmtPrice falls back by magnitude)
   */
  tick: string | undefined;
  onClose: () => void;
  /**
   * The flip mutation belongs to the panel (one shared across rows), but the
   * confirm dialog is in the row — so `onSuccess` is passed up: close the
   * dialog only on success, keep it for retry on failure (same shape as
   * cancel/close-all).
   */
  onReverse: (handlers: { onSuccess: () => void }) => void;
  reversing: boolean;
  /**
   * The exchange wasn't read this round: this row is the previous round's
   * stale snapshot
   */
  stale: boolean;
  /**
   * Switch to the "当前委托 › 止盈止损" (Open orders › TP/SL) sub-tab: the
   * amend forms for plan orders/platform legs in the list live there
   */
  onGoConditional: () => void;
}) {
  // quote is this row's margin/PnL currency: the perp path only takes linear
  // contracts (inverse contracts rejected outright, see perp-orders), so
  // BTC-USDT-PERP's margin and PnL are both in USDT. Hard-coding 'USDT' would
  // lie on USDC-margined contracts
  const { base, quote } = parsePerpSymbol(p.ref.symbol);
  const { close, closeAll: closeAllWith } = usePositionMarketClose(p, exchange);
  // Mark price / PnL / ROE share one source (all from view): live and snapshot
  // can't be mixed half and half, otherwise "mark price ticking, PnL frozen"
  // misleads more than the whole row being stale
  const view = usePositionPnlView(p, exchange);
  const pnl = view.unrealizedPnl;
  const pnlTone = pnl >= 0 ? 'text-up' : 'text-down';
  /**
   * Realized PnL: **only the exchange's own number** (see
   * position.realizedPnl); if upstream gives none the cell is "—", without
   * computing another from the local fill ledger — once the two disagree,
   * users always trust the one in the exchange app.
   *
   * 0 gets its own color (neither up nor down): this column is always 0 on a
   * fresh position, and printing "+0.00" in the up color everywhere would make
   * the whole table look like floating profit.
   */
  const realized = p.realizedPnlUsd ?? p.realizedPnl;
  const realizedNum = Number(realized);
  const realizedTone =
    realized === undefined || !Number.isFinite(realizedNum) || realizedNum === 0
      ? 'text-muted-foreground'
      : realizedNum > 0
        ? 'text-up'
        : 'text-down';
  // ROE: live PnL ÷ margin; when falling back to the snapshot it's the
  // upstream number or the pnlRatio fallback
  const ratio = view.ratio;
  /**
   * Realized PnL breakdown: what the small-screen card label opens; when
   * absent, no entry at all
   */
  const realizedRows = perpRealizedBreakdown(p);
  /**
   * ROE explanation. Both breakpoints share one node (on small screens on the
   * card label, on wide screens on the percentage in the row): it carries
   * **this row's own** fees, so it can't be hoisted to module level like the
   * four above.
   */
  const ratioHint = <PnlRatioHintBody position={p} ccy={quote} ratio={ratio} />;
  const name = displaySymbol(p.ref.symbol);
  /**
   * Trade note (#1984): written on the position layer, anchored to the
   * current round's first lot. No anchor (an external position the ledger
   * hasn't projected) = notes still shown, no editor
   */
  const noteTarget = p.noteAnchorLotId
    ? { kind: 'position' as const, anchorLotId: p.noteAnchorLotId }
    : undefined;
  const noteSubtitle = `${name} ${t('order-perp')}`;
  /** What the note is about, shown above the editor */
  const noteFacts = [
    {
      label: t('trade-note-fact-entry-price'),
      value: withUnit(fmtPrice(p.entryPrice, tick), quote),
    },
    {
      label: t('trade-note-fact-position-qty'),
      value: withUnit(fmtSize(p.quantity), base),
    },
    {
      label: t('trade-note-fact-margin'),
      value: fmtCcyAmount(p.marginUsed, quote, 4),
    },
  ];
  const note = useTradeNoteAddAction(
    noteTarget,
    p.notes,
    noteSubtitle,
    noteFacts,
  );
  /**
   * Confirmation for market close-all / flip. These two buttons sit side by
   * side at the row's end, and a tap moves the position at market instantly
   * with no second chance — unlike "平仓/减仓" (Close/Reduce), which opens a
   * form dialog and so has natural confirmation, they used to be bare
   * single clicks. One mis-tap is a real market fill, so both always go
   * through a confirm dialog.
   */
  const [confirming, setConfirming] = useState<'closeAll' | 'reverse'>(
    'closeAll',
  );
  /**
   * Open/closed and "which thing is being asked" are two separate states, not
   * merged into one nullable mode: closing has a ~200ms exit animation during
   * which the content is still mounted — a nullable mode would have already
   * fallen back to the default branch, and users would see the flip dialog
   * flash the "市价全平" (Market close all) copy before vanishing.
   */
  const [confirmOpen, setConfirmOpen] = useState(false);
  /**
   * With the "市价全平" (Market close all) confirmation turned off in settings
   * (#1039), a tap closes immediately via the same closeAll (idempotency key
   * as before). Flip can't be turned off (two market orders at once) and
   * always goes through the confirm dialog
   */
  const confirmCloseAll = useNeedsConfirm('close-all');
  const askCloseAll = () => {
    if (!confirmCloseAll) {
      closeAll();
      return;
    }
    setConfirming('closeAll');
    setConfirmOpen(true);
  };
  /**
   * TP/SL dialog (independent of the two confirm dialogs above; each opens on
   * its own). Which pane it opens to depends on the entry: the row-end button
   * opens the default pane (the list when protection legs exist); the card's
   * protection-leg line opens straight to the list when legs exist, and the
   * default pane when there are none (which is where the attach form is, see
   * TpslSummary).
   */
  const [tpslOpen, setTpslOpen] = useState<false | 'default' | 'list'>(false);
  /**
   * Add/reduce margin dialog (only isolated rows have the entry, see
   * marginAction)
   */
  const [marginOpen, setMarginOpen] = useState(false);
  /**
   * The realized PnL breakdown Sheet (only small-screen cards have the entry;
   * the wide-screen column uses a hover popover)
   */
  const [realizedOpen, setRealizedOpen] = useState(false);
  /**
   * How many protection legs this position has right now. The row-end button
   * shows it ("止盈止损 2" (TP/SL 2)), so the button row carries state: no
   * need to tap in to know whether the position is protected.
   *
   * Why **not** "hide the button when protected" (show only when unprotected):
   * - On a protected position, the three most important actions (reprice,
   *   cancel, attach another set) are all in this dialog; hiding the button
   *   would leave them all only on the gray small text under the contract
   *   name — which on wide screens is also cut by that column's truncate, the
   *   least visible thing in the row;
   * - "读不到 ≠ 没有" (not read ≠ none) (see the three states of
   *   perpPanelPosition.tpsl): deciding on "has legs or not" would make the
   *   button flicker whenever the reading jitters;
   * - Button positions in the action area must be stable. Adding/removing
   *   buttons per row means users must find "市价全平" (Market close all)
   *   again on every row — on a panel where a tap is a real fill, that costs
   *   far more than saving one button.
   */
  const tpslCount =
    (p.tpsl?.length ?? 0) +
    (p.platformTpsl?.length ?? 0) +
    (p.planTpsl?.length ?? 0);
  const closeAll = () =>
    closeAllWith({ onSuccess: () => setConfirmOpen(false) });

  // These three actions aren't allowed on stale data: they all assume "this
  // position still exists and is still this big", and this exchange is
  // exactly what wasn't read this round. Close-all still has the server's
  // reduceOnly as a fallback, but flip is **close then open**, and flipping a
  // position that no longer exists opens new exposure out of thin air.
  const staleTitle = stale
    ? t('perp-no-data-from-exchange-so-actions')
    : undefined;
  /**
   * The "+" after the margin cell: opens the "增加/减少保证金" (Add/reduce
   * margin) dialog.
   *
   * **Only on isolated rows**: a cross position's margin is shared by the
   * whole account and the exchange has no such operation (Bitget rejects it
   * explicitly with 40875); likewise not shown when `marginMode` is absent
   * (mode not read) — an entry bound to be rejected is worse than none.
   * Disabled on stale data, for the same reason as the other actions: the
   * dialog's cap and liquidation price read exactly this snapshot.
   */
  const marginAction =
    p.marginMode === 'isolated' ? (
      <DisabledHint text={staleTitle}>
        <ActionHint text={t('perp-adjust-margin')}>
          <button
            type='button'
            disabled={stale}
            aria-label={t('perp-adjust-margin')}
            onClick={() => setMarginOpen(true)}
            className='tap-area inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-input text-muted-foreground hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-40'
          >
            <Plus size={10} strokeWidth={2.5} />
          </button>
        </ActionHint>
      </DisabledHint>
    ) : null;
  /*
   * Also disabled on stale data: the "is it protected now" this entry shows
   * reads exactly this snapshot, and attaching on a position whose protection
   * state is unclear has the highest chance of stacking two sets of
   * stop-losses.
   * Each button gets its own DisabledHint rather than one around the whole
   * row: wrapping the row would make it a single flex child and the buttons
   * would bunch together
   */
  const tpslBtn = (
    <DisabledHint text={staleTitle}>
      <button
        type='button'
        disabled={stale}
        onClick={() => setTpslOpen('default')}
        className='text-muted-foreground hover:text-foreground disabled:opacity-40'
      >
        {tpslCount
          ? t('tpsl-tp-sl-count', { count: tpslCount })
          : t('tpsl-tp-sl')}
      </button>
    </DisabledHint>
  );
  const restActions = (
    <>
      <DisabledHint text={staleTitle}>
        <button
          type='button'
          disabled={stale}
          onClick={onClose}
          className='text-primary hover:brightness-110 disabled:opacity-40'
        >
          {t('perp-close-reduce')}
        </button>
      </DisabledHint>
      <DisabledHint text={staleTitle}>
        <button
          type='button'
          disabled={close.isPending || stale}
          onClick={askCloseAll}
          className='text-destructive hover:brightness-110 disabled:opacity-40'
        >
          {t('perp-close-all-market')}
        </button>
      </DisabledHint>
      <DisabledHint text={staleTitle}>
        <button
          type='button'
          disabled={reversing || stale}
          onClick={() => {
            setConfirming('reverse');
            setConfirmOpen(true);
          }}
          className='text-muted-foreground hover:text-foreground disabled:opacity-40'
        >
          {reversing ? t('perp-reversing') : t('perp-reverse')}
        </button>
      </DisabledHint>
    </>
  );
  const actions = (
    <>
      {p.triggeredTpsl?.length ? (
        <TriggeredTpslNote orders={p.triggeredTpsl} tick={tick} compact />
      ) : null}
      {tpslBtn}
      {restActions}
    </>
  );
  /**
   * The small-screen button row, **shaped word-for-word like the order cards**
   * (full-width buttons, with a "⋯" added at the far left when needed, see
   * `CardActionItems`): within one panel, the position and look of "what can
   * be done" shouldn't split into two styles by card type — previously this
   * row on position cards was plain text links, looking like a different
   * module from the solid full-width buttons on the neighboring order cards.
   * The wide-screen column (`actions` above) remains text links.
   *
   * At most three (see `CardActionItems`): **secondary first, primary last**;
   * overflow moves the leading ones into "⋯", so close/reduce and market
   * close-all always stay outside.
   * - Flip goes into the menu: it's "close then open", used far less than
   *   close, and crowded in one row beside "市价全平" (Market close all) —
   *   mis-tapping either costs real money (the wide-screen row is separated by
   *   text spacing; the small-screen full-width buttons sit tighter);
   * - TP/SL **usually isn't in this row**: the card's protection-leg line
   *   (TpslSummary) is tappable as a whole, opens the same dialog, and is
   *   tappable even with no legs (reading "设置 ›" (Set up ›)). The only
   *   exception is protection legs **not read** — that line isn't drawn at
   *   all (writing "未设" (Not set) is a false alarm), and then this menu item
   *   is the card's only entry.
   *
   * On stale data (`staleTitle`) the whole row is disabled, for the same
   * reason as wide screens: these actions all assume "this position still
   * exists and is still this big", and this exchange is exactly what wasn't
   * read this round.
   */
  const cardActions: CardAction[] = [
    // Secondary, so first: with the row full it lands in "⋯"
    ...(note.addAction ? [note.addAction] : []),
    ...(p.tpsl === undefined
      ? [
          {
            key: 'tpsl',
            label: tpslCount
              ? t('tpsl-tp-sl-count', { count: tpslCount })
              : t('tpsl-tp-sl'),
            onSelect: () => setTpslOpen('default'),
          },
        ]
      : []),
    {
      key: 'reverse',
      label: reversing ? t('perp-reversing') : t('perp-reverse'),
      disabled: reversing,
      onSelect: () => {
        setConfirming('reverse');
        setConfirmOpen(true);
      },
    },
    { key: 'close', label: t('perp-close-reduce'), onSelect: onClose },
    {
      key: 'closeAll',
      label: t('perp-close-all-market'),
      disabled: close.isPending,
      onSelect: askCloseAll,
    },
  ];

  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card (layout same as the option position card, which
          is authoritative) */}
      <div className='flex flex-col gap-2.5 p-3 md:hidden'>
        {/* The title row holds only "what it is": contract + source exchange
            + direction/leverage/margin mode. Exchange and demo trading tags
            are on the second line — they're background info alike on every
            row and shouldn't compete with the contract name for width (on
            phones they're what squeezed this row onto three lines).
            **PnL isn't here**: it used to sit at this row's top right,
            competing with the contract name, and "-4.1221 USDT -2.07%" ran two
            numbers together so you had to guess which was which by sign. It
            now moves down to its own row in the field area, see below */}
        <div className='flex min-w-0 flex-col gap-0.5'>
          <span className='truncate font-mono font-semibold text-[13px]'>
            <SymbolName name={name} pick={{ exchange, symbol: p.ref.symbol }} />
            <TradeNoteEntry
              opensEditor
              notes={p.notes}
              target={noteTarget}
              subtitle={noteSubtitle}
              facts={noteFacts}
              className='ml-2'
            />
          </span>
          <span className='flex items-center gap-1.5'>
            <ExchangeTag
              exchange={exchange}
              simulated={simulated}
              className=''
            />
            <SideTag
              side={p.side}
              leverage={p.leverage}
              marginMode={p.marginMode}
            />
          </span>
        </div>
        {/* Column names match the wide-screen table word for word: the same
            number named differently at two breakpoints makes users relearn it
            when switching devices.
            **Three columns, not four**: at 375px four columns give each cell
            only 82px, and a five-character label like "预估强平价" (Est.
            liquidation price) gets squeezed onto two lines along with the
            price below, four cells blurring together with no visible
            boundaries. The last column is right-aligned (as on option cards):
            both sides hug their edges, reading down as two straight lines.

            **The first row is the three PnLs** (unrealized / ROE / realized):
            they're the first numbers to see on this card; previously
            unrealized PnL and ROE hung at the title row's top right and
            realized PnL sat on the last row, three related numbers scattered
            across the card. The two rows below are the position's static
            fields (qty / price / margin). */}
        <div className='grid grid-cols-3 gap-x-3 gap-y-2.5'>
          <Cell
            label={t('positions-unrealized-pnl')}
            tone={pnlTone}
            /* Same as the wide-screen table, the actual currency rather than
               `$` (see fmtSignedCcyAmount): the same number in two units at
               two breakpoints reads like two different things */
            value={fmtSignedCcyAmount(pnl, quote)}
          />
          <Cell
            label={<LabelHint text={ratioHint}>{t('option-roe')}</LabelHint>}
            tone={pnlTone}
            value={ratio !== undefined ? fmtPct(ratio * 100) : '—'}
          />
          {/* The realized PnL **label** is tappable, opening the breakdown as a
              bottom Sheet (closing PnL / funding fees / trading fees +
              equation, the same data as the wide-screen column).
              The breakdown is necessary, not a nice-to-have: on a position
              that has **never been closed** this cell is often negative too —
              the opening fee has already been deducted — and without a
              breakdown users see a loss with no source. Wide screens put it on
              the value (that column has no separate label; the header is the
              label) as a hover popover; small screens put it on the label as
              a Sheet: phones have no hover, and at 375px a popover is just a
              narrow strip hugging the screen edge, while the breakdown should
              take the full screen width.
              No entry at all when upstream gives no breakdown
              (perpRealizedBreakdown returns undefined). */}
          <Cell
            label={
              realizedRows ? (
                <button
                  type='button'
                  onClick={() => setRealizedOpen(true)}
                  className='tap-area cursor-help underline decoration-faint decoration-dotted underline-offset-4 [text-align:inherit]'
                >
                  {t('positions-realized-pnl')}
                </button>
              ) : (
                t('positions-realized-pnl')
              )
            }
            align='end'
            value={
              realized === undefined ? '—' : fmtSignedCcyAmount(realized, quote)
            }
            tone={realizedTone}
          />
          <Cell
            label={t('perp-position-size-base', { base })}
            value={fmtSize(p.quantity)}
          />
          {/* Mark price right next to the average entry price: the wide-screen
              column stacks them in one cell because the two only mean
              something **compared with each other** (the difference is where
              the floating PnL comes from). A small-screen cell can't fit two
              lines, so at least nothing else goes between them — the
              estimated liquidation price thus moves to the next row, beside
              margin, both being "how much more this position can take" */}
          <Cell
            label={
              <LabelHint text={MARK_PRICE_HINT}>
                {t('positions-mark-price')}
              </LabelHint>
            }
            value={fmtPrice(view.markPrice, tick)}
          />
          <Cell
            label={
              <LabelHint text={ENTRY_PRICE_HINT}>
                {t('perp-avg-entry-price')}
              </LabelHint>
            }
            align='end'
            value={fmtPrice(p.entryPrice, tick)}
          />
          {/* The currency moves into the column name, the value keeps only the
              number (like "持仓量 (BTC)" (Position size (BTC)) above).
              This cell used to span two columns, because "4,964.4371 USDT" in
              109px would break between number and currency, with the "+"
              after it falling to the second line too — but this row now holds
              three numbers and can't spare two columns. With the currency
              repeated on every row moved into the column name, the bare number
              plus "+" takes only 88px, and the cause of the line break is
              gone. */}
          <Cell
            label={
              <LabelHint text={MARGIN_HINT}>
                {t('perp-margin-ccy', { ccy: quote })}
              </LabelHint>
            }
            value={fmtCcyAmount(p.marginUsed, '', 4).trimEnd()}
            action={marginAction}
          />
          {/* Middle column left-aligned: `align='end'` is only for the **last
              column** (see Cell's align); right-aligning the middle column too
              would create a third starting line — this cell shares the second
              column with "回报率" (ROE) and "标记价格" (Mark price) in the two
              rows above, and right-aligning would indent it relative to them,
              leaving the middle column of the three rows each in a different
              place. */}
          <Cell
            label={
              <LabelHint text={LIQ_PRICE_HINT}>
                {t('perp-estimated-liquidation-price')}
              </LabelHint>
            }
            value={
              p.liquidationPrice ? fmtPrice(p.liquidationPrice, tick) : '—'
            }
            tone='text-warning'
          />
          {/* Open time takes the exchange's **position creation time** (OKX
              cTime / Bitget createdTime), not the snapshot's update time —
              adding to the position, partial closes and each funding charge
              all advance the latter, and using it would show a three-day-old
              position as "just opened" after every add. See
              position.openedTs. In this column the value wraps onto two lines
              between date and time, the cell's only natural break, which beats
              shortening to "09-16 10:48": for positions held across a year
              boundary, dropping the year makes last year's and this year's
              indistinguishable. */}
          <Cell
            label={t('perp-opened')}
            align='end'
            value={p.openedTs ? fmtOrderTime(p.openedTs) : '—'}
          />
        </div>
        <TpslSummary
          position={p}
          tick={tick}
          onOpen={(pane) => setTpslOpen(pane)}
        />
        <CardActions>
          <CardActionItems actions={cardActions} hint={staleTitle} />
        </CardActions>
      </div>

      {/* Wide screens: table row. The outer grid cuts only two tracks (content
          + actions column), with `group` on this level — the two sub-areas
          each respond to the same hover without overlapping, see
          POSITION_OUTER_COLS */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid',
          POSITION_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            POSITION_CONTENT_COLS,
          )}
        >
          {/* The instrument column splits into two lines, same shape as the
              open orders table: line one "合约名 永续 + 倍数" (contract name
              Perp + leverage), line two "来源所徽标 + 保证金模式" (source
              exchange badge + margin mode).
              Long/short **isn't here**: it's the first line of the "持仓量"
              (Position size) cell (whose underline is the entry), and the
              width freed in the contract column goes to the contract name — a
              truncated long contract name is worse than a missing direction
              tag. The protection-leg summary likewise isn't here (it has no
              length cap and would be swallowed whole by truncate); the entry
              is the row-end "止盈止损 N" (TP/SL N) button with the leg count */}
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>
                <SymbolName
                  name={name}
                  pick={{ exchange, symbol: p.ref.symbol }}
                />
              </span>
              {/* Wide screens have no card action row to hold "添加笔记":
                  the dim pen beside the name is the entry (always visible —
                  iPad gets this layout without hover) */}
              <TradeNoteEntry
                opensEditor
                notes={p.notes}
                target={noteTarget}
                subtitle={noteSubtitle}
                facts={noteFacts}
                addable
                className='ml-1.5'
              />
              <LeverageText leverage={p.leverage} buy={p.side === 'long'} />
            </span>
            <span className='flex min-w-0 items-center gap-1.5'>
              <ExchangeTag
                exchange={exchange}
                simulated={simulated}
                className=''
              />
              <MarginModeBadge marginMode={p.marginMode} />
            </span>
          </span>
          <PositionSizeCell position={p} base={base} />
          {/* Average entry price and mark price merged into one column (primary
              on top, secondary below, like the order table's two compound
              columns): the two only mean something **compared with each
              other** — the difference is where the floating PnL comes from.
              Split into two columns there's a column gap between them and the
              eye has to jump back and forth */}
          <span>
            {fmtCellPrice(p.entryPrice, tick)}
            <br />
            {/* The second line **keeps the font size**: these two prices are
                for comparing (the difference is where the floating PnL comes
                from), and one big one small forces the eye to shift gears
                before comparing. Only one color step lower to mark primary vs
                secondary */}
            <span className='text-muted-foreground'>
              {fmtCellPrice(view.markPrice, tick)}
            </span>
          </span>
          <span className='text-warning'>
            {p.liquidationPrice ? fmtCellPrice(p.liquidationPrice, tick) : '—'}
          </span>
          <span className='flex items-center gap-1'>
            {fmtCcyAmount(p.marginUsed, quote, 4)}
            {marginAction}
          </span>
          <span className={pnlTone}>
            {fmtSignedCcyAmount(pnl, quote)}
            {ratio !== undefined ? (
              // The explanation hangs on the **value**, not the header: this
              // column's header "未实现盈亏 (回报率)" (Unrealized PnL (ROE))
              // covers two numbers, while the after-fee figure is per row
              // (fees are this row's). Same trade-off as RealizedPnlCell
              <Hint
                className='ml-1 text-[10px] underline decoration-faint decoration-dotted underline-offset-4 opacity-80'
                text={ratioHint}
              >
                {fmtPct(ratio * 100)}
              </Hint>
            ) : null}
          </span>
          <RealizedPnlCell position={p} ccy={quote} tone={realizedTone} />
        </div>
        {/* Pinned to the scroll viewport's right edge, with the same sticky
            positioning as the open orders table (that comment is
            authoritative): this row has market close-all and flip; scrolled
            to the middle columns they'd be out of sight, and users would
            either swipe back or give up — yet these two are exactly what
            should always be within reach */}
        <span className='sticky right-0 z-20 -mr-3 flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {actions}
        </span>
      </div>

      {note.dialog}

      {realizedOpen && realizedRows && (
        <RealizedPnlSheet
          breakdown={realizedRows}
          format={(v) => fmtCcyAmount(v, quote, { min: 4, max: 8 })}
          onClose={() => setRealizedOpen(false)}
        />
      )}

      {/* Same as the confirm dialog below: the entry renders once in the
          small-screen card and once in the wide-screen row, but the dialog
          must be mounted only once */}
      {marginOpen && (
        <PerpMarginDialog
          position={p}
          exchange={exchange}
          tick={tick}
          onClose={() => setMarginOpen(false)}
        />
      )}

      {/* Same as the confirm dialog below: `actions` renders once in the
          small-screen card and once in the wide-screen row, but the dialog
          must be mounted only once */}
      {tpslOpen && (
        <PerpPositionTpslDialog
          position={p}
          exchange={exchange}
          tick={tick}
          onGoConditional={onGoConditional}
          onClose={() => setTpslOpen(false)}
        />
      )}

      {/* Dialog content is portaled to body; it's placed in the row only to
          get this row's data. **Rendered only once** — `actions` appears once
          in the small-screen card and once in the wide-screen row, and
          putting the dialog inside actions would mount it twice. Small
          screens always use ModalSheet (bottom Sheet), the same shape as the
          panel's other action dialogs (amend/close/TP/SL) */}
      {confirmOpen && (
        <PositionMarketConfirm
          position={p}
          exchange={exchange}
          simulated={simulated}
          tick={tick}
          mode={confirming}
          pending={close.isPending || reversing}
          onConfirm={() => {
            if (confirming === 'reverse') {
              onReverse({ onSuccess: () => setConfirmOpen(false) });
            } else {
              closeAll();
            }
          }}
          onBreakEven={(price) =>
            closeAllWith({ onSuccess: () => setConfirmOpen(false) }, price)
          }
          onClose={() => setConfirmOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * Market close-all (the position row's "市价全平" (Market close all) and the ×
 * on the contract chart's position line, #1043): one mutation, one set of
 * idempotency key rules.
 *
 * Close-all itself is protected by the server's "live position check +
 * reduceOnly" (a repeat is at most no_position), but the idempotency key is
 * still sent: so a timeout retry can't fire another order within a partial
 * fill window.
 */
export function usePositionMarketClose(
  p: PerpPanelPosition,
  exchange: ExchangeId,
) {
  const close = useClosePerpPosition();
  const idem = usePerpIdempotencyKey([
    exchange,
    p.ref.symbol,
    p.side,
    p.marginMode ?? '',
    p.quantity,
  ]);
  /**
   * The break-even close-all's own key: a different body (limit + price)
   * under the market close-all's key would be refused by the server as a
   * key reuse — e.g. market close-all came back unknown, then the user
   * picks break-even
   */
  const idemBreakEven = usePerpIdempotencyKey([
    exchange,
    p.ref.symbol,
    p.side,
    p.marginMode ?? '',
    p.quantity,
    'break-even',
  ]);
  /**
   * mutateAsync rather than `mutate(req, { onSuccess })` (#1080): callers are
   * often unmounted before the request settles — after a market close-all
   * fills, the private WS pushes first and the positions list refreshes
   * first, so that position's row / the chart's confirm component disappears;
   * react-query drops mutate-level callbacks on unmount, the caller never
   * hears the outcome, and its state gets stuck (the chart's copy once closed
   * again automatically because of this when a new same-side position
   * appeared). A promise doesn't follow the component lifecycle; rejection
   * messages are handled at the mutation's own level
   */
  const closeAll = (
    handlers: { onSuccess?: () => void; onError?: () => void } = {},
    /**
     * "保本全平" (Close all at break-even): a reduce-only **limit** for the
     * whole position at this price instead of market. Past the book it
     * fills now, no worse than break-even; otherwise it rests until price
     * comes back (see PositionMarketConfirm)
     */
    limitPrice?: string,
  ): void => {
    const key = limitPrice === undefined ? idem : idemBreakEven;
    // Both branches are handled, so this promise never rejects: callers keep
    // treating it as a synchronous call
    void close
      .mutateAsync({
        idempotencyKey: key.key,
        exchange,
        accountId: p.accountId,
        symbol: p.ref.symbol,
        positionSide: p.side,
        ...(p.marginMode ? { marginMode: p.marginMode } : {}),
        // Whole position: quantity omitted, the server takes it from the
        // live position (same as the close dialog's full close)
        ...(limitPrice === undefined
          ? { execution: 'market' as const }
          : { execution: 'limit' as const, price: limitPrice }),
      })
      .then(
        () => {
          key.reset();
          handlers.onSuccess?.();
        },
        // Definite rejection → new key: REDUCE_ONLY_CONFLICT's copy says
        // "cancel the opposing resting order, then retry", and after the user
        // does so the signature is unchanged, so the old key would be replayed
        // back to the same old rejection. ackUnknown/network failures keep the
        // key — that's the guard against a timeout retry doubling the close
        (e: unknown) => {
          if (isDeterministicPerpReject(e)) key.reset();
          handlers.onError?.();
        },
      );
  };
  return { close, closeAll };
}

/**
 * Flip request body (shared by the position row and the chart position line's
 * "反手" (Flip), #1043)
 */
export function reverseRequestOf(p: PerpPanelPosition, exchange: ExchangeId) {
  return {
    exchange,
    accountId: p.accountId,
    symbol: p.ref.symbol,
    positionSide: p.side,
    ...(p.marginMode ? { marginMode: p.marginMode } : {}),
  };
}

/**
 * What the confirm dialog below is asking about. `breakEven` = "保本全平"
 * (Close all at break-even) on its own, from the chart's touch tap menu: the
 * user already picked it there, so the dialog offers no market close
 */
export type PositionConfirmMode = 'closeAll' | 'reverse' | 'breakEven';

/**
 * Confirm dialog for market close-all / flip. The position row and the
 * contract chart's position line (#1043) open **the same one**: same copy,
 * position summary, and no-closing-while-pending; submission goes through
 * the caller's `onConfirm` via each one's existing mutation.
 *
 * Dialog content is portaled to body; small screens always use ModalSheet
 * (bottom Sheet), the same shape as the panel's other action dialogs.
 */
export function PositionMarketConfirm({
  position: p,
  exchange,
  simulated,
  tick,
  mode,
  pending,
  onConfirm,
  onBreakEven,
  onClose,
}: {
  position: PerpPanelPosition;
  exchange: ExchangeId;
  simulated: boolean | undefined;
  tick: string | undefined;
  mode: PositionConfirmMode;
  /**
   * Request in flight: can't close, buttons disabled (so users don't think it
   * was canceled, same as cancel)
   */
  pending: boolean;
  onConfirm: () => void;
  /**
   * "保本全平" (Close all at break-even), not for reverse: called with the
   * limit price (the exchange's break-even snapped to tick on the no-loss
   * side, breakEvenClosePrice). Absent = no such button
   */
  onBreakEven?: (price: string) => void;
  onClose: () => void;
}) {
  const { base, quote } = parsePerpSymbol(p.ref.symbol);
  // The same numbers the row shows (live or snapshot): the confirm dialog
  // mustn't print a price different from the row's
  const view = usePositionPnlView(p, exchange);
  const reverse = mode === 'reverse';
  const breakEvenOnly = mode === 'breakEven';
  const priceDp = decimalsOf(tick);
  const breakEven =
    !reverse && onBreakEven
      ? breakEvenClosePrice(p, Number(tick) || 0, priceDp)
      : undefined;
  /**
   * Past the book already (a position in profit): the limit fills now at
   * the book, no worse than break-even; otherwise it rests until price comes
   * back. Judged against the mark price, strictly (no book here) — the same
   * rule as the close dialog without a book
   */
  const breakEvenFillsNow =
    breakEven !== undefined &&
    limitCloseCrosses(p.side, breakEven, {
      price: Number(view.markPrice),
      fromBook: false,
    });
  /**
   * What 保本全平 will do — it isn't a stop: in profit it fills now (no
   * worse than break-even), otherwise it rests at break-even
   */
  const breakEvenHint =
    breakEven === undefined
      ? t('perp-close-break-even-unavailable')
      : breakEvenFillsNow
        ? t(
            p.side === 'long'
              ? 'perp-close-all-break-even-now-long'
              : 'perp-close-all-break-even-now-short',
            { v0: fmtPrice(breakEven, tick) },
          )
        : t('perp-close-all-break-even-rest', {
            v0: fmtPrice(breakEven, tick),
          });
  return (
    <ModalSheet
      onClose={() => {
        if (!pending) onClose();
      }}
      closable={!pending}
      className='md:w-100'
    >
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {reverse
            ? t('perp-reverse-position')
            : breakEvenOnly
              ? t('perp-close-whole-position-break-even')
              : t('perp-close-whole-position-market')}
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {reverse
            ? t('perp-closes-current-position-against-book-then')
            : breakEvenOnly
              ? breakEvenHint
              : t('perp-closes-whole-position-against-book-right')}
        </div>
        <ConfirmDetail
          rows={positionDetailRows(p, exchange, simulated, base, quote, tick, {
            reverse,
            markPrice: view.markPrice,
            unrealizedPnl: view.unrealizedPnl,
          })}
        />
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={pending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('perp-not-now')}
          </button>
          {!reverse && onBreakEven ? (
            // What it will do sits in a Tooltip on hover (mouse); a disabled
            // button gets no pointer events, so the Tooltip hangs on the
            // wrapper. tapToOpen={false}: a tap is the action — touch
            // screens read the same line under the buttons instead
            <Tooltip tapToOpen={false}>
              <TooltipTrigger asChild>
                <span className='flex flex-1'>
                  <button
                    type='button'
                    disabled={pending || breakEven === undefined}
                    onClick={() => {
                      if (breakEven !== undefined)
                        onBreakEven(decStr(breakEven, priceDp || 8));
                    }}
                    className={cn(
                      'flex-1 rounded-lg py-2.5 font-bold text-sm disabled:opacity-60',
                      breakEvenOnly
                        ? 'bg-destructive text-destructive-foreground hover:brightness-110'
                        : 'border border-destructive text-destructive hover:bg-destructive/10',
                    )}
                  >
                    {breakEvenOnly && pending
                      ? t('positions-closing')
                      : t('perp-close-all-break-even')}
                  </button>
                </span>
              </TooltipTrigger>
              <TooltipContent className='max-w-64 leading-relaxed'>
                {breakEvenHint}
              </TooltipContent>
            </Tooltip>
          ) : null}
          {breakEvenOnly ? null : (
            <button
              type='button'
              disabled={pending}
              onClick={onConfirm}
              className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
            >
              {reverse
                ? pending
                  ? t('perp-reversing')
                  : t('perp-reverse-confirm')
                : pending
                  ? t('positions-closing')
                  : t('perp-close-all-market')}
            </button>
          )}
        </div>
        {mode === 'closeAll' && onBreakEven ? (
          // Touch only (no hover for the Tooltip above); the break-even
          // dialog says it at the top instead
          <div className='pointer-coarse:block hidden text-[11px] text-muted-foreground leading-snug'>
            {breakEvenHint}
          </div>
        ) : null}
      </div>
    </ModalSheet>
  );
}

/**
 * Position summary in the close-all/flip confirm dialog. Flip adds a "反手后"
 * (After flip) row — what users need to confirm is exactly "which side and
 * how big after flipping", and the table row has no column for it at all.
 */
function positionDetailRows(
  p: Position,
  exchange: ExchangeId,
  simulated: boolean | undefined,
  base: string,
  /**
   * PnL currency (the settlement currency for linear contracts): see the row
   * below for why it can't be `$`
   */
  quote: string,
  tick: string | undefined,
  opts: {
    reverse: boolean;
    /**
     * The same numbers the row shows (live or snapshot); the confirm dialog
     * mustn't print a price different from the row's
     */
    markPrice: string | undefined;
    unrealizedPnl: number;
  },
): [string, string][] {
  const dir = (side: 'long' | 'short') =>
    side === 'long' ? t('positions-long') : t('positions-short');
  const rows: [string, string][] = [
    [t('order-contract'), displaySymbol(p.ref.symbol)],
    [
      t('perp-exchange'),
      `${exchangeName(exchange)}${tradeEnvSuffix(simulated)}`,
    ],
    [
      t('perp-current-side'),
      `${dir(p.side)}${p.leverage ? ` ${p.leverage}x` : ''}${
        p.marginMode === 'isolated' ? t('perp-isolated') : t('perp-cross')
      }`,
    ],
    [t('perp-position-size'), `${fmtSize(p.quantity)} ${base}`],
    [t('positions-entry-price-short'), fmtPrice(p.entryPrice, tick)],
    [t('order-mark-price'), fmtPrice(opts.markPrice, tick)],
    // Close-all realizes exactly this number (the whole position's floating
    // PnL at the mark price), so there's no separate "预计收益" (Expected
    // PnL) row — the same number printed twice suggests they should differ.
    // The unit follows quote rather than `$`: this number shares its source
    // with the row's cell (on a USDC-margined contract `$` would assert "this
    // is dollars" on the user's behalf)
    [
      t('positions-unrealized-pnl'),
      fmtSignedCcyAmount(opts.unrealizedPnl, quote),
    ],
  ];
  if (opts.reverse) {
    rows.push([
      t('perp-after-reversing'),
      `${dir(p.side === 'long' ? 'short' : 'long')} ${fmtSize(p.quantity)} ${base}`,
    ]);
  }
  return rows;
}

/**
 * History orders table columns. "成交时间" (Fill time) sits between "已成交"
 * (Filled) and "状态" (Status): this cell answers "when was the filled qty
 * filled", and reads as one sentence only right next to its source column.
 */
const ORDER_COLS = 'md:grid-cols-[2fr_0.7fr_0.7fr_1fr_1fr_1fr_1.5fr_1.2fr]';

/**
 * Final-state copy. The last column of history rows is status, not buttons —
 * rendering "已撤销" (Canceled) as a cancel button would make users think
 * it's still actionable.
 */
const PERP_ORDER_STATUS_TEXT: Record<string, string> = {
  filled: t('perp-filled-done'),
  canceled: t('order-canceled'),
  rejected: t('order-rejected'),
  expired: t('order-expired'),
  partiallyFilled: t('order-partially-filled'),
  open: t('perp-resting'),
  pending: t('perp-unconfirmed'),
};

/**
 * History order row (final state). The last column always shows status text,
 * with no cancel/amend buttons
 */
function OrderRow({
  order,
  exchange,
  simulated,
  tick,
}: {
  order: ActivityOrder;
  exchange: ExchangeId;
  simulated: boolean | undefined;
  /** As above: order price decimals follow the contract's tickSize */
  tick: string | undefined;
}) {
  const { base, quote } = parsePerpSymbol(order.ref.symbol);
  const buy = order.side === 'buy';
  const name = displaySymbol(order.ref.symbol);
  /**
   * Trade note (#1984): shown when the order has one, still editable on
   * its own layer; no "add" entry on history rows (write it on the
   * position, or while the order is open)
   */
  const noteEntry = (
    <TradeNoteEntry
      opensEditor
      notes={order.note ? [order.note] : undefined}
      target={{ kind: 'order', orderId: order.localOrderId }}
      subtitle={`${name} ${t('order-perp')}`}
      facts={[
        {
          label: t('trade-note-fact-order-price'),
          value: order.price
            ? withUnit(fmtCellPrice(order.price, tick), quote)
            : t('order-market'),
        },
        {
          label: t('trade-note-fact-order-qty'),
          value: withUnit(fmtCellSize(order.quantity), base),
        },
        {
          label: t('trade-note-fact-order-value'),
          value: withUnit(
            fmtOrderValue(order.price ?? order.avgFillPrice, order.quantity),
            quote,
          ),
        },
      ]}
      className='ml-1.5'
    />
  );
  const statusText = (
    <span className='text-muted-foreground'>
      {PERP_ORDER_STATUS_TEXT[order.status] ?? order.status}
    </span>
  );
  /**
   * Second line of the "委托价" (Order price) cell: the average fill price.
   *
   * Market orders have no order price, so the main value can only say "市价"
   * (Market) — yet **the price it filled at is a number to reconcile**, and
   * that history cell used to have no number at all, leaving users to dig it
   * out of the fill history. So the average fill price is added honestly as a
   * second line labeled "成交" (Filled), so it isn't read as a price the user
   * entered (definition word-for-word the same as OrderPriceCell in
   * activity-tables, which is authoritative).
   *
   * Limit orders show the second line only when the average fill price
   * **differs** from the order price: when filled exactly at the order price,
   * writing the same number twice is just noise.
   */
  const avgFillLine =
    order.avgFillPrice &&
    Number(order.avgFillPrice) > 0 &&
    (order.price === undefined ||
      Number(order.avgFillPrice) !== Number(order.price))
      ? t('order-filled-price', { price: fmtPrice(order.avgFillPrice, tick) })
      : undefined;
  /**
   * Advanced limit's execution mechanism (Post Only / IOC / FOK); empty for
   * plain limit orders and history rows from before this column shipped
   */
  const historyTif = perpTifBadge(order.timeInForce);
  const sideTag = (
    <span className={cn('text-[10px]', buy ? 'text-up' : 'text-down')}>
      {buy ? t('order-buy') : t('order-sell')} ·{' '}
      {order.type === 'limit' ? t('order-limit') : t('order-market')}
      {/* Advanced limit's mechanism follows the order type rather than getting
          its own tag: this line is already the run-on "side · type ·
          reduce-only", and one more segment still reads as one sentence */}
      {historyTif ? ` · ${historyTif}` : ''}
      {order.reduceOnly ? t('perp-reduce-only') : ''}
    </span>
  );
  /**
   * "Who sent it + how it happened". The two badges print once each in the
   * narrow and wide layouts, so they're extracted to avoid changing one and
   * missing the other (the two layouts look different, an existing pattern in
   * this file).
   *
   * The exchange-placed kind was added back this round: when a stop-loss the
   * user set in Hoko gets hit, this is exactly what shows up in order history
   * — untagged it looks like a closing order out of nowhere.
   */
  const provenance = (
    <>
      <OrderOriginTag origin={order.origin} triggerLeg={order.triggerLeg} />
      <ExecKindTag kind={order.kind} />
    </>
  );

  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card */}
      <div className='flex flex-col gap-2.5 p-3 md:hidden'>
        <div className='flex items-baseline justify-between'>
          <span className='flex items-baseline gap-1.5'>
            <span className='font-mono font-semibold text-[13px]'>
              <SymbolName name={name} />
              {noteEntry}
              <ExchangeTag exchange={exchange} simulated={simulated} />
              {provenance}
            </span>
            {sideTag}
          </span>
          <span className='flex flex-col items-end font-mono text-[13px]'>
            <span>
              {order.price ? fmtPrice(order.price, tick) : t('order-market')}
            </span>
            {avgFillLine ? (
              <span className='text-[10px] text-faint'>{avgFillLine}</span>
            ) : null}
          </span>
        </div>
        <div className='grid grid-cols-2 gap-2'>
          <Cell
            label={t('perp-size-base', { base })}
            value={fmtSize(order.quantity)}
          />
          <Cell
            label={t('perp-filled-done')}
            value={fmtSize(order.filledQuantity)}
          />
        </div>
        {/* On the unified row, perp declared legs are called perpTpsl: the name
            `tpsl` went to the option managed-leg summary (two different shapes
            answering two different questions, see the activityOrder
            comment) */}
        {order.perpTpsl?.length ? (
          <div>
            <OrderTpslNote legs={order.perpTpsl} tick={tick} />
          </div>
        ) : null}
        {/* The last line puts "status + fill time" side by side: on this card
            they're two halves of one sentence (how it ended, and when). An
            unfilled order (canceled/rejected/expired) **omits the cell
            entirely** rather than printing "—": the dash only says "there
            should have been a time here", while its absence is the norm for
            such rows. The wide-screen table still prints "—" — that's a grid
            with headers, and a missing cell would shift columns */}
        <div className={cn(CARD_ACTIONS, 'justify-between')}>
          {statusText}
          {order.filledTs ? (
            <span className='text-[11px] text-faint'>
              {fmtOrderTime(order.filledTs)}
            </span>
          ) : null}
        </div>
      </div>

      {/* Wide screens: table row */}
      <div
        className={cn(
          'hidden items-center gap-2 px-3 py-2.5 font-mono text-xs hover:bg-secondary/40 md:grid',
          ORDER_COLS,
        )}
      >
        <span className='flex min-w-0 flex-col gap-0.5'>
          <span className='truncate font-semibold'>
            <SymbolName name={name} />
            {noteEntry}
            {order.reduceOnly ? (
              <span className='ml-1.5 font-normal text-[10px] text-faint'>
                {t('order-reduce-only')}
              </span>
            ) : null}
            {provenance}
            <OrderTpslNote legs={order.perpTpsl} tick={tick} />
          </span>
          <ExchangeTag
            exchange={exchange}
            simulated={simulated}
            className='self-start'
          />
        </span>
        <span className={cn('text-right', buy ? 'text-up' : 'text-down')}>
          {buy ? t('order-buy') : t('order-sell')}
        </span>
        {/* The "类型" (Type) cell: advanced limit's mechanism as a small second
            line. History rows show no TTL (that's "how long is left", which
            only in-flight orders can answer), so there's at most one line
            here */}
        <span className='text-right text-muted-foreground'>
          {order.type === 'limit' ? t('order-limit') : t('order-market')}
          {historyTif ? (
            <span className='block text-[10px] text-primary'>{historyTif}</span>
          ) : null}
        </span>
        <span className='text-right'>
          {order.price ? fmtPrice(order.price, tick) : t('order-market')}
          {avgFillLine ? (
            <span className='block text-[10px] text-faint'>{avgFillLine}</span>
          ) : null}
        </span>
        <span className='text-right'>
          {fmtSize(order.quantity)}
          <span className='ml-1 text-faint'>{base}</span>
        </span>
        <span className='text-right text-muted-foreground'>
          {fmtSize(order.filledQuantity)}
        </span>
        {/* Fill time is the exchange time of the **last fill** (see
            activityOrder.filledTs), not the local row's updated_at — that's
            when we learned of it, not when it filled.
            An unfilled order (canceled/rejected/expired) always shows "—"
            here */}
        <span className='text-right text-[11px] text-muted-foreground'>
          {order.filledTs ? fmtOrderTime(order.filledTs) : '—'}
        </span>
        <span className='flex justify-end gap-2.5 font-sans text-[11px]'>
          {statusText}
        </span>
      </div>
    </div>
  );
}

/**
 * Column widths of the open orders table (no separate small/wide sets, see
 * the note on `ActiveOrderRow` below).
 * Two of the 11 columns are concatenated long text like "止盈 X / 止损 Y" (TP
 * X / SL Y), which fr flexible columns can't squeeze at normal viewport
 * widths — rather than wrapping onto two lines or truncating prices (a
 * truncated price is more dangerous than none, same trade-off as
 * `POSITION_COLS`), follow the precedent of the option orders table
 * (`OrdersTable` in `option-activity-panel.tsx`): fixed column widths +
 * horizontal scrolling, scroll rather than truncate numbers.
 *
 * Covers only the first 11 columns (excluding actions): the actions column is
 * carved out by a separate outer grid, see `ACTIVE_ORDER_OUTER_COLS` and the
 * note in `ActiveOrderRow`.
 */
const ACTIVE_ORDER_CONTENT_COLS =
  'grid-cols-[1.7fr_1.15fr_0.65fr_0.75fr_0.85fr_1.15fr_1.2fr_1.5fr_1.5fr_0.6fr_0.95fr]';

/**
 * Outer grid: content area (the 11 columns above) + actions column, just two
 * tracks.
 *
 * The split into "inner grid for 11 content columns, outer grid for 2"
 * instead of 12 flat columns keeps the hover highlight right: the actions
 * column has a permanent opaque `bg-card` (to cover other columns sliding
 * under it during horizontal scroll); if it shared the same parent's
 * `hover:bg-secondary/40` background with the other 10 columns (parent
 * background painted first, children on top), the actions column would add
 * its own same-color translucent layer, and two translucent layers stacked
 * would be darker than the rest of the row — split into two
 * **non-overlapping** grid areas, the content area and actions column each
 * respond independently to the same `group-hover`, colors don't stack, and it
 * still looks like one row lighting up together.
 * Track width is unrelated to the column widths in
 * `ACTIVE_ORDER_CONTENT_COLS`; the two are maintained independently.
 *
 * Two widths by language (reason as in `POSITION_OUTER_COLS`). Measured
 * natural cell width: Chinese "修改 / 追单 / 撤单" 108, longest "停止追单" 130
 * → track 120 (cell 132); English "Amend / Chase / Cancel" 140, longest "Stop
 * chasing" 172 → track 162 (cell 174). English was previously 130, and the
 * "Stop chasing" state got squeezed onto two lines.
 */
const ACTIVE_ORDER_ACTION_TRACK = currentLang() === 'zh' ? 120 : 162;
const ACTIVE_ORDER_OUTER_COLS =
  currentLang() === 'zh' ? 'grid-cols-[1fr_120px]' : 'grid-cols-[1fr_162px]';

/**
 * Actual width of the actions column = the track above + the 12px offset by
 * `-mr-3`, see `ScrollXHints`
 */
const ACTIVE_ORDER_ACTION_W = ACTIVE_ORDER_ACTION_TRACK + 12;

/**
 * Order time: to the second, like fmtTime in the option orders table — the
 * order of cancels and replacements must be distinguishable
 */
function fmtOrderTime(ts: number): string {
  if (!ts) return '—';
  return fmtDateSecond(ts);
}

/**
 * Display rule for numeric columns in the open orders table (order price /
 * qty / value / the two TP/SL columns): **at most 4 decimals, no trailing
 * zeros** — if the decimals are all 0 print only the integer (18,363, not
 * 18,363.0), and 2,543.2100 prints as 2,543.21.
 *
 * A deliberate divergence from `lib/price-format`'s "decimals by tickSize,
 * padded with trailing zeros", effective only in this table: that rule
 * serves "aligned decimal points in a price column, magnitude readable at a
 * glance", while this table scrolls horizontally and each cell carries its
 * own unit and small second line, so padded zeros only widen already crowded
 * cells. The other tables (positions, conditional orders, history) are
 * unchanged.
 *
 * 4 is **a cap, not a fixed count**, with escape hatches on both ends:
 * ① fewer — prices still follow tickSize first (printing BTC with a 0.1 tick
 *    to 2 decimals would be a fake digit);
 * ② more — low-priced coins have ticks below 1e-4 (DOGE on demo trading goes
 *    to 7 decimals), and a flat cut at 4 would print 0.0000123 as 0, which
 *    isn't a bit less precision, it erases the number. So when truncation
 *    yields zero but the value isn't zero, fall back to the decimals the value
 *    itself needs (see truncCell).
 */
const CELL_MAX_DP = 4;

/**
 * Truncate to dp decimals; if that yields 0 while the value is non-zero,
 * re-truncate at fallbackDp decimals.
 * Returns the decimals actually used, for the caller's
 * `maximumFractionDigits` (setting no minimum means "no trailing zeros").
 */
function truncCell(
  n: number,
  dp: number,
  fallbackDp: number,
): { value: number; dp: number } {
  const cut = truncTo(n, dp);
  if (cut !== 0 || n === 0) return { value: cut, dp };
  const wide = Math.max(dp, fallbackDp);
  return { value: truncTo(n, wide), dp: wide };
}

/**
 * The "（保本线）" tag after a fixed stop whose line is the breakeven floor,
 * with its ⓘ (#1536). The cell's own price keeps the table's trimmed format;
 * the two prices in the ⓘ are a sentence and pad to the tick (`fmtPrice`),
 * the same strings the editor prints — the table form once showed "yours
 * 1,800" against the editor's "1,800.00"
 */
function FloorTag({
  leg,
  tick,
  className,
}: {
  leg: Parameters<typeof fixedLegFloorTip>[0];
  tick: string | undefined;
  className?: string;
}) {
  const tip = fixedLegFloorTip(leg, (v) => fmtPrice(v, tick));
  if (!tip) return null;
  return (
    <span
      className={cn(
        'ml-1 inline-flex items-center gap-0.5 text-muted-foreground',
        className,
      )}
    >
      {fixedLegFloorSuffix(leg)}
      <InfoTip text={tip} />
    </span>
  );
}

/**
 * In-table price: min(4, tickSize decimals), no trailing zeros
 */
function fmtCellPrice(
  v: string | number | undefined,
  tick: string | undefined,
): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const tickDp = priceDecimals(n, tick);
  const { value, dp } = truncCell(n, Math.min(CELL_MAX_DP, tickDp), tickDp);
  return value.toLocaleString('en-US', { maximumFractionDigits: dp });
}

/**
 * In-table qty: 4 decimals, no trailing zeros.
 *
 * Not via `fmtSize` (which gives 1/3/4 decimals by magnitude): that magnitude
 * ladder would print 1,234.5678 as 1,234.5, while the number in this column
 * is the value the user typed when ordering, and dropping two digits makes it
 * not match. The fallback goes to 8 decimals (coin-margined contracts' minimum
 * order size can reach the 1e-8 range).
 */
function fmtCellSize(v: string | number | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const { value, dp } = truncCell(n, CELL_MAX_DP, 8);
  return value.toLocaleString('en-US', { maximumFractionDigits: dp });
}

/**
 * Order/fill value = price × qty, in USDT (the perp default quote currency,
 * see parsePerpSymbol)
 */
function fmtOrderValue(price: string | undefined, qty: string): string {
  const n = Number(price) * Number(qty);
  if (!Number.isFinite(n) || !(Number(price) > 0)) return '—';
  return fmtCellSize(n);
}

/**
 * The "—" placeholder gets no unit; only real values do (same as withUnit in
 * the option orders table)
 */
function withUnit(v: string, unit: string): string {
  return v === '—' ? v : `${v} ${unit}`;
}

/**
 * The "保证金" (Margin) cell on small-screen cards (shared by the open
 * orders' limit|market and plan order tabs; the trailing·tracking tab still
 * shows "只减仓" (Reduce-only), for reasons given there).
 *
 * This cell used to read "只减仓 是 / —" (Reduce-only yes / —), but **the
 * direction tag in the label row already answers that**: a reduce-only order
 * shows there as "平多 / 平空" (close long / close short) (see tradeDirection
 * in lib/order-subtabs). Printing the same thing twice on a 375px card
 * crowds out the number users actually want — **how much money this order
 * ties up**. The wide-screen tables still have a separate "只减仓"
 * (Reduce-only) column; only small screens change here.
 *
 * Definition = order value ÷ leverage, **excluding fees**, an estimate rather
 * than the exchange's figure, so that sentence hangs on the label (tappable
 * on touch, see hint.tsx). Three cases honestly stay "—" rather than
 * inventing a number:
 * - reduce-only: closing orders tie up no new margin, and writing 0 would
 *   read as "computed to be 0";
 * - leverage unreadable (Bitget's in-flight plan orders don't read back
 *   direction and leverage, and the ledger can't fill them in either);
 * - price absent (market orders without an average fill price yet): the
 *   notional value itself can't be computed.
 */
function MarginField({
  price,
  quantity,
  leverage,
  reduceOnly,
  quote,
  align,
  span,
}: {
  /**
   * The price for computing notional value: order price for limit orders,
   * execution price for plan orders (trigger price for market execution)
   */
  price: string | undefined;
  quantity: string | undefined;
  leverage: number | undefined;
  reduceOnly: boolean | undefined;
  quote: string;
  align?: 'start' | 'end';
  span?: 2;
}) {
  const margin = orderMarginEstimate({ price, quantity, leverage, reduceOnly });
  const value =
    margin === undefined ? '—' : withUnit(fmtCellSize(margin), quote);
  const hint = reduceOnly
    ? t('perp-reduce-only-closing-order-does-not')
    : value === '—'
      ? t('perp-orders-leverage-price-unavailable-so-margin')
      : t('perp-estimated-order-value-leverage-fees-not');
  return (
    <CardField
      label={<Hint text={hint}>{t('perp-margin')}</Hint>}
      value={value}
      tone={value === '—' ? 'text-faint' : undefined}
      align={align}
      span={span}
    />
  );
}

/**
 * Exchange order id: abbreviated as first 3…last 3 (same as `OrderIdCopy` in
 * the option orders table), underlined + hover tooltip with the full id, and
 * a copy button beside it. When the order hasn't reached the exchange yet
 * (`hasExchangeId` false) `orderId` is an empty string — nothing to
 * abbreviate or copy, so it shows "—" as is, without tooltip/copy.
 */
function OrderIdCopy({ orderId }: { orderId: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  if (!orderId) return <span className='text-[10px] text-faint'>—</span>;

  const short =
    orderId.length > 9
      ? `${orderId.slice(0, 3)}...${orderId.slice(-3)}`
      : orderId;
  return (
    <span className='inline-flex items-center gap-1 text-[10px] text-faint'>
      <Hint
        text={orderId}
        className='underline decoration-dotted underline-offset-2'
      >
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
 * Combined display of TP/SL trigger prices or order prices, both legs in one
 * column (same composition as `止盈 {tp} / 止损 {sl}` in `PlanOrderRow`).
 *
 * Three states: no `perpTpsl` at all (not declared) → the whole cell "—";
 * declared but missing a leg → that leg "—"; in the order-price cell, the leg
 * exists but `orderPrice` is absent (market execution after trigger, see the
 * `perpTpslLeg.orderPrice` comment) → that leg "市价" (Market). "Not
 * declared" and "declared but this side not set" aren't mixed into anything
 * other than the same "—", since they mean different things to users, but
 * this is just a table column; the finer states are still handled by the
 * row's `OrderTpslNote`.
 */
function tpslPairText(
  legs: ActivityOrder['perpTpsl'],
  field: 'triggerPrice' | 'orderPrice',
  tick: string | undefined,
): string {
  if (!legs?.length) return '—';
  const val = (leg: 'takeProfit' | 'stopLoss') => {
    const l = legs.find((x) => x.leg === leg);
    if (!l) return '—';
    const v = l[field];
    if (!v) return field === 'orderPrice' ? t('order-market') : '—';
    return fmtCellPrice(v, tick);
  };
  return t('perp-tp-tp-sl-sl', {
    tp: val('takeProfit'),
    sl: val('stopLoss'),
  });
}

/**
 * Cell for the two TP/SL columns: **always shows a pair of values** (`—/—`),
 * TP on the left in the up color, SL on the right in the down color — color
 * is the only clue to which leg is which. The header already says
 * "止盈/止损" (TP/SL); repeating "止盈 X / 止损 Y" in the cell would only get
 * truncated at this width into an unreadable half-sentence.
 *
 * When not declared it no longer collapses to a single "—": that hides that
 * this column is **a pair** of values, and that "neither side is set". The
 * full text is still in the title (`tpslPairText`), visible on hover.
 */
function TpslPairCell({
  legs,
  field,
  tick,
  title,
}: {
  legs: ActivityOrder['perpTpsl'];
  field: 'triggerPrice' | 'orderPrice';
  tick: string | undefined;
  /**
   * Full text (`tpslPairText`). The column whose cell also holds the amend
   * icon passes it here rather than on the outer element
   */
  title?: string;
}) {
  const val = (leg: 'takeProfit' | 'stopLoss') => {
    const l = legs?.find((x) => x.leg === leg);
    if (!l) return '—';
    const v = l[field];
    if (!v) return field === 'orderPrice' ? t('order-market') : '—';
    return fmtCellPrice(v, tick);
  };
  return (
    <Hint className='min-w-0 truncate' text={title}>
      <span className='text-up'>{val('takeProfit')}</span>
      <span className='text-faint'>/</span>
      <span className='text-down'>{val('stopLoss')}</span>
    </Hint>
  );
}

/**
 * Amend icon next to the value (one each in the open orders table's
 * "委托价" (Order price), "委托数量" (Order qty) and "止盈止损" (TP/SL)
 * columns).
 *
 * Why another entry next to the value: this table has 10 columns and needs
 * horizontal scrolling to fit (see `ACTIVE_ORDER_CONTENT_COLS`), while the
 * actions column sticks to the viewport's right edge — when users scroll to
 * the middle columns to check price/qty, the amend button is visible but half
 * a table away from the value being changed. The icon fires **the same**
 * callback as the same-named actions-column button and opens the same
 * dialog; it's not a second implementation.
 *
 * Only on limit orders (market orders can't be amended, same check as the
 * actions column); while the order isn't confirmed at the exchange it's
 * disabled with a reason, like the actions column, so it can't open a dialog
 * that can't amend anything.
 */
function AmendIconButton({
  onAmend,
  actionable,
  unconfirmed,
  label,
}: {
  onAmend: () => void;
  actionable: boolean;
  unconfirmed: string | undefined;
  /**
   * Hint text and accessible name: "修改" (Amend) for the price/qty columns;
   * the TP/SL column opens a different dialog
   */
  label: string;
}) {
  const button = (
    <button
      type='button'
      onClick={onAmend}
      disabled={!actionable}
      aria-label={label}
      /* tap-area: the icon itself is only 12px, and taps on phones mostly land
         beside it. There's nothing else clickable within 44px in these two
         columns, so spreading it steals no one's clicks */
      className='tap-area shrink-0 text-faint hover:text-primary disabled:opacity-40'
    >
      {/* 12px: this is the secondary entry next to the value (the primary is
          the "修改" (Amend) button in the actions column), smaller than the
          cell's number so it doesn't upstage it; the hit area is unaffected,
          stretched to 44px by tap-area */}
      <Pencil className='size-3' />
    </button>
  );

  /**
   * Hints always use the shadcn tooltip, not native `title` (reasons in
   * hint.tsx: `title` is mouse-only, and on phones this icon would have no text
   * explanation beyond a pencil).
   *
   * The disabled state yields to "why it can't be tapped": one trigger can
   * hold only one tooltip, and "修改" (Amend) is pointless then — the button
   * can't be opened at all. DisabledHint uses the same tooltip.
   */
  if (unconfirmed) {
    return <DisabledHint text={unconfirmed}>{button}</DisabledHint>;
  }
  /* tapToOpen={false}: this tap means "open the amend dialog", not "see the
     hint". On touch both would happen together — the dialog covers the screen
     with the hint still hanging over it, needing another tap to dismiss (see
     @hoko/ui tooltip.tsx). The disabled branch is unaffected: a tap there does
     nothing, and the hint is the only thing to say */
  return (
    <Tooltip tapToOpen={false}>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Open order row. Split from the history row (`OrderRow`) into two
 * components rather than sharing one with "a few optional columns", because
 * the extra columns in-flight rows have over history rows (time / leverage
 * badge / value / two TP/SL columns / status) nearly double it, and cramming
 * them into one component makes both harder to read.
 *
 * Cards on small screens, an 11-column horizontally scrolling table on wide
 * screens (like the other rows in this file). This row used to be a table on
 * small screens too — on the grounds that "11 columns can't make a card" —
 * and the actual result was a 1580px-wide table on phones with the cancel
 * button three screens away. Cards hold only the cells users actually look at
 * on phones (order price / qty / filled / reduce-only / attached TP/SL),
 * leaving derivable numbers like value to wide screens; card skeleton in
 * OrderCard.
 */
function ActiveOrderRow({
  order,
  exchange,
  simulated,
  tick,
  leverage,
  marginMode,
  onAmend,
  onTpsl,
}: {
  order: ActivityOrder;
  exchange: ExchangeId;
  simulated: boolean | undefined;
  tick: string | undefined;
  /**
   * See `matchOrderPosition`: the account's current leverage/margin mode on
   * this contract, a fallback guess
   */
  leverage?: number;
  marginMode?: 'cross' | 'isolated';
  onAmend: () => void;
  /**
   * "止盈止损" (TP/SL): amend the attached protection declared with this order
   * (the 4c dialog)
   */
  onTpsl: () => void;
}) {
  const { base, quote } = parsePerpSymbol(order.ref.symbol);
  // Linked with the candlestick chart (#951): hovering this row → that order
  // line on the chart lights up; hovering the line on the chart → this row
  // lights up
  const chartLit = useOrderHover(
    (h) => h.source === 'chart' && h.ids.includes(order.orderId),
  );
  const setHover = useOrderHover((h) => h.set);
  const clearHover = useOrderHover((h) => h.clear);
  const cancel = useCancelPerpOrder();
  const chase = useChasePerpOrder();
  const stopChase = useStopChasePerpOrder();
  // Cancel confirmation: ModalSheet + summary, the overlay doesn't close on
  // tap, same shape as the panel's other action dialogs
  const [confirming, setConfirming] = useState(false);
  /**
   * With the "撤单" (Cancel) confirmation turned off in settings (#1039), cancel
   * directly: same mutation, just no dialog
   */
  const confirmCancel = useNeedsConfirm('cancel-order');
  const onCancel = () =>
    confirmCancel
      ? setConfirming(true)
      : submitPerpCancel(cancel, exchange, order);
  /**
   * Chase confirmation. Chasing **immediately reprices** to the top of the
   * book and has engine keep following the book — an order far from market,
   * meant to "wait for a pullback", instantly becomes first in the queue; not
   * something to mis-tap. Stopping a chase needs no confirmation: it just
   * leaves the order where it is, with no financial consequence.
   */
  const [chaseConfirming, setChaseConfirming] = useState(false);
  const chaseReq = {
    // Exchange and account come from this row (the panel spans exchanges and
    // accounts), not the order exchange / account selected on the page
    exchange,
    accountId: order.accountId,
    symbol: order.ref.symbol,
    orderId: order.orderId,
  };
  const buy = order.side === 'buy';
  const sideCell = directionCell(tradeDirection(order.side, order.reduceOnly));
  const name = displaySymbol(order.ref.symbol);
  /** Trade note (#1984): written on this order's layer */
  const noteTarget = { kind: 'order' as const, orderId: order.localOrderId };
  const notes = order.note ? [order.note] : undefined;
  const noteSubtitle = `${name} ${t('order-perp')}`;
  /**
   * What the note is about, shown above the editor. Market orders have no
   * order price yet: the value uses the avg fill price (same basis as the
   * card's margin cell)
   */
  const noteFacts = [
    {
      label: t('trade-note-fact-order-price'),
      value: order.price
        ? withUnit(fmtCellPrice(order.price, tick), quote)
        : t('order-market'),
    },
    {
      label: t('trade-note-fact-order-qty'),
      value: withUnit(fmtCellSize(order.quantity), base),
    },
    {
      label: t('trade-note-fact-order-value'),
      value: withUnit(
        fmtOrderValue(order.price ?? order.avgFillPrice, order.quantity),
        quote,
      ),
    },
  ];
  const note = useTradeNoteAddAction(
    noteTarget,
    notes,
    noteSubtitle,
    noteFacts,
  );
  /**
   * Before the order reaches the exchange (order timed out, left pending
   * locally) there's no exchange id, which the cancel/amend endpoints take as
   * a param. Disabled then, rather than calling with an empty string — that
   * would cancel a nonexistent order while the real one may be resting. The
   * title explains why it can't be tapped.
   */
  const actionable = order.hasExchangeId;
  const unconfirmed = actionable
    ? undefined
    : t('perp-orders-state-exchange-unconfirmed-please-try');
  const isLimit = order.type === 'limit';
  /**
   * Advanced limit mechanism badge (Post Only / IOC / FOK); empty for plain
   * limit orders and history rows
   */
  const tifBadge = perpTifBadge(order.timeInForce);
  /**
   * The small-screen card's bottom row (at most three, see
   * `CardActionItems`). **Secondary first, primary last**: overflow moves the
   * leading ones into "⋯", so amend and cancel always stay outside.
   *
   * - limit + not reduce-only = chase/TP-SL/amend/cancel, four →
   *   "[⋯][修改][撤单]" ([⋯][Amend][Cancel]);
   * - limit + reduce-only = chase/amend/cancel, three → three side by side, no
   *   menu needed;
   * - market = cancel only (no order price to chase, and no protection
   *   attached to it).
   *
   * While chasing it becomes "停止追单" (Stop chasing), for the same reason
   * as the wide-screen actions column.
   */
  const cardActions: CardAction[] = [
    ...(note.addAction ? [note.addAction] : []),
    ...(isLimit
      ? [
          {
            key: 'chase',
            label: order.chasing
              ? stopChase.isPending
                ? t('perp-stopping')
                : t('perp-stop-chasing')
              : t('perp-chase'),
            disabled: chase.isPending || stopChase.isPending,
            onSelect: () =>
              order.chasing
                ? stopChase.mutate(chaseReq)
                : setChaseConfirming(true),
          },
          ...(order.reduceOnly
            ? []
            : [{ key: 'tpsl', label: t('tpsl-tp-sl'), onSelect: onTpsl }]),
          { key: 'amend', label: t('option-amend'), onSelect: onAmend },
        ]
      : []),
    {
      key: 'cancel',
      label: t('order-cancel-order-action'),
      disabled: cancel.isPending,
      onSelect: onCancel,
    },
  ];

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover only highlights the matching order line on the candlestick chart (#951), a purely visual cue carrying no action; the row's actions remain their own buttons
    <div
      onMouseEnter={() => setHover([order.orderId], 'table')}
      onMouseLeave={() => clearHover('table')}
      className={cn(
        'border-border/60 border-b transition-colors last:border-0',
        chartLit && 'bg-primary/10',
      )}
    >
      {/* Small screens: card (skeleton in OrderCard). The four cells are the
          exchange app's four; attached TP/SL adds two cells only when legs
          exist (trigger price / order price as pairs), and undeclared orders
          don't print two rows of "—/—" */}
      <OrderCard
        name={
          <>
            <SymbolName
              name={name}
              pick={{ exchange, symbol: order.ref.symbol }}
            />
            <TradeNoteEntry
              opensEditor
              notes={notes}
              target={noteTarget}
              subtitle={noteSubtitle}
              facts={noteFacts}
              className='ml-2'
            />
          </>
        }
        meta={fmtOrderTime(order.exchangeCreatedTs ?? order.createdTs)}
        chips={
          <>
            <DirectionChip dir={tradeDirection(order.side, order.reduceOnly)} />
            <CardChip tone='accent'>
              {isLimit ? t('order-limit') : t('order-market')}
            </CardChip>
            <MarginModeChip marginMode={marginMode} />
            <LeverageChip leverage={leverage} />
            <ExchangeTag
              exchange={exchange}
              simulated={simulated}
              className={CHIP_SIZE}
            />
            {order.chasing ? (
              <CardChip
                tone='accent'
                hint={t('perp-order-price-following-top-book-automatically')}
              >
                {t('perp-chasing')}
              </CardChip>
            ) : null}
            {/* Advanced limit mechanism. Right after the "限价" (Limit) tag —
                it qualifies the one before it */}
            {tifBadge ? <CardChip tone='accent'>{tifBadge}</CardChip> : null}
            {/* TTL remaining. As a chip rather than CardFields: it's an
                attribute marker of this order (like "限价" (Limit) and
                "追单中" (Chasing)), not an alignable number.
                The hint hangs on CardChip's hint — touch has no hover, see
                hint.tsx */}
            {order.ttlMinutes ? (
              <CardChip hint={ttlHintText(order.ttlMinutes)}>
                <TtlRemaining
                  createdTs={order.createdTs}
                  ttlMinutes={order.ttlMinutes}
                />
              </CardChip>
            ) : null}
            {/* The two warning tags, platform monitoring / protection not
                placed: the same as in the wide-screen instrument column */}
            <OrderTpslNote
              legs={order.perpTpsl}
              tick={tick}
              showValues={false}
              chipClassName={CHIP_SIZE}
            />
          </>
        }
        actions={<CardActionItems actions={cardActions} hint={unconfirmed} />}
      >
        <CardFields>
          <CardField
            label={t('tpsl-order-price')}
            value={
              order.price ? fmtCellPrice(order.price, tick) : t('order-market')
            }
          />
          <CardField
            label={t('perp-order-size-base', { base })}
            value={fmtCellSize(order.quantity)}
            align='end'
          />
          <CardField
            label={t('perp-filled-size-base', { base })}
            value={fmtCellSize(order.filledQuantity)}
          />
          {/* Market orders have no order price yet: use the average fill price
              as the notional value basis (same definition as the "市价"
              (Market) main value in the cell above and the fill line of
              history rows) */}
          <MarginField
            price={order.price ?? order.avgFillPrice}
            quantity={order.quantity}
            leverage={leverage}
            reduceOnly={order.reduceOnly}
            quote={quote}
            align='end'
          />
          {order.perpTpsl?.length ? (
            <>
              <CardField
                label={t('perp-tp-sl-trigger-price')}
                value={
                  <TpslPairCell
                    legs={order.perpTpsl}
                    field='triggerPrice'
                    tick={tick}
                  />
                }
              />
              <CardField
                label={t('perp-tp-sl-order-price')}
                value={
                  <TpslPairCell
                    legs={order.perpTpsl}
                    field='orderPrice'
                    tick={tick}
                  />
                }
                align='end'
              />
            </>
          ) : null}
        </CardFields>
      </OrderCard>

      {/* Wide screens: table row. The outer grid cuts only two tracks: content
          + actions column, with `group` on this level — the two sub-areas
          each respond to the same hover without overlapping, see the note on
          ACTIVE_ORDER_OUTER_COLS */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid',
          ACTIVE_ORDER_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            ACTIVE_ORDER_CONTENT_COLS,
          )}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            {/* Reduce-only used to be a tag after the contract name; now it has
                its own column, so it isn't repeated here — the instrument
                column is already two lines (contract name/leverage/protection
                badges + source exchange/mode), the most crowded cell in the
                table. TP/SL prices aren't printed here either (they have
                dedicated columns, see showValues of OrderTpslNote) */}
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>
                <SymbolName
                  name={name}
                  pick={{ exchange, symbol: order.ref.symbol }}
                />
              </span>
              <TradeNoteEntry
                opensEditor
                notes={notes}
                target={noteTarget}
                subtitle={noteSubtitle}
                facts={noteFacts}
                addable
                className='ml-1.5'
              />
              <LeverageText leverage={leverage} buy={buy} />
              <OrderTpslNote
                legs={order.perpTpsl}
                tick={tick}
                showValues={false}
              />
            </span>
            <span className='flex min-w-0 items-center gap-1.5'>
              <ExchangeTag
                exchange={exchange}
                simulated={simulated}
                className=''
              />
              <MarginModeBadge marginMode={marginMode} />
            </span>
          </span>
          <span className='text-[11px] text-muted-foreground'>
            {/* Prefer the real exchange-side order time (obtained by
                reconciliation read-back); before reconciliation fall back to
                the local persist time — the two are different time sources
                and differ by some network/processing latency, see the
                activityOrder.exchangeCreatedTs comment */}
            {fmtOrderTime(order.exchangeCreatedTs ?? order.createdTs)}
          </span>
          {/* Open long / open short / close long / close short (same
              definition as the three trigger-order tabs, see directionCell);
              the "只减仓" (Reduce-only) column stays — it's the order's raw
              attribute, and the direction column is its interpretation */}
          <span className={sideCell.className}>{sideCell.label}</span>
          {/* Order type + TTL remaining. A second line rather than a new
              column: this table already has 11 columns + actions (see
              ACTIVE_ORDER_CONTENT_COLS), and another column would only lengthen
              horizontal scrolling. Shaped like "追单中" (Chasing) in the cell to
              the right. */}
          <span className='flex flex-col items-start gap-0.5 text-muted-foreground'>
            <span>
              {order.type === 'limit' ? t('order-limit') : t('order-market')}
            </span>
            {/* The advanced limit and TTL tags share one line (flex-wrap): this
                column is only 0.75fr, one line each would raise the whole
                table's row height, and often only one of them appears */}
            {tifBadge || order.ttlMinutes ? (
              <span className='flex flex-wrap items-center gap-1'>
                {tifBadge ? (
                  <Hint
                    className='whitespace-nowrap rounded bg-primary/12 px-1 font-sans text-[10px] text-primary'
                    text={t('perp-advanced-limit-time-force-v0', {
                      v0: tifBadge,
                    })}
                  >
                    {tifBadge}
                  </Hint>
                ) : null}
                {order.ttlMinutes ? (
                  <Hint
                    className='whitespace-nowrap rounded bg-secondary px-1 font-sans text-[10px]'
                    text={ttlHintText(order.ttlMinutes)}
                  >
                    <TtlRemaining
                      createdTs={order.createdTs}
                      ttlMinutes={order.ttlMinutes}
                    />
                  </Hint>
                ) : null}
              </span>
            ) : null}
          </span>
          <span className='flex flex-col items-start gap-0.5'>
            <span className='flex items-center gap-1.5'>
              <span>
                {order.price
                  ? fmtCellPrice(order.price, tick)
                  : t('order-market')}
              </span>
              {order.type === 'limit' ? (
                <AmendIconButton
                  onAmend={onAmend}
                  actionable={actionable}
                  unconfirmed={unconfirmed}
                  label={t('perp-edit-order-price')}
                />
              ) : null}
            </span>
            {/* While chasing, engine reprices the order following the book, so
                it's printed right by the price — users watching this cell see
                the price move by itself and need to know who's moving it. On
                the line below the price rather than the same line: this column
                is only 110px, and side by side with the price it would be
                squeezed into three characters stacked vertically */}
            {order.chasing ? (
              <Hint
                className='whitespace-nowrap rounded bg-primary/15 px-1 font-sans text-[10px] text-primary'
                text={t('perp-order-price-following-top-book-automatically')}
              >
                {t('perp-chasing')}
              </Hint>
            ) : null}
          </span>
          {/* Filled qty on top, order qty below (same order as the header), but
              **font size follows the number, not the line**: order qty is
              still this cell's main value (normal size), filled qty is small
              gray text. So this cell is "small text on top, main value below",
              consistent with "成交价值 | 委托价值" (Filled value | Order value)
              to the right.
              The pencil follows the **order qty** line, not the cell's first
              line: order qty is the only editable thing in this cell, and a
              pencil beside filled qty would point at the wrong thing — filled
              qty can't be changed. */}
          <span>
            <span className='text-[10px] text-faint'>
              {fmtCellSize(order.filledQuantity)} {base}
            </span>
            <span className='flex items-center gap-1.5'>
              <span>
                {fmtCellSize(order.quantity)} {base}
              </span>
              {order.type === 'limit' ? (
                <AmendIconButton
                  onAmend={onAmend}
                  actionable={actionable}
                  unconfirmed={unconfirmed}
                  label={t('perp-edit-order-size')}
                />
              ) : null}
            </span>
          </span>
          {/* Same as the cell to the left: filled value on top, order value
              below, small text for the top line */}
          <span>
            <span className='text-[10px] text-faint'>
              {withUnit(
                fmtOrderValue(order.avgFillPrice, order.filledQuantity),
                'USDT',
              )}
            </span>
            <br />
            {withUnit(fmtOrderValue(order.price, order.quantity), 'USDT')}
          </span>
          <span className='flex items-center gap-1.5'>
            {/* The full text hangs on the **value**, not the whole cell (title
                passed into TpslPairCell): on the whole cell, resting the mouse
                on the amend icon beside it would bring it out too, stacking
                with the icon's own tooltip */}
            <TpslPairCell
              legs={order.perpTpsl}
              field='triggerPrice'
              tick={tick}
              title={tpslPairText(order.perpTpsl, 'triggerPrice', tick)}
            />
            {order.type === 'limit' && !order.reduceOnly ? (
              <AmendIconButton
                onAmend={onTpsl}
                actionable={actionable}
                unconfirmed={unconfirmed}
                label={t('tpsl-edit-tp-sl')}
              />
            ) : null}
          </span>
          <span className='flex items-center gap-1.5'>
            {/* title goes down to the value, not the whole cell, for the same
                reason as the previous column */}
            <TpslPairCell
              legs={order.perpTpsl}
              field='orderPrice'
              tick={tick}
              title={tpslPairText(order.perpTpsl, 'orderPrice', tick)}
            />
            {/* One in each TP/SL column: two entries into the same dialog
                (trigger price and order price are in one form), so users go in
                from whichever column they're on */}
            {order.type === 'limit' && !order.reduceOnly ? (
              <AmendIconButton
                onAmend={onTpsl}
                actionable={actionable}
                unconfirmed={unconfirmed}
                label={t('tpsl-edit-tp-sl')}
              />
            ) : null}
          </span>
          {/* "否" (No) must be printed too rather than left blank: this column
              answers "can this order flip into a new position", and a blank
              cell reads as "no such field" rather than "not reduce-only".
              "是" (Yes) is emphasized and "否" (No) faint — scanning the
              column, only the former should stand out */}
          <span className={order.reduceOnly ? 'text-foreground' : 'text-faint'}>
            {order.reduceOnly ? t('order-yes') : t('order-no')}
          </span>
          <span>
            <span className='font-sans text-muted-foreground'>
              {PERP_ORDER_STATUS_TEXT[order.status] ?? order.status}
            </span>
            <br />
            <OrderIdCopy orderId={order.orderId} />
          </span>
        </div>
        {/* Pinned to the scroll viewport's right edge: this table has many
            columns and needs horizontal scrolling to fit (see the note on
            ACTIVE_ORDER_CONTENT_COLS), but cancel/amend are the only actions
            on this table with real financial consequences; scrolled to the
            middle columns the action buttons would be out of sight, and users
            would either swipe back or give up — neither should be the norm.
            `bg-card` covers the columns sliding behind; `-mr-3 pr-3` offsets
            the row's own right padding so the stuck buttons still sit at the
            original right-padding position rather than hugging the viewport
            edge. `group-hover:bg-row-hover` is a **solid color** (translucency
            would override bg-card and the columns sliding behind would show
            through), and being independent of the content area on the left
            with no shared parent background, two translucent layers don't
            stack darker either (see the note on ACTIVE_ORDER_OUTER_COLS). */}
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-2.5 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {/* The actions column has no "止盈止损" (TP/SL): that order's
              protection is amended via the pencil next to the values in the two
              TP/SL columns (see AmendIconButton), the entry right beside the
              value being changed; the actions column keeps only "修改"
              (Amend) (price/qty) and "撤单" (Cancel), the two truly
              order-level actions.
              The legs' status didn't disappear with this button: "交易所没登记"
              (not registered at the exchange) = missing protection is still
              marked red by OrderTpslNote in the instrument column (where it
              belongs — visible at a glance on entering the table, without
              scrolling to the actions column). */}
          {order.type === 'limit' ? (
            <DisabledHint text={unconfirmed}>
              <button
                type='button'
                onClick={onAmend}
                disabled={!actionable}
                className='text-primary hover:brightness-110 disabled:opacity-40'
              >
                {t('option-amend')}
              </button>
            </DisabledHint>
          ) : null}
          {/* Chasing only makes sense for limit orders (market orders have no
              order price to chase). While chasing it becomes "停止追单" (Stop
              chasing) — not two buttons: tapping "追单" (Chase) again on an
              order being chased does nothing but re-set the flag */}
          {order.type === 'limit' ? (
            <DisabledHint text={unconfirmed}>
              <button
                type='button'
                disabled={chase.isPending || stopChase.isPending || !actionable}
                onClick={() =>
                  order.chasing
                    ? stopChase.mutate(chaseReq)
                    : setChaseConfirming(true)
                }
                className='text-primary hover:brightness-110 disabled:opacity-40'
              >
                {order.chasing
                  ? stopChase.isPending
                    ? t('perp-stopping')
                    : t('perp-stop-chasing')
                  : t('perp-chase')}
              </button>
            </DisabledHint>
          ) : null}
          <DisabledHint text={unconfirmed}>
            <button
              type='button'
              disabled={cancel.isPending || !actionable}
              onClick={onCancel}
              className='text-destructive hover:brightness-110 disabled:opacity-40'
            >
              {t('order-cancel-order-action')}
            </button>
          </DisabledHint>
        </span>
      </div>

      {/* Chase confirmation: the title and body are finalized product copy;
          check the requirements before changing them */}
      {note.dialog}
      {chaseConfirming && (
        <ModalSheet
          onClose={() => {
            // Can't close while the request is in flight, so users don't think
            // it was canceled (same as cancel)
            if (!chase.isPending) setChaseConfirming(false);
          }}
          closable={!chase.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('perp-confirm-chase')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('perp-chase-order-book-price-once-confirmed')}
            </div>
            <ConfirmDetail
              rows={cancelDetailRows(order, exchange, simulated, base, tick)}
            />
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setChaseConfirming(false)}
                disabled={chase.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('order-cancel')}
              </button>
              <button
                type='button'
                disabled={chase.isPending}
                onClick={() => {
                  chase.mutate(chaseReq, {
                    onSuccess: () => setChaseConfirming(false),
                  });
                }}
                className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {chase.isPending
                  ? t('perp-chasing-ellipsis')
                  : t('perp-chase-order')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}

      {/* Small screens always use ModalSheet (bottom Sheet), the same shape as
          the panel's other action dialogs */}
      {confirming && (
        <CancelOrderConfirmDialog
          order={order}
          exchange={exchange}
          simulated={simulated}
          base={base}
          tick={tick}
          cancel={cancel}
          onClose={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

/**
 * Cancel confirmation. Shared by the order table's "撤单" (Cancel) and the ×
 * on an order line on the candlestick chart (#942): both need confirmation
 * and go through the same cancel path. `cancel` is held by the caller — the
 * order table row uses it to disable other buttons.
 */
export function CancelOrderConfirmDialog({
  order,
  exchange,
  simulated,
  base,
  tick,
  cancel,
  onClose,
  onSubmitted,
  onFailed,
}: {
  order: ActivityOrder;
  exchange: ExchangeId;
  simulated: boolean | undefined;
  base: string;
  tick: string | undefined;
  cancel: ReturnType<typeof useCancelPerpOrder>;
  onClose: () => void;
  /**
   * The cancel request was sent: the chart line shows "撤单中" (Canceling)
   * accordingly
   */
  onSubmitted?: () => void;
  /**
   * Cancel failed: the chart line goes back to idle accordingly. The failure
   * message still comes from the mutation's toast
   */
  onFailed?: () => void;
}) {
  return (
    <ModalSheet
      onClose={() => {
        // Can't close while the cancel request is in flight, so users don't
        // think it was canceled
        if (!cancel.isPending) onClose();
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
        <ConfirmDetail
          rows={cancelDetailRows(order, exchange, simulated, base, tick)}
        />
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={cancel.isPending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-keep-order')}
          </button>
          <button
            type='button'
            disabled={cancel.isPending}
            onClick={() => {
              onSubmitted?.();
              submitPerpCancel(cancel, exchange, order, {
                onSuccess: onClose,
                onError: () => onFailed?.(),
              });
            }}
            className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
          >
            {cancel.isPending ? t('order-canceling') : t('order-cancel-order')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}

/**
 * The submission core for canceling an order: both "撤单" (Cancel) in the
 * confirm dialog and the confirmation-free direct cancel (#1039) go through
 * here; skipping confirmation only drops that screen, it's not another
 * submission path.
 *
 * `mutateAsync`, not `mutate(vars, callbacks)`: one `useCancelPerpOrder` is
 * shared by every line on the chart, and react-query hands a second `mutate`
 * call the observer, silently dropping the first call's callbacks — two quick
 * × presses left the first (rejected) line on "撤单中" (Canceling) for 20s
 * (2026-10-21 review). A promise keeps each call's own handlers
 */
export function submitPerpCancel(
  cancel: ReturnType<typeof useCancelPerpOrder>,
  exchange: ExchangeId,
  order: Pick<ActivityOrder, 'accountId' | 'ref' | 'orderId'>,
  cb: { onSuccess?: () => void; onError?: () => void } = {},
): void {
  void cancel
    .mutateAsync({
      // The exchange comes from this row (the panel spans exchanges), not the
      // order exchange selected on the page
      exchange,
      accountId: order.accountId,
      symbol: order.ref.symbol,
      orderId: order.orderId,
    })
    // The reject notice is the mutation's own toast
    .then(
      () => cb.onSuccess?.(),
      () => cb.onError?.(),
    );
}

/**
 * Summary rows of the cancel confirm dialog; on partial fill an "已成交"
 * (Filled) row is added — only the unfilled part is canceled
 */
function cancelDetailRows(
  o: ActivityOrder,
  exchange: ExchangeId,
  simulated: boolean | undefined,
  base: string,
  tick: string | undefined,
): [string, string][] {
  const rows: [string, string][] = [
    [t('order-contract'), displaySymbol(o.ref.symbol)],
    [
      t('perp-exchange'),
      `${exchangeName(exchange)}${tradeEnvSuffix(simulated)}`,
    ],
    [
      t('order-side'),
      `${o.side === 'buy' ? t('order-buy') : t('order-sell')} · ${
        o.type === 'limit' ? t('order-limit') : t('order-market')
      }${o.reduceOnly ? t('perp-reduce-only') : ''}`,
    ],
    [
      t('order-order-price'),
      o.price ? fmtPrice(o.price, tick) : t('order-market'),
    ],
    [t('perp-order-size-col'), `${fmtSize(o.quantity)} ${base}`],
  ];
  if (Number(o.filledQuantity) > 0) {
    rows.push([t('perp-filled-done'), `${fmtSize(o.filledQuantity)} ${base}`]);
  }
  return rows;
}

const FILL_COLS = 'md:grid-cols-[2fr_0.7fr_1fr_1fr_1fr_1.3fr]';

/**
 * History fill row. A fill is a done deal with no actions; the last column
 * gives the time
 */
function FillRow({
  fill: f,
  exchange,
  simulated,
  tick,
}: {
  fill: ActivityFill;
  exchange: ExchangeId;
  simulated: boolean | undefined;
  tick: string | undefined;
}) {
  const { base } = parsePerpSymbol(f.ref.symbol);
  const buy = f.side === 'buy';
  const name = displaySymbol(f.ref.symbol);
  // Fees are uniformly "expense is positive" (normalized in the adapter
  // layer); a negative value is a fee kickback, and the sign is kept on
  // display
  const fee = `${fmtSize(f.fee)} ${f.feeCurrency}`;
  const when = fmtDateSecond(f.ts);

  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card */}
      <div className='flex flex-col gap-2.5 p-3 md:hidden'>
        <div className='flex items-baseline justify-between'>
          <span className='flex items-baseline gap-1.5'>
            <span className='font-mono font-semibold text-[13px]'>
              <SymbolName name={name} />
              <ExchangeTag exchange={exchange} simulated={simulated} />
              <ExternalFillTag source={f.source} />
              <ExecKindTag kind={f.kind} />
            </span>
            <span className={cn('text-[10px]', buy ? 'text-up' : 'text-down')}>
              {buy ? t('order-buy') : t('order-sell')} ·{' '}
              {f.liquidity === 'maker' ? 'Maker' : 'Taker'}
            </span>
          </span>
          <span className='font-mono text-[13px]'>
            {fmtPrice(f.price, tick)}
          </span>
        </div>
        <div className='grid grid-cols-2 gap-2'>
          <Cell
            label={t('perp-size-base', { base })}
            value={fmtSize(f.quantity)}
          />
          <Cell label={t('order-fee')} value={fee} />
        </div>
        <span className='text-[11px] text-faint'>{when}</span>
      </div>

      {/* Wide screens: table row */}
      <div
        className={cn(
          'hidden items-center gap-2 px-3 py-2.5 font-mono text-xs hover:bg-secondary/40 md:grid',
          FILL_COLS,
        )}
      >
        <span className='flex min-w-0 flex-col gap-0.5'>
          <span className='truncate font-semibold'>
            <SymbolName name={name} />
            <ExternalFillTag source={f.source} />
            <ExecKindTag kind={f.kind} />
          </span>
          <ExchangeTag
            exchange={exchange}
            simulated={simulated}
            className='self-start'
          />
        </span>
        <span className={cn('text-right', buy ? 'text-up' : 'text-down')}>
          {buy ? t('order-buy') : t('order-sell')}
        </span>
        <span className='text-right'>{fmtPrice(f.price, tick)}</span>
        <span className='text-right'>
          {fmtSize(f.quantity)}
          <span className='ml-1 text-faint'>{base}</span>
        </span>
        <span className='text-right text-muted-foreground'>{fee}</span>
        <span className='text-right text-[11px] text-faint'>{when}</span>
      </div>
    </div>
  );
}

/**
 * The "计划委托" (Plan orders) sub-tab's **own** set of columns (the other
 * two tabs each have their own: TP/SL in TPSL_COLS, trailing/tracking in
 * TRAIL_COLS).
 *
 * Why not one set for all three: this tab's extra "委托价值" (Order value)
 * and "止盈/止损触发价" (TP/SL trigger price) columns have no counterpart in
 * the other two — a stop-loss leg is itself the stop-loss, and giving it a
 * "TP/SL trigger price" column writes the same number twice. With one shared
 * header, any column one tab can't fill leaves the whole table propped up by
 * "—" placeholders.
 *
 * Fixed column widths + horizontal scrolling (same trade-off as the open
 * orders table's ACTIVE_ORDER_CONTENT_COLS): nine columns at normal viewport
 * width only fit by truncating prices, and a truncated price is more
 * dangerous than none.
 */
const PLAN_ORDER_COLS =
  'md:grid-cols-[1.7fr_1.15fr_0.7fr_1.45fr_1fr_1.05fr_1.05fr_1.25fr_0.95fr]';

/**
 * Outer grid: content area + actions column stuck to the right edge, same
 * reason as ACTIVE_ORDER_OUTER_COLS. Used by the plan order / trailing
 * tables (the TP/SL one has its own `TPSL_OUTER_COLS`), with two widths by
 * language (reason as in `POSITION_OUTER_COLS`): these two tables' action
 * cells hold only "修改 / 撤销" (Amend / Cancel), 75 in Chinese and 99 in
 * English. The Chinese track 110 (cell 122) matches the TP/SL table; English
 * stays 130 (cell 142).
 */
const PLAN_ORDER_ACTION_TRACK = currentLang() === 'zh' ? 110 : 130;
const PLAN_ORDER_OUTER_COLS =
  currentLang() === 'zh'
    ? 'md:grid-cols-[1fr_110px]'
    : 'md:grid-cols-[1fr_130px]';

/**
 * Actual width of the actions column = the track above + the 12px offset by
 * `-mr-3`, see `ScrollXHints`
 */
const PLAN_ORDER_ACTION_W = PLAN_ORDER_ACTION_TRACK + 12;

/**
 * Outer grid of the "止盈止损" (TP/SL) sub-tab. Split from the plan order one
 * because only this table's exchange-side legs replace "撤销" (Cancel) with
 * "不可单独撤销" (Cannot be canceled alone) (with a hint, `ExchangeTpslRow`):
 * measured cell width in Chinese 120 → track 110 (cell 122, same as above);
 * English "Amend / Cannot be canceled alone" 193 → track 184 (cell 196).
 * Widening the other two just for it would leave nearly 100px blank on their
 * left in English.
 */
const TPSL_ACTION_TRACK = currentLang() === 'zh' ? 110 : 184;
const TPSL_OUTER_COLS =
  currentLang() === 'zh'
    ? 'md:grid-cols-[1fr_110px]'
    : 'md:grid-cols-[1fr_184px]';
const TPSL_ACTION_W = TPSL_ACTION_TRACK + 12;

/**
 * Only applies at md and up: small screens use cards and shouldn't get a
 * scrollbar from the table width (same as POSITION_MIN_W)
 */
const PLAN_ORDER_MIN_W = 'md:min-w-[1240px]';

/**
 * **Yet another** set of columns for the "止盈止损" (TP/SL) sub-tab (the other
 * two tabs: PLAN_COLS / PLAN_ORDER_COLS).
 *
 * Why not follow the two above: here one row = **one protection order**, and
 * one order can carry two legs (OKX's oco and Bitget's preset tpsl rows are
 * both one order with two legs, see `PositionTpslLeg.orderId`), so the
 * "触发条件 / 委托价格 / 委托价值" (Trigger condition / Order price / Order
 * value) cells are all **two lines, one per leg**; conversely this tab can't
 * answer single-value columns like "触发后委托价" (post-trigger order price).
 * A shared header could only leave every tab propped up by "—" placeholders.
 *
 * Nine columns likewise don't fit normal viewport width; horizontal scrolling
 * (trade-off word-for-word as in PLAN_ORDER_COLS).
 */
const TPSL_COLS =
  'md:grid-cols-[1.45fr_1.05fr_0.6fr_0.95fr_1.95fr_1.05fr_0.85fr_0.9fr_0.9fr]';

/**
 * Only applies at md and up: small screens use cards (same as
 * PLAN_ORDER_MIN_W)
 */
const TPSL_MIN_W = 'md:min-w-[1440px]';

/**
 * **Yet another** set of columns for the "移动/追踪委托" (Trailing/tracking
 * orders) sub-tab (the other two: PLAN_ORDER_COLS / TPSL_COLS).
 *
 * This tab used to share the same seven columns with "计划委托" (Plan
 * orders) (instrument / order direction / trigger type / trigger price /
 * post-trigger order price / qty / actions), at the cost of squeezing a
 * trailing leg's three most important things into the single "trigger price"
 * cell: the pullback distance, the activation price, and the extreme reached
 * after activation with the trigger line derived from it — three sentences in
 * one cell, truncated even on wide screens. Split apart, each gets a column:
 * - **Trail distance**: the pullback distance the user set (percentage or
 *   absolute, one of the two, see conditionalTrailing)
 * - **Trigger price**: the activation price (that's a trailing leg's
 *   `trigger.price`) — tracking starts only once this line is reached
 * - **TP/SL**: the line actually being watched right now (the pullback line
 *   computed from the extreme after activation, or the breakeven line lifted
 *   by the breakeven ratchet, whichever protects more), editable with the
 *   pencil
 * The first two columns are **user-set params**, the third is **engine's
 * current state**; mixed in one cell you can't tell which is which — which is
 * how it was mixed before the rework.
 *
 * Ten columns likewise don't fit normal viewport width; horizontal scrolling
 * (trade-off word-for-word as in PLAN_ORDER_COLS).
 */
const TRAIL_COLS =
  'md:grid-cols-[1.5fr_1.1fr_0.6fr_0.85fr_0.95fr_1.5fr_0.9fr_0.6fr_1.3fr_0.8fr]';

/**
 * Only applies at md and up: small screens use cards (same as
 * PLAN_ORDER_MIN_W)
 */
const TRAIL_MIN_W = 'md:min-w-[1420px]';

/**
 * Shell shared by the three trigger-order sub-tabs: wraps each sub-tab in a
 * horizontal scroll container with a minimum width (plan orders / TP/SL nine
 * columns each, trailing ten, each with its own minimum width), rendering the
 * rest as is.
 *
 * The header must be **in the same scroll container as the rows**, otherwise
 * headers and columns misalign when scrolling horizontally — the only reason
 * it's one shell layer rather than a scrollbar on each.
 */
function TriggerTableShell({
  sub,
  empty,
  children,
}: {
  sub: OrderSubTab;
  /**
   * This tab has no rows at all: hide the horizontal scroll arrows, see empty
   * in ScrollXHints
   */
  empty: boolean;
  children: ReactNode;
}) {
  if (sub === 'plain') return <>{children}</>;
  return (
    <ScrollXHints
      actionWidth={sub === 'tpsl' ? TPSL_ACTION_W : PLAN_ORDER_ACTION_W}
      empty={empty}
    >
      <div
        className={
          sub === 'plan'
            ? PLAN_ORDER_MIN_W
            : sub === 'tpsl'
              ? TPSL_MIN_W
              : TRAIL_MIN_W
        }
      >
        {children}
      </div>
    </ScrollXHints>
  );
}

/**
 * Platform-side conditional order kind → leg type. `entry` / `timed_close`
 * aren't protection legs (perps don't produce these two yet either, see
 * platformOrderSubTab); absent means "this row is neither TP nor SL".
 */
function legOf(
  kind: ConditionalOrderView['kind'],
): 'takeProfit' | 'stopLoss' | undefined {
  return kind === 'tp' ? 'takeProfit' : kind === 'sl' ? 'stopLoss' : undefined;
}

/**
 * Short names and colors for TP/SL (one set for the whole table: TP in the up
 * color, SL in the down color).
 *
 * English uses `TP` / `SL` rather than full words (the two dedicated entries
 * `perp-leg-tp` / `perp-leg-sl`): these are printed **on every line** of the
 * "触发条件" (Trigger condition), "委托价格" (Order price) and "委托价值"
 * (Order value) cells, and the single word `Take-profit` eats nearly half the
 * cell width, truncating the price instead — the headers and sub-tabs already
 * say TP/SL, so lines needn't spell it out. The Chinese side stays
 * "止盈/止损" (two characters each anyway).
 */
function legShort(leg: 'takeProfit' | 'stopLoss'): string {
  return leg === 'takeProfit' ? t('perp-leg-tp') : t('perp-leg-sl');
}
function legColor(leg: 'takeProfit' | 'stopLoss'): string {
  return leg === 'takeProfit' ? 'text-up' : 'text-down';
}

/**
 * The "委托价格" (Order price) cell for platform-side conditional orders: what
 * price to order at after triggering (`spec.execution` passed through, see
 * conditionalOrderView.execution).
 *
 * Absent is **not** "市价" (Market) but "unreadable" (existing rows from
 * before this column shipped), printed as "—": staged/trailing legs are
 * indeed always market, but single-level legs follow the template's
 * market/limit semantics, and printing market across the board would decide
 * for that leg. Limit legs carry the price offset — it determines where the
 * post-trigger order rests; without printing it, the fill price users see
 * won't match the trigger price.
 *
 * Shared by the "止盈止损" (TP/SL) and "移动/追踪委托" (Trailing/tracking)
 * tabs (this column means the same thing in both).
 */
function condExecutionNode(
  execution: ConditionalOrderView['execution'],
  /**
   * Quote unit, which the absolute-offset track's cell must show (see below)
   */
  quote: string,
): ReactNode {
  if (!execution) return <span className='text-faint'>—</span>;
  if (execution.type === 'market')
    return <span className='text-muted-foreground'>{t('order-market')}</span>;
  /*
    The two offset tracks have different units, and **both must be shown**:
    "最大滑点 3%" (offset 3%) and "最大滑点 9.5" (offset 9.5) appear side by side in
    this column, and without a unit the latter reads as 9.5% (three orders of
    magnitude off on BTC). Same reason this tab's "数量" (Qty) cell shows the
    quote unit — without units, two kinds of numbers look like one.
  */
  const offset =
    execution.limitOffsetPct !== undefined
      ? t('perp-max-slippage-v0', { v0: execution.limitOffsetPct })
      : execution.limitOffsetAbs !== undefined
        ? t('perp-max-slippage-v0-v1', {
            v0: execution.limitOffsetAbs,
            v1: quote,
          })
        : undefined;
  return (
    <span className='text-muted-foreground'>
      {t('order-limit')}
      {offset ? <span className='ml-1 text-faint'>({offset})</span> : null}
    </span>
  );
}

/**
 * The three per-leg cells in the "止盈止损" (TP/SL) tab (trigger condition /
 * order price / order value).
 *
 * The three cells' line order comes from the same legs array, so scanning one
 * line across matches up the three numbers — the only clear arrangement after
 * merging two legs into one row (before merging they were two full rows).
 */
function TpslLegCell({
  lines,
  tint = false,
}: {
  lines: {
    key: string;
    leg?: 'takeProfit' | 'stopLoss';
    value: ReactNode;
    /**
     * This line has no value (when the whole cell has none it collapses to a
     * single "—", see below)
     */
    empty?: boolean;
  }[];
  /**
   * Values are colored by leg too (TP up color, SL down color). On for the
   * trigger condition and order price cells: a line there is
   * "止盈 ≥ 1.3952(最新)" (TP ≥ 1.3952(last)), and leg name and value in the
   * same color read as one sentence; off for the order value cell — that's an
   * amount, not a leg's stance.
   */
  tint?: boolean;
}) {
  if (lines.length === 0) return <span className='text-faint'>—</span>;
  // When no leg can answer, don't print three lines of dashes: that's not
  // three facts but one "unreadable"
  if (lines.every((l) => l.empty)) return <span className='text-faint'>—</span>;
  return (
    <span className='flex min-w-0 flex-col gap-0.5 leading-tight'>
      {lines.map((l) => (
        <span
          key={l.key}
          className='flex min-w-0 items-baseline gap-1 whitespace-nowrap'
        >
          {l.leg ? (
            <span className={cn('shrink-0 text-[10px]', legColor(l.leg))}>
              {legShort(l.leg)}
            </span>
          ) : null}
          <span
            className={cn(
              'min-w-0 truncate',
              tint && l.leg ? legColor(l.leg) : undefined,
            )}
          >
            {l.value}
          </span>
        </span>
      ))}
    </span>
  );
}

/**
 * One line in the "触发条件" (Trigger condition) cell: `≥ 1.3952(最新)` (the
 * leg name is printed before it by TpslLegCell, so the line reads
 * "止盈 ≥ 1.3952(最新)" (TP ≥ 1.3952(last))).
 *
 * Value and trigger price type share their definition with the trigger price
 * column of the "计划委托" (Plan orders) tab, plus one comparison sign — a row
 * here may hold two legs in opposite directions, and with just two numbers
 * users would have to work out "which is up, which is down". **No quote
 * currency**: this cell is two lines per leg and must also fit the comparison
 * sign and trigger source, and the quote currency is already stated in the
 * contract name by the header (the exchanges' own tables don't print it
 * either).
 */
function triggerConditionNode(
  up: boolean | undefined,
  price: string | undefined,
  tick: string | undefined,
  source: string,
): ReactNode {
  if (!price) return <span className='text-faint'>—</span>;
  return (
    <>
      {up === undefined ? null : (
        <span className='mr-1 text-muted-foreground'>{up ? '≥' : '≤'}</span>
      )}
      {fmtCellPrice(price, tick)}
      {/* Empty trigger source = the caller doesn't have this dimension (e.g.
          the attribution summary of plan order platform legs, where the
          ledger's intent snapshot only carries price and direction). Printing
          an empty pair of parentheses is worse than printing nothing */}
      {source ? (
        <span className='text-muted-foreground'>({source})</span>
      ) : null}
    </>
  );
}

/**
 * The "委托类型" (Order type) cell: the top line states coverage (whole
 * position / partial position), the bottom line which kind of order it is.
 *
 * Coverage describes **how this order is expressed**, not a comparison with
 * the current position size: exchanges record "whole-position TP/SL" as "no
 * qty, closes the entire position at trigger time", so such an order still
 * covers the whole position after adds/reductions; one with a fixed qty
 * always closes just that much. Converting both into a percentage of the
 * current position size would turn into a false report after the next add.
 */
function TpslScopeCell({
  whole,
  kind,
}: {
  /**
   * Absent = coverage can't be determined (e.g. neither direction nor qty was
   * read back); the top line says "—"
   */
  whole: boolean | undefined;
  kind: string;
}) {
  return (
    <span className='flex min-w-0 flex-col gap-0.5 leading-tight'>
      <span className='truncate'>
        {/* English uses the short name (same reason as legShort: this column
            is only a ninth of the width, and `Partial position` would be cut
            to `Partial posit…`) */}
        {whole === undefined
          ? '—'
          : whole
            ? t('perp-coverage-whole')
            : t('perp-coverage-partial')}
      </span>
      <span className='truncate text-[10px] text-muted-foreground'>{kind}</span>
    </span>
  );
}

/**
 * Short name of the trigger price source: the parenthetical after the trigger
 * price and unit (`722 USDT (指数)`)
 */
function triggerSourceShort(source: PerpPlanOrder['triggerSource']): string {
  return source === 'mark'
    ? t('perp-mark')
    : source === 'index'
      ? t('perp-index')
      : t('perp-last');
}

/**
 * Long-name version (the small-screen card line uses full words); same table
 * as the short names, don't write them separately
 */
function triggerSourceLabel(source: PerpPlanOrder['triggerSource']): string {
  return source === 'mark'
    ? t('order-mark-price')
    : source === 'index'
      ? t('perp-index-price')
      : t('perp-last-price');
}

/**
 * Trigger source names for **platform-monitored legs**. Consolidated in one
 * place rather than a chain of ternaries at each render site — which is
 * exactly what happened when the third source was enabled: two sites listed
 * only last / mark, index fell into the fallback branch, and the table
 * printed the raw enum `≥87,523.31(index)`.
 *
 * If it isn't one of the three perp sources, print "—", **without
 * `perpLegTriggerSource`'s mark fallback**: that fallback exists for
 * submission/acks (which need a valid value); using it for display would
 * print a source engine can't compute at all as "标记价" (Mark price) — that
 * leg would never trigger while the panel looks perfectly fine, the very
 * failure shape this PR set out to eliminate, reproduced elsewhere.
 */
function legSourceNames(l: { trigger?: { source?: string } | undefined }): {
  label: string;
  short: string;
} {
  const src = l.trigger?.source as ConditionalTriggerSource | undefined;
  if (!isPerpTriggerSource(src)) return { label: '—', short: '—' };
  return { label: triggerSourceLabel(src), short: triggerSourceShort(src) };
}

/**
 * Which price a plan order's "委托价值" (Order value) uses: order price for
 * limit execution, trigger price for market execution.
 *
 * The market case is an **approximation** (the trigger price is the expected
 * fill area, same definition as where the order panel estimates margin from
 * the trigger price), but better than a blank cell — users are asking "how
 * much money will this order tie up", and this number has the right
 * magnitude.
 */
function planOrderValueBasis(o: PerpPlanOrder): string {
  return o.execution === 'limit' && o.price ? o.price : o.triggerPrice;
}

/**
 * The trigger-order tables' "方向" (Direction) column: open long / open short
 * / close long / close short (criteria in tradeDirection in
 * lib/order-subtabs). Color follows **buy/sell**, not open/close: open long
 * and close short are both buys and go green, the same colors as the "交易方向"
 * (Trade direction) column in the order panel and the limit|market table.
 */
function directionCell(dir: TradeDirection | undefined): {
  label: string;
  className: string;
  /**
   * Background tone for the small-screen card label row (CardChip), same
   * up/down determination as className
   */
  tone: ChipTone;
} {
  switch (dir) {
    case 'openLong':
      return { label: t('perp-open-long'), className: 'text-up', tone: 'up' };
    case 'openShort':
      return {
        label: t('perp-open-short'),
        className: 'text-down',
        tone: 'down',
      };
    case 'closeLong':
      return {
        label: t('perp-close-long'),
        className: 'text-down',
        tone: 'down',
      };
    case 'closeShort':
      return { label: t('perp-close-short'), className: 'text-up', tone: 'up' };
    case 'buy':
      return { label: t('order-buy'), className: 'text-up', tone: 'up' };
    case 'sell':
      return { label: t('order-sell'), className: 'text-down', tone: 'down' };
    default:
      // Direction may be absent: Bitget's plan order endpoint doesn't read back
      // side, and when the local ledger doesn't have the order either (placed
      // elsewhere) show "—" honestly rather than inventing a direction
      return { label: '—', className: 'text-faint', tone: 'neutral' };
  }
}

/**
 * Canceling a plan order also cancels its attached platform protection that
 * hasn't taken effect yet (plan §7)
 */
const PLAN_CANCEL_TAKES_TPSL = t('perp-attached-tp-sl-not-yet-effect');
/**
 * Plan orders with platform-carried protection can't be amended for now
 * (server `plan_amend_with_platform_tpsl`; the re-anchoring in plan §4.2
 * isn't implemented). The reason is stated on the button, rather than letting
 * users fill the dialog and then hit a rejection.
 */
const PLAN_AMEND_BLOCKED_BY_PLATFORM_TPSL = t(
  'perp-orders-hoko-side-tp-sl-cannot',
);

function PlanOrderRow({
  order: o,
  exchange,
  simulated,
  tick,
}: {
  /**
   * Carries its owning account (#830): cancel / amend are sent with this row's
   * account
   */
  order: PerpPlanOrder & {
    accountId: string;
    /**
     * The ledger row its trade note is written on (#1984); absent = no
     * note entry (the snapshot row couldn't be tied to a ledger row)
     */
    planRequestId?: string | undefined;
    note?: TradeNoteRecord | undefined;
  };
  exchange: ExchangeId;
  simulated: boolean | undefined;
  /**
   * As above: trigger and execution price decimals follow the contract's
   * tickSize
   */
  tick: string | undefined;
}) {
  const { base, quote } = parsePerpSymbol(o.symbol);
  const cancel = useCancelPerpPlanOrder();
  const ttl = planTtl(o);
  const [amending, setAmending] = useState(false);
  /**
   * The pencil in the "止盈/止损触发价" (TP/SL trigger price) column: amends
   * the attached protection, not this order's own price
   */
  const [tpslEditing, setTpslEditing] = useState(false);
  // Open long / open short / close long / close short ("—" when absent, see
  // directionCell). Reduce-only is already folded into "平多 / 平空" (close
  // long / close short), so the row no longer gets a separate "只减仓"
  // (Reduce-only) tag
  const dir = tradeDirection(o.side, o.reduceOnly);
  const { label: sideLabel, className: sideColor } = directionCell(dir);
  /**
   * Coloring direction for leverage. When `side` is absent, **leave undefined
   * rather than treating it as sell**: in-flight plan orders in Bitget net mode
   * don't read back direction, and rows the ledger can't fill in either must
   * stay empty (see LeverageText).
   */
  const buy = o.side === undefined ? undefined : o.side === 'buy';
  const name = displaySymbol(o.symbol);
  /** Trade note (#1984): written on the plan order's ledger row */
  const noteTarget = o.planRequestId
    ? { kind: 'plan' as const, planRequestId: o.planRequestId }
    : undefined;
  const notes = o.note ? [o.note] : undefined;
  const noteSubtitle = `${name} ${t('order-perp')}`;
  /** What the note is about, shown above the editor */
  const noteFacts = [
    {
      label: t('trade-note-fact-trigger-price'),
      value: withUnit(fmtCellPrice(o.triggerPrice, tick), quote),
    },
    {
      label: t('trade-note-fact-order-price'),
      value:
        o.execution === 'market'
          ? t('order-market')
          : withUnit(fmtCellPrice(o.price ?? '0', tick), quote),
    },
    {
      label: t('trade-note-fact-order-qty'),
      value: withUnit(fmtCellSize(o.quantity), base),
    },
    {
      label: t('trade-note-fact-order-value'),
      value: withUnit(fmtOrderValue(planOrderValueBasis(o), o.quantity), quote),
    },
  ];
  const note = useTradeNoteAddAction(
    noteTarget,
    notes,
    noteSubtitle,
    noteFacts,
  );
  const tpslNote =
    o.tpTriggerPrice || o.slTriggerPrice
      ? t('perp-tp-tp-sl-sl', {
          tp: o.tpTriggerPrice ? fmtPrice(o.tpTriggerPrice, tick) : '—',
          sl: o.slTriggerPrice ? fmtPrice(o.slTriggerPrice, tick) : '—',
        })
      : undefined;
  /**
   * Legs declared but not readable at the exchange. Same shape and reason as
   * the red marking on "当前委托" (Open orders) rows, only the criterion
   * differs: there it's registered from the one read-back after ordering;
   * here it's the per-sync difference "declared list vs exchange in-flight
   * list" (see PerpPlanOrder.tpslMissing in schemas).
   *
   * Its own tag rather than merged into tpslNote: that small text is neutral
   * info, while this is an alert the user should handle now — mixed together
   * it would be skimmed past as routine.
   */
  const missingHint = o.tpslMissing?.length
    ? t('perp-v0-requested-when-order-placed-but-does', {
        v0: o.tpslMissing
          .map((l) =>
            l === 'takeProfit' ? t('perp-take-profit') : t('perp-stop-loss'),
          )
          .join(joinSep()),
      })
    : undefined;
  const missingLabel =
    o.tpslMissing?.length === 2
      ? t('perp-protection-not-placed')
      : t('perp-some-protection-not-placed');
  const missingTag = missingHint ? (
    <Hint
      className='ml-1.5 rounded-sm bg-destructive/15 px-1 py-px font-normal text-[10px] text-destructive'
      text={missingHint}
    >
      {missingLabel}
    </Hint>
  ) : null;
  /** Card version of the same alert (label-row size) */
  const missingChip = missingHint ? (
    <CardChip tone='danger' hint={missingHint}>
      {missingLabel}
    </CardChip>
  ) : null;
  /**
   * **The platform-carried copy** (plan §7): present only with
   * `carrier='platform'`, values from the declaration frozen at order time
   * (see `PerpPlanOrder.tpsl` in schemas).
   *
   * Why not the same data source as native: platform legs aren't resting on
   * the exchange at all, so the two fields `tpTriggerPrice` /
   * `slTriggerPrice`, **read back from the exchange**, are always empty for
   * them. Conversely the native side should trust the exchange's reading (the
   * user may have changed it in the app), so the server deliberately sends
   * this local snapshot only for platform.
   */
  const platformLegs =
    o.tpsl?.carrier === 'platform' ? o.tpsl.attached : undefined;
  const platformTps = platformLegs?.filter((l) => l.leg === 'takeProfit') ?? [];
  const platformSl = platformLegs?.find((l) => l.leg === 'stopLoss');
  /**
   * "修改" (Amend) is gated by carrier: with platform legs present the server
   * would reject the amend, so the button explains in place and is disabled
   */
  const amendBlocked = platformLegs
    ? PLAN_AMEND_BLOCKED_BY_PLATFORM_TPSL
    : undefined;
  const cancelBtn = (
    <>
      {/* Amend comes before cancel: this row may well be the position's
          stop-loss, and "change the price" is a more common and safer intent
          than "remove it", so the destructive one goes last */}
      <DisabledHint text={amendBlocked}>
        <button
          type='button'
          disabled={cancel.isPending || amendBlocked !== undefined}
          onClick={() => setAmending(true)}
          className='text-primary hover:brightness-110 disabled:opacity-40'
        >
          {t('option-amend')}
        </button>
      </DisabledHint>
      {/*
       * Plan §7: canceling a plan order also takes its attached TP/SL that
       * **hasn't taken effect yet** (the server's cancel cascade, see
       * cancelPlanPlatformLegs). This path has no confirm dialog (canceling an
       * untriggered plan order leaves no naked position, so it shouldn't cost
       * an extra click), so the sentence hangs on the button — users see it
       * by moving the cursor over, rather than discovering after canceling
       * that those rows in the "止盈止损" (TP/SL) tab are gone too.
       */}
      <ActionHint text={platformLegs ? PLAN_CANCEL_TAKES_TPSL : undefined}>
        <button
          type='button'
          disabled={cancel.isPending}
          onClick={() =>
            cancel.mutate({
              exchange,
              accountId: o.accountId,
              symbol: o.symbol,
              planOrderId: o.planOrderId,
            })
          }
          className='text-destructive hover:brightness-110 disabled:opacity-40'
        >
          {t('positions-cancel')}
        </button>
      </ActionHint>
    </>
  );
  // The exchange marked this order paused: it's still in the in-flight list
  // but won't trigger right now. It must be marked explicitly — mixed in with
  // normal rows, users would think this protection leg is in effect (see
  // PerpPlanOrder.paused in schemas)
  const pausedHint = t('perp-exchange-has-paused-trigger-order-so');
  /**
   * The "止盈/止损触发价" (TP/SL trigger price) column: always printed as a
   * pair (`—/—`), TP on the left in the up color, SL on the right in the down
   * color — same definition as TpslPairCell in the open orders table; the
   * header already says which is which, so the cell doesn't repeat the
   * "止盈 X / 止损 Y" (TP X / SL Y) half-sentence.
   */
  const hasAttachedTpsl =
    o.tpTriggerPrice !== undefined ||
    o.slTriggerPrice !== undefined ||
    (platformLegs?.length ?? 0) > 0;
  /**
   * Staged TP has multiple levels; this cell prints only the first level +
   * the level count. Printing all wouldn't fit on one line, and this column's
   * job is "is there one, roughly where" — per-level details are in the
   * "止盈止损" (TP/SL) tab, one level per row.
   */
  const tpText = platformLegs
    ? platformTps.length
      ? fmtCellPrice(platformTps[0]?.triggerPrice ?? '0', tick) +
        (platformTps.length > 1
          ? t('perp-n-steps', { n: platformTps.length })
          : '')
      : '—'
    : o.tpTriggerPrice
      ? fmtCellPrice(o.tpTriggerPrice, tick)
      : '—';
  const slText = platformLegs
    ? platformSl
      ? fmtCellPrice(platformSl.triggerPrice, tick)
      : '—'
    : o.slTriggerPrice
      ? fmtCellPrice(o.slTriggerPrice, tick)
      : '—';
  const tpslPair = (
    <span className='min-w-0 truncate'>
      {/* The full text hangs only on the pair of values: the carrier badge is
          itself a Hint, and wrapping it in would make button-in-button */}
      <Hint text={tpslNote}>
        <span className='text-up'>{tpText}</span>
        <span className='text-faint'>/</span>
        <span className='text-down'>{slText}</span>
      </Hint>
      {/* Carrier badge: users must be able to tell where this cell's two
          numbers come from and who's watching them. Same shape as the
          platform-leg badge in the "止盈止损" (TP/SL) tab */}
      {platformLegs ? (
        <Hint
          className='ml-1.5 rounded-sm bg-secondary px-1 py-px font-normal text-[10px] text-muted-foreground'
          text={t('perp-tp-sl-carried-hoko-placed-only')}
        >
          {t('perp-hoko')}
        </Hint>
      ) : null}
    </span>
  );
  /**
   * "—" doesn't mean "no protection" (see planTpslUnreadable in schemas). On
   * Bitget this cell can't be read back: officially, UTA plan orders don't yet
   * support managing TP/SL via API, while users can set it in the app.
   * Without this note, users seeing a blank would think the order is naked
   * and attach another set of protection — two stop-losses stacked on one
   * position is exactly the pitfall this repo has hit again and again.
   *
   * The hint hangs **on the pair of values itself** (dashed underline +
   * hover), with no extra corner badge: this column is narrow, another badge
   * would push the value out of the cell, and the user's eye is already on the
   * "—".
   * Wrapped only when truly empty: with values read there's nothing to say.
   */
  const tpslUnreadable = planTpslUnreadable(exchange) && !hasAttachedTpsl;
  const tpslCell = tpslUnreadable ? (
    <Hint
      className='min-w-0 underline decoration-warning/70 decoration-dotted underline-offset-2'
      text={t('perp-bitget-does-not-yet-support-managing')}
    >
      {tpslPair}
    </Hint>
  ) : (
    tpslPair
  );

  /**
   * The pencil shows per **exchange**, not per whether this row has legs: a
   * `—/—` order can also get protection attached (naming a leg it doesn't
   * have yet adds it, see AmendPlanTpslDialog). It used to show only with
   * legs, leaving "add an SL to a plan order that carries only a TP" with no
   * path in the UI.
   *
   * The criterion lives in schemas' `canAmendPlanAttachedTpsl` (web depends
   * only on @hoko/schemas): Bitget plan orders can neither carry nor amend
   * attached protection, and in an **accept-then-drop** way — give it a
   * pencil and users would see success after amending while nothing happens
   * on the exchange.
   */
  const tpslAmendIcon = platformLegs ? (
    /**
     * **The platform-carried copy doesn't use this pencil** (carrier routing
     * per plan §7).
     *
     * This pencil opens `AmendPlanTpslDialog`, which amends the exchange-side
     * **native attachment** — and its "naming a leg this order doesn't have
     * yet adds it" semantics would **attach another native set** on a plan
     * order whose protection Hoko already carries. One order with two
     * carriers, each closing once after triggering, is exactly what the
     * carrier mutual-exclusion invariant guards against (the server also has
     * `tpsl_carrier_mismatch` as a backstop; this keeps users from getting
     * that far).
     *
     * Platform legs are repriced in the "止盈止损" (TP/SL) tab (where one row
     * is a whole group of legs, every level included). It doesn't jump there
     * directly because this row doesn't have the legs' ids — the order ack
     * froze the execution spec, not row ids.
     */
    <Hint
      className='ml-1 font-normal text-[10px] text-faint underline decoration-dotted underline-offset-2'
      text={t('perp-tp-sl-carried-hoko-edited-tp')}
    >
      {t('perp-edit')}
    </Hint>
  ) : canAmendPlanAttachedTpsl(exchange) ? (
    <AmendIconButton
      onAmend={() => setTpslEditing(true)}
      actionable
      unconfirmed={undefined}
      label={hasAttachedTpsl ? t('tpsl-edit-tp-sl') : t('perp-add-tp-sl')}
    />
  ) : null;
  /**
   * "订单状态" (Order status): a plan order has only the in-flight state (the
   * list only shows in-flight orders anyway); the only fork is the exchange
   * marking it paused — which must be stated explicitly, since mixed in with
   * normal rows users would think this protection is in effect (same reason
   * as pausedTag; of the two wide-screen spots only the status column
   * remains).
   */
  const statusCell = o.paused ? (
    <Hint className='block text-warning' text={pausedHint}>
      {t('misc-paused')}
    </Hint>
  ) : (
    <span className='text-muted-foreground'>{t('perp-waiting')}</span>
  );

  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card (skeleton in OrderCard) */}
      <OrderCard
        name={
          <>
            <SymbolName name={name} pick={{ exchange, symbol: o.symbol }} />
            <TradeNoteEntry
              opensEditor
              notes={notes}
              target={noteTarget}
              subtitle={noteSubtitle}
              facts={noteFacts}
              className='ml-2'
            />
          </>
        }
        meta={fmtOrderTime(o.createdTs ?? 0)}
        chips={
          <>
            <CardChip tone='accent'>{t('order-trigger-order')}</CardChip>
            <DirectionChip dir={dir} />
            {/* Add a reduce-only tag only when open/close is unclear
                (reduceOnly has a value but side is absent) */}
            {o.reduceOnly && dir === undefined ? (
              <CardChip>{t('order-reduce-only')}</CardChip>
            ) : null}
            <MarginModeChip marginMode={o.marginMode} />
            <LeverageChip leverage={o.leverage} />
            <ExchangeTag
              exchange={exchange}
              simulated={simulated}
              className={CHIP_SIZE}
            />
            {ttl ? (
              <CardChip hint={ttlHintText(ttl.ttlMinutes)}>
                <TtlRemaining {...ttl} />
              </CardChip>
            ) : null}
            {o.paused ? (
              <CardChip tone='warning' hint={pausedHint}>
                {t('misc-paused')}
              </CardChip>
            ) : null}
            {missingChip}
          </>
        }
        actions={
          <>
            {/* Secondary, so first (three at most: amend / cancel + this) */}
            {note.addAction ? (
              <CardButton onClick={note.addAction.onSelect}>
                {note.addAction.label}
              </CardButton>
            ) : null}
            <CardButton
              onClick={() => setAmending(true)}
              disabled={cancel.isPending}
              hint={amendBlocked}
            >
              {t('option-amend')}
            </CardButton>
            <CardButton
              onClick={() =>
                cancel.mutate({
                  exchange,
                  accountId: o.accountId,
                  symbol: o.symbol,
                  planOrderId: o.planOrderId,
                })
              }
              disabled={cancel.isPending}
              hint={platformLegs ? PLAN_CANCEL_TAKES_TPSL : undefined}
            >
              {t('positions-cancel')}
            </CardButton>
          </>
        }
      >
        <CardFields>
          <CardField
            label={t('perp-trigger-price')}
            value={
              <>
                {triggerSourceShort(o.triggerSource)}{' '}
                {fmtCellPrice(o.triggerPrice, tick)}
              </>
            }
          />
          <CardField
            label={t('perp-order-price-after-trigger')}
            value={
              o.execution === 'market'
                ? t('order-market')
                : fmtCellPrice(o.price ?? '0', tick)
            }
            align='end'
          />
          <CardField
            label={t('perp-order-size-base', { base })}
            value={fmtCellSize(o.quantity)}
          />
          <CardField
            label={t('perp-order-value')}
            value={withUnit(
              fmtOrderValue(planOrderValueBasis(o), o.quantity),
              quote,
            )}
            align='end'
          />
          {/* Margin spans two columns (like that cell on position cards):
              "200.5710 USDT" in half a column would break between number and
              currency */}
          <MarginField
            price={planOrderValueBasis(o)}
            quantity={o.quantity}
            leverage={o.leverage}
            reduceOnly={o.reduceOnly}
            quote={quote}
            span={2}
          />
          {/* Attached TP/SL: this cell shows only with legs, when the exchange
              can attach, or when it can't be read back (Bitget); the pencil
              follows the value (the entry must sit right by the value being
              changed, not only on wide screens) */}
          {hasAttachedTpsl || tpslAmendIcon || tpslUnreadable ? (
            <CardField
              span={2}
              label={t('perp-tp-sl-trigger-price')}
              value={
                <span className='flex items-center gap-1.5'>
                  {tpslCell}
                  {tpslAmendIcon}
                </span>
              }
            />
          ) : null}
        </CardFields>
      </OrderCard>

      {/* Wide screens: table row (the nine-column version for the "计划委托"
          (Plan orders) tab). The outer level cuts only two tracks, content +
          the actions column stuck to the right edge, for the same reason
          word-for-word as in ActiveOrderRow (two stacked translucent
          backgrounds would make the actions column darker than the row) */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid',
          PLAN_ORDER_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            PLAN_ORDER_COLS,
          )}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>
                <SymbolName name={name} pick={{ exchange, symbol: o.symbol }} />
              </span>
              <TradeNoteEntry
                opensEditor
                notes={notes}
                target={noteTarget}
                subtitle={noteSubtitle}
                facts={noteFacts}
                addable
                className='ml-1.5'
              />
              {/* Leverage right after the contract name (like "当前委托" (Open
                  orders) rows); paused and TP/SL each have their own column in
                  this tab, so they aren't marked again here */}
              <LeverageText leverage={o.leverage} buy={buy} />
              {o.reduceOnly && dir === undefined ? (
                <span className='ml-1.5 font-normal text-[10px] text-faint'>
                  {t('order-reduce-only')}
                </span>
              ) : null}
              {missingTag}
            </span>
            <span className='flex min-w-0 items-center gap-1.5'>
              <ExchangeTag
                exchange={exchange}
                simulated={simulated}
                className=''
              />
              <MarginModeBadge marginMode={o.marginMode} />
            </span>
          </span>
          {/* Order time: use the exchange's when read back; when absent (Bitget
              doesn't read it back and the ledger doesn't have it) print "—"
              rather than passing off the local persist time — those are two
              time sources */}
          <span className='text-[11px] text-muted-foreground'>
            {fmtOrderTime(o.createdTs ?? 0)}
          </span>
          <span className={sideColor}>{sideLabel}</span>
          {/* Trigger price with unit and trigger price type: one column
              answers both "how much" and "judged by which price"; the latter
              used to be its own column, one cell away from the trigger price,
              leaving users to connect the two cells themselves */}
          <span className='truncate'>
            {fmtCellPrice(o.triggerPrice, tick)}
            <span className='ml-1 text-faint'>{quote}</span>
            <span className='ml-1 text-muted-foreground'>
              ({triggerSourceShort(o.triggerSource)})
            </span>
          </span>
          <span>
            {o.execution === 'market'
              ? t('order-market')
              : fmtCellPrice(o.price ?? '0', tick)}
          </span>
          <span>
            {fmtCellSize(o.quantity)}
            <span className='ml-1 text-faint'>{base}</span>
          </span>
          {/* Order value = price × qty (definition in planOrderValueBasis) */}
          <span>
            {withUnit(fmtOrderValue(planOrderValueBasis(o), o.quantity), quote)}
          </span>
          <span className='flex items-center gap-1.5'>
            {tpslCell}
            {tpslAmendIcon}
          </span>
          <span>
            <span className='font-sans text-[11px]'>{statusCell}</span>
            {ttl ? (
              <Hint
                className='ml-1 whitespace-nowrap rounded bg-secondary px-1 font-sans text-[10px]'
                text={ttlHintText(ttl.ttlMinutes)}
              >
                <TtlRemaining {...ttl} />
              </Hint>
            ) : null}
            <OrderIdCopy orderId={o.planOrderId} />
          </span>
        </div>
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-2.5 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {cancelBtn}
        </span>
      </div>

      {/* cancelBtn renders once in the small-screen card and once in the
          wide-screen row, but the dialog must be mounted only once */}
      {note.dialog}
      {amending && (
        <AmendPlanOrderDialog
          order={o}
          exchange={exchange}
          onClose={() => setAmending(false)}
        />
      )}
      {tpslEditing && (
        <AmendPlanTpslDialog
          order={o}
          exchange={exchange}
          onClose={() => setTpslEditing(false)}
        />
      )}
    </div>
  );
}

/**
 * Platform-side conditional order row (perp staged/trailing TP/SL legs and
 * standalone tracking orders).
 *
 * Rendered alongside exchange-side reduceOnly plan orders in the "止盈止损"
 * (TP/SL) sub-tab (trailing legs separately in "移动/追踪委托"
 * (Trailing/tracking orders)), but **each row is labeled "平台监控" (Platform
 * monitoring)**: triggering is decided by this platform's engine, the
 * exchange side sees no resting order, and cancel/amend go through platform
 * endpoints — the two sides' failure modes are completely different, and
 * users must be able to tell them apart at a glance (same trade-off as the
 * venue tag on the position management page).
 */
function PlatformCondRow({
  item: o,
  tick,
  layout = 'trail',
}: {
  item: ConditionalOrderView;
  tick: string | undefined;
  /**
   * As in PlanOrderRow: `plan` lays out per the nine columns of the "计划委托"
   * (Plan orders) tab, `trail` is for the ten columns of the "移动/追踪委托"
   * (Trailing/tracking orders) tab (see TRAIL_COLS). **The "止盈止损" (TP/SL)
   * tab doesn't use this component** — a row there is a whole group of legs
   * (everything placed by one order), see PlatformCondGroupRow.
   *
   * Only platform-side entry / timed_close legs land in the `plan` tab (perps
   * don't produce these two yet, see platformOrderSubTab), but as long as they
   * **may** appear, they can't be laid out in ten columns under a nine-column
   * header — misalignment is far worse than writing one more layout. Cells
   * that can't be answered honestly stay "—".
   */
  layout?: 'plan' | 'trail';
}) {
  const cancel = useCancelTriggerOrder();
  const [amending, setAmending] = useState(false);
  const { base, quote } = parsePerpSymbol(o.symbol);
  const name = displaySymbol(o.symbol);
  const kindLabel =
    o.kind === 'tp'
      ? t('perp-take-profit')
      : o.kind === 'sl'
        ? t('perp-stop-loss')
        : o.kind;
  /**
   * Whether this row is a TP or SL leg (absent for entry / timed_close, see
   * legOf)
   */
  const leg = legOf(o.kind);
  // The "方向" (Direction) column says close long/close short: a protection
  // leg's direction is determined by the protected position (positionSide is
  // passed out of spec by api; "—" for existing rows without it). The TP/SL
  // "kind" isn't in this column: in the plan tab it's tagged next to the
  // contract name, in the trail tab it follows the line in the "止盈止损"
  // (TP/SL) column
  const { label: dirLabel, className: dirColor } = directionCell(
    closeDirectionOf(o.positionSide),
  );
  const kindTag = (
    <span className='ml-1.5 font-normal text-[10px] text-faint'>
      {kindLabel}
      {o.trailing ? t('positions-trailing') : ''}
    </span>
  );
  /**
   * The long name for the small-screen card line, the short name in the
   * parentheses after the price (same definition as the plan orders tab, see
   * triggerSourceShort). All three sources share legSourceNames.
   */
  const { label: sourceLabel, short: sourceShort } = legSourceNames(o);
  /**
   * The effective line after the breakeven ratchet lifted it (audit W-L2). For
   * fixed legs the server already replaced trigger.price with the effective
   * price, so here it's only labeled "保本线" (break-even floor); for trailing
   * legs it's the only line guarded before activation, and after activation
   * the **more protective** of it and the pullback line is taken (higher for
   * longs, lower for shorts — exactly how engine monitor decides); computing
   * the pullback line from the extreme alone would report a worse stop level
   * than where it would actually trigger.
   */
  const floor = o.effectiveTriggerPrice
    ? Number(o.effectiveTriggerPrice)
    : undefined;
  /**
   * A trailing leg's effective floor (#225): of the breakeven line and the
   * user's hard stop line, the one that **exits earlier**; definition in
   * lib/perp-trailing-line (the TP/SL lines on the candlestick chart read the
   * same). Merged only into trailing legs — a fixed leg's `floor` is still just
   * the breakeven line (the "保本线" (break-even floor) note above recognizes
   * only it).
   * `trailFloor.kind` says which line won, and the panel labels
   * "保本线 / 硬止损" (Breakeven line / Hard stop) accordingly.
   */
  const trailFloor = trailingFloorOf(o);
  const floorTag = (kind: 'breakeven' | 'hardStop' | undefined): string =>
    kind === 'hardStop' ? t('perp-hard-stop') : t('perp-break-even');
  // #1511: with the floor in effect, the user's own price follows it
  const fixedPriceLabel = o.trigger?.price
    ? `${fmtPrice(o.trigger.price, tick)}${fixedLegFloorSuffix(o)}`
    : '—';
  // #1536: the why behind the "（保本线）" tag, both prices padded to the tick
  const floorTip = fixedLegFloorTip(o, (v) => fmtPrice(v, tick));
  /**
   * The same price prints with two decimal rules in two places: the
   * wide-screen table uses the in-table rule (truncated to CELL_MAX_DP, a rule
   * that holds **only in the table**, see its comment), while small-screen
   * cards and full-sentence copy use the contract tick's full decimals. The
   * cells below each pick one per outlet and pass it in, rather than each
   * writing its own formatting.
   */
  const cellPx = (v: string | undefined) => fmtCellPrice(v, tick);
  const cardPx = (v: string | undefined) => (v ? fmtPrice(v, tick) : '—');
  /**
   * The "追踪幅度" (Trail distance) column: pullback distance, percentage or
   * absolute, one of the two (see conditionalTrailing)
   */
  const callbackOf = (fmt: (v: string | undefined) => string): string =>
    !o.trailing
      ? '—'
      : o.trailing.callbackPct !== undefined
        ? `${o.trailing.callbackPct}%`
        : withUnit(fmt(o.trailing.callbackAbs), quote);
  const callbackLabel = callbackOf(cardPx);
  /**
   * After activation, the pullback line computed from the extreme, taking the
   * more protective of it and the floor (lib/perp-trailing-line). **Can't be
   * computed before activation**: that line only exists once there's an
   * extreme; until then there's only the activation price.
   */
  const trailLine = trailingLineOf(o, trailFloor);
  /**
   * The line printed in the "止盈止损" (TP/SL) column = the price that would
   * actually close right now: after activation = the pullback line (the more
   * protective of it and the breakeven line); before activation only the
   * breakeven line lifted by the ratchet (if any). With neither it honestly
   * stays "—" — before activation that line doesn't exist yet, and passing off
   * the activation price would make users think the position closes as soon
   * as price touches it (that moment only starts tracking).
   */
  // Before activation only the effective floor guards (breakeven line / hard
  // stop, #225); non-trailing legs don't come here (they land in the plan
  // tab), but the breakeven line is still covered per the original definition
  const standingFloor = o.trailing ? trailFloor?.px : floor;
  const protectiveLine =
    trailLine?.price ??
    (standingFloor !== undefined ? String(standingFloor) : undefined);
  const protectiveIsFloor = trailLine
    ? trailLine.floorWins
    : standingFloor !== undefined;
  /**
   * Tracking state condensed into one sentence: before activation the
   * activation price, after activation the extreme and the computed trigger
   * line (same definition as the option conditional order panel, audit E9).
   * The "计划委托" (Plan orders) tab and small-screen cards have only one cell
   * to hold it; the "移动/追踪委托" (Trailing/tracking orders) tab splits it
   * into three columns (see TRAIL_COLS), using it there only as the full text
   * behind truncation.
   */
  const trailingNote = o.trailing
    ? (() => {
        const cb = t('perp-v0-retracement', { v0: callbackLabel });
        const floorNote = trailFloor
          ? trailFloor.kind === 'hardStop'
            ? t('perp-hard-stop-v0', {
                v0: fmtPrice(String(trailFloor.px), tick),
              })
            : t('perp-break-even-floor-v0', {
                v0: fmtPrice(String(trailFloor.px), tick),
              })
          : '';
        if (!trailLine) {
          return t('perp-cb-activates-v1-floornote', {
            cb,
            v1: fmtPrice(o.trailing.activationPrice, tick),
            floorNote,
          });
        }
        return t('perp-cb-extreme-v1-v2-v3', {
          cb,
          v1: fmtPrice(o.trailingExtreme ?? '0', tick),
          v2: fmtPrice(trailLine.price, tick),
          v3: trailLine.floorWins
            ? trailFloor?.kind === 'hardStop'
              ? t('perp-hard-stop-paren')
              : t('perp-break-even-level')
            : '',
        });
      })()
    : undefined;
  /**
   * The "触发价格" (Trigger price) column = **activation price**: that's what a
   * trailing leg's `trigger.price` holds (see conditionalOrderView.trailing),
   * and tracking starts only once this line is reached. It's a user-set param
   * that doesn't move with the market; the line that moves is in the
   * "止盈止损" (TP/SL) column. Non-trailing legs (which only land in the plan
   * tab) print their own fixed trigger price.
   */
  const triggerPriceNode = (
    fmt: (v: string | undefined) => string,
  ): ReactNode => {
    const px = o.trailing ? o.trailing.activationPrice : o.trigger?.price;
    if (!px) return <span className='text-faint'>—</span>;
    return (
      <>
        {fmt(px)}
        <span className='ml-1 text-muted-foreground'>({sourceShort})</span>
      </>
    );
  };
  const statusLabel =
    o.status === 'pending'
      ? t('perp-pending-activation')
      : o.status === 'triggered'
        ? t('perp-executing')
        : o.trailing && !o.trailingExtreme
          ? t('perp-waiting-activate')
          : t('tpsl-monitoring');
  /**
   * With baseQty present the real protected qty = baseQty × ratioPct%
   * (standalone tracking orders always write ratioPct=100 with the real qty in
   * baseQty) — showing just "100%" would misreport partial protection of 0.5
   * BTC as the whole position. Attached legs without baseQty still show the
   * ratio (based on the opening fill qty).
   */
  const qtySize = (() => {
    if (!o.baseQty) return undefined;
    // One sizing rule (platformLegQty, #1679): closed qty deducted; no
    // position at hand here, so uncapped
    const q = platformLegQty(o, 0);
    return Number.isFinite(q) && q > 0 ? String(q) : undefined;
  })();
  const qtyLabel = qtySize
    ? fmtSize(qtySize)
    : o.quantity
      ? `${o.quantity}%`
      : '—';
  /**
   * The wide-screen cell uses the in-table qty rule (fmtCellSize, which keeps
   * the digits the user typed), with the quote unit
   */
  const qtyNode = qtySize ? (
    <>
      {fmtCellSize(qtySize)}
      <span className='ml-1 text-faint'>{base}</span>
    </>
  ) : (
    qtyLabel
  );
  /**
   * The "只减仓" (Reduce-only) column: platform-side protection legs always
   * close **via a reduceOnly order placed on their behalf** after triggering
   * (engine executor hard-codes `reduceOnly: true` on those orders), so the
   * "是" (Yes) here is a fact, not inferred from direction. entry /
   * timed_close aren't closing orders (perps don't produce these two yet, see
   * platformOrderSubTab), so they honestly stay "—" — which is different from
   * "否" (No).
   */
  const reduceOnlyLabel = leg ? t('order-yes') : '—';
  /**
   * The "止盈止损" (TP/SL) cell's value: leg type (TP up color / SL down color,
   * same as the whole table) + the line being watched right now. The full text
   * (activation price / extreme → trigger line) hangs on the **value** as the
   * truncation fallback, not the whole cell — on the whole cell, resting the
   * mouse on the pencil beside it would bring it out too, stacking with the
   * pencil's own tooltip.
   */
  const tpslValue = (fmt: (v: string | undefined) => string): ReactNode => (
    <Hint className='min-w-0 truncate' text={trailingNote}>
      {leg ? (
        <span className={cn('mr-1 text-[10px]', legColor(leg))}>
          {legShort(leg)}
        </span>
      ) : null}
      <span className={leg ? legColor(leg) : undefined}>
        {protectiveLine ? fmt(protectiveLine) : '—'}
      </span>
      {protectiveLine && protectiveIsFloor ? (
        <span className='ml-1 text-[10px] text-muted-foreground'>
          {floorTag(o.trailing ? trailFloor?.kind : 'breakeven')}
        </span>
      ) : null}
    </Hint>
  );
  /**
   * That column's pencil: opens the dialog amending this leg itself (for
   * trailing legs it amends the pullback distance, see
   * AmendConditionalDialog), the entry right by the value being changed — same
   * approach as the pencil in that column of the "止盈止损" (TP/SL) tab.
   * Triggered legs can't be amended: the order placed on their behalf is
   * already in flight.
   */
  const tpslAmendIcon =
    o.status !== 'triggered' ? (
      <AmendIconButton
        onAmend={() => setAmending(true)}
        actionable
        unconfirmed={undefined}
        label={t('tpsl-edit-tp-sl')}
      />
    ) : null;
  const actions = (
    <>
      {/* Amend comes before cancel: this row is the position's protection,
          and "change the distance" is a more common and safer intent than
          "remove it", so the destructive one goes last (same as
          PlanOrderRow) */}
      {o.status !== 'triggered' && (
        <button
          type='button'
          disabled={cancel.isPending}
          onClick={() => setAmending(true)}
          className='text-primary hover:brightness-110 disabled:opacity-40'
        >
          {t('option-amend')}
        </button>
      )}
      {o.status !== 'triggered' && (
        <button
          type='button'
          disabled={cancel.isPending}
          onClick={() => cancel.cancelPlatformSide(o.id)}
          className='text-destructive hover:brightness-110 disabled:opacity-40'
        >
          {t('order-cancel-order-action')}
        </button>
      )}
    </>
  );
  const platformHint = t('perp-monitored-fired-hoko-engine-conditional-order');
  const platformTag = (
    <Hint
      className='ml-1.5 rounded-sm bg-secondary px-1 py-px font-normal text-[10px] text-muted-foreground'
      text={platformHint}
    >
      {t('perp-hoko-monitored')}
    </Hint>
  );
  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card (skeleton in OrderCard). A trailing leg's
          trigger price is a whole sentence (pullback / activation price /
          extreme), spanning two columns; a fixed leg fits in one cell, with
          qty beside it */}
      <OrderCard
        name={
          <SymbolName
            name={name}
            pick={{ exchange: o.exchange, symbol: o.symbol }}
          />
        }
        meta={fmtOrderTime(o.createdAt)}
        chips={
          <>
            <CardChip tone='accent'>
              {kindLabel}
              {o.trailing ? t('positions-trailing') : ''}
            </CardChip>
            <DirectionChip dir={closeDirectionOf(o.positionSide)} />
            <CardChip hint={platformHint}>{t('perp-hoko-monitored')}</CardChip>
            <ExchangeTag
              exchange={o.exchange}
              simulated={o.simulated}
              className={CHIP_SIZE}
            />
          </>
        }
        actions={
          o.status !== 'triggered' ? (
            <>
              <CardButton
                onClick={() => setAmending(true)}
                disabled={cancel.isPending}
              >
                {t('option-amend')}
              </CardButton>
              <CardButton
                onClick={() => cancel.cancelPlatformSide(o.id)}
                disabled={cancel.isPending}
              >
                {t('order-cancel-order-action')}
              </CardButton>
            </>
          ) : undefined
        }
      >
        <CardFields>
          {o.trailing ? (
            /* Trailing leg: fields in the same order and meaning as the ten
               wide-screen columns (see TRAIL_COLS), one thing per cell.
               Previously pullback/activation price/extreme were condensed into
               one sentence spanning two columns, wrapping to exactly three
               lines on phones */
            <>
              <CardField label={t('perp-trail-offset')} value={callbackLabel} />
              <CardField
                label={t('perp-trigger-price')}
                value={triggerPriceNode(cardPx)}
                align='end'
              />
              <CardField
                label={t('tpsl-order-price')}
                value={condExecutionNode(
                  o.execution,
                  parsePerpSymbol(o.symbol).quote,
                )}
              />
              {/* With the quote unit: this cell may be a real protected qty
                  (0.5 BTC) or just a ratio (50%), and without units the two
                  look like the same kind of number */}
              <CardField
                label={t('order-quantity')}
                value={qtySize ? `${qtyLabel} ${base}` : qtyLabel}
                align='end'
              />
              {/* This cell is **not replaced with margin** (the limit|market
                  and plan order tabs did, see MarginField): platform-monitored
                  protection legs all close via reduceOnly orders placed on
                  their behalf, and the row can't read leverage, so that cell
                  would always be "—" — a constant "—" answers one thing fewer
                  than the "只减仓" (Reduce-only) it would replace */}
              <CardField
                label={t('order-reduce-only')}
                value={reduceOnlyLabel}
              />
              {/* Extreme: the price reached after activation, which no other
                  cell can answer; before activation it doesn't exist yet and
                  honestly stays "—" */}
              <CardField
                label={t('perp-peak')}
                value={o.trailingExtreme ? cardPx(o.trailingExtreme) : '—'}
                align='end'
              />
              {/* TP/SL spans two columns: leg type + the line being watched
                  right now may carry "保本线" (Breakeven line), which one
                  column can't fit. The pencil follows the value — the entry
                  must sit right by the value being changed, not only on wide
                  screens */}
              <CardField
                label={t('tpsl-tp-sl')}
                span={2}
                value={
                  <span className='flex min-w-0 items-center gap-1.5'>
                    {tpslValue(cardPx)}
                    {tpslAmendIcon}
                  </span>
                }
              />
            </>
          ) : (
            /* Non-trailing legs (only ever entry / timed_close, see
               platformOrderSubTab): mostly can't answer the cells above, so
               they keep the pre-rework two-cell layout */
            <>
              <CardField
                label={t('positions-trigger-price')}
                value={
                  o.trigger?.price ? (
                    <>
                      {`${sourceShort} ${fixedPriceLabel}`}
                      {floorTip ? (
                        <InfoTip text={floorTip} className='ml-0.5' />
                      ) : null}
                    </>
                  ) : (
                    '—'
                  )
                }
              />
              <CardField
                label={t('perp-ratio-size')}
                value={qtyLabel}
                align='end'
              />
            </>
          )}
        </CardFields>
      </OrderCard>

      {/* Wide screens: table row (the ten-column version for the
          "移动/追踪委托" (Trailing/tracking orders) tab, aligned column by
          column with TRAIL_COLS). The outer level cuts only two tracks,
          content + the actions column stuck to the right edge, for the same
          reason word-for-word as in ActiveOrderRow (two stacked translucent
          backgrounds would make the actions column darker than the row) */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs',
          layout === 'trail' && 'md:grid',
          PLAN_ORDER_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            TRAIL_COLS,
          )}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            {/* Leg type (TP/SL) isn't printed here: it follows the line in the
                "止盈止损" (TP/SL) column, and tagging it again next to the
                contract name only stretches the table's most crowded cell.
                "移动" (Trailing) isn't tagged either — the whole tab is
                trailing legs */}
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>
                <SymbolName
                  name={name}
                  pick={{ exchange: o.exchange, symbol: o.symbol }}
                />
              </span>
              {platformTag}
            </span>
            <ExchangeTag
              exchange={o.exchange}
              simulated={o.simulated}
              className='self-start'
            />
          </span>
          <span className='text-[11px] text-muted-foreground'>
            {fmtOrderTime(o.createdAt)}
          </span>
          <span className={dirColor}>{dirLabel}</span>
          <span className='truncate'>{callbackOf(cellPx)}</span>
          <span className='truncate'>
            {condExecutionNode(o.execution, parsePerpSymbol(o.symbol).quote)}
          </span>
          {/* Truncation fallback for the wide-screen table row; the
              small-screen card shows it in full */}
          <Hint className='truncate' text={trailingNote}>
            {triggerPriceNode(cellPx)}
          </Hint>
          <span className='truncate'>{qtyNode}</span>
          <span className={leg ? 'text-foreground' : 'text-faint'}>
            {reduceOnlyLabel}
          </span>
          <span className='flex min-w-0 items-center gap-1.5'>
            {tpslValue(cellPx)}
            {tpslAmendIcon}
          </span>
          <span className='font-sans text-[11px] text-muted-foreground'>
            {statusLabel}
          </span>
        </div>
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-2.5 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {actions}
        </span>
      </div>

      {/* Wide screens: table row (the nine-column version for the "计划委托"
          (Plan orders) tab, aligned column by column with
          PLAN_ORDER_COLS) */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs',
          layout === 'plan' && 'md:grid',
          PLAN_ORDER_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            PLAN_ORDER_COLS,
          )}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='truncate font-semibold'>
              <SymbolName
                name={name}
                pick={{ exchange: o.exchange, symbol: o.symbol }}
              />
              {kindTag}
              {platformTag}
            </span>
            <ExchangeTag
              exchange={o.exchange}
              simulated={o.simulated}
              className='self-start'
            />
          </span>
          <span className='text-[11px] text-muted-foreground'>
            {fmtOrderTime(o.createdAt)}
          </span>
          <span className={dirColor}>{dirLabel}</span>
          <Hint className='truncate' text={trailingNote}>
            {o.trailing ? (trailingNote ?? '—') : fixedPriceLabel}
            <span className='ml-1 text-muted-foreground'>({sourceLabel})</span>
          </Hint>
          {/* Outside the Hint: that one renders a <button> */}
          {!o.trailing && floorTip ? <InfoTip text={floorTip} /> : null}
          {/* A platform-side conditional order's "触发后委托价" (post-trigger
              order price) has no separate field in this view (execution is in
              the leg's spec), so it's honestly left empty rather than passing
              off the trigger price */}
          <span className='text-faint'>—</span>
          <span>{qtyLabel}</span>
          {/* Order value: a ratio leg's base is the fill qty, so no truthful
              number can be computed right now */}
          <span className='text-faint'>—</span>
          {/* Attached TP/SL: a platform-side conditional order is itself a
              protection leg, with no "attached" layer */}
          <span className='text-faint'>—</span>
          <span className='font-sans text-[11px] text-muted-foreground'>
            {statusLabel}
          </span>
        </div>
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-2.5 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {actions}
        </span>
      </div>

      {amending && (
        <AmendConditionalDialog
          item={o}
          revision={o.revision}
          onClose={() => setAmending(false)}
        />
      )}
    </div>
  );
}

/**
 * Exchange-side plan order snapshot row: `simulated` comes with the account
 * row (see exchangeSide in schemas activity)
 */
type PlanTpslLeg = PerpPlanOrder & { simulated?: boolean; accountId: string };

/**
 * Exchange-side **reduce-only plan order** row — the first source in the
 * "止盈止损" (TP/SL) tab, **one row = one OCO group** (the TP + SL placed by
 * one position attach; `legs` grouped by the caller by `ocoGroupId`, see
 * groupPlanTpslByOco in lib/order-subtabs).
 *
 * How it differs from the other two row kinds (PlatformCondGroupRow /
 * ExchangeTpslRow) must be clear: the two legs here are **two mutually
 * unaware orders** on the exchange, each with its own planOrderId, canceled
 * and amended separately. Merging them into one row is based on the ledger
 * (the attach path places one order per leg, two legs per group), not an
 * exchange fact — so order ids print per leg, cancels go out per order with
 * acks counted per order, and amends are native amends per order.
 * Previously one leg per row, users saw two unrelated orders, while they were
 * placed together, one triggering reaps the other, and they should be
 * canceled together.
 *
 * The trigger condition carries ≥ / ≤ and the leg name: the criterion is the
 * ledger's trigger direction × side (planLegOf); orders from elsewhere and old
 * rows that can't be determined aren't printed — printed backwards, users
 * would think the stop-loss sits on the other side.
 */
function PlanTpslGroupRow({
  legs,
  exchange,
  tick,
  rowAmend,
}: {
  /**
   * All orders in the same OCO group (TP first, SL after, at least one)
   */
  legs: PlanTpslLeg[];
  exchange: ExchangeId;
  tick: string | undefined;
  /**
   * The position these orders protect, with them as amend targets: "修改"
   * (Amend) opens the editor-style row dialog. Absent (no position lists
   * them) = the plain group dialog, see perp-row-tpsl-targets
   */
  rowAmend: RowAmend | undefined;
}) {
  const head = legs[0] as PlanTpslLeg;
  const { base, quote } = parsePerpSymbol(head.symbol);
  const cancelOne = useCancelPerpPlanOrder();
  const cancelGroup = useCancelPerpPlanOrderGroup();
  const pending = cancelOne.isPending || cancelGroup.isPending;
  const [amending, setAmending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const name = displaySymbol(head.symbol);
  // Group-level fields come from the first order: orders placed by the same
  // attach necessarily share contract/direction/mode/time
  const dir = tradeDirection(head.side, head.reduceOnly);
  const { label: dirLabel, className: dirColor } = directionCell(dir);
  const buy = head.side === undefined ? undefined : head.side === 'buy';
  const createdTs = legs.find((l) => l.createdTs)?.createdTs;
  const legOfPlan = (o: PerpPlanOrder) => planLegOf(o);
  /**
   * Leg name: TP/SL when determinable, otherwise the order's index (within one
   * group they won't all be undeterminable and also at the same price)
   */
  const labelOf = (o: PerpPlanOrder, i: number) => {
    const leg = legOfPlan(o);
    return leg ? legShort(leg) : `#${i + 1}`;
  };
  const upOf = (o: PerpPlanOrder) =>
    o.triggerDirection === 'risesTo'
      ? true
      : o.triggerDirection === 'fallsTo'
        ? false
        : undefined;

  const triggerLines = legs.map((l) => ({
    key: l.planOrderId,
    leg: legOfPlan(l),
    value: triggerConditionNode(
      upOf(l),
      l.triggerPrice,
      tick,
      triggerSourceShort(l.triggerSource),
    ),
  }));
  const priceLines = legs.map((l) => ({
    key: l.planOrderId,
    leg: legOfPlan(l),
    value:
      l.execution === 'limit' && l.price ? (
        <>
          {fmtCellPrice(l.price, tick)}
          <span className='ml-1 text-faint'>{quote}</span>
        </>
      ) : (
        <span className='text-muted-foreground'>{t('order-market')}</span>
      ),
  }));
  /**
   * Order qty: the two orders usually have the same qty (both the batch's
   * remainder); when the same, print once — two identical numbers per leg
   * would send users looking for a difference; when different, print per leg.
   */
  const sameQty = legs.every((l) => l.quantity === head.quantity);
  const qtyCell = sameQty ? (
    <span className='truncate'>
      {fmtCellSize(head.quantity)}
      <span className='ml-1 text-faint'>{base}</span>
    </span>
  ) : (
    <TpslLegCell
      lines={legs.map((l) => ({
        key: l.planOrderId,
        leg: legOfPlan(l),
        value: (
          <>
            {fmtCellSize(l.quantity)}
            <span className='ml-1 text-faint'>{base}</span>
          </>
        ),
      }))}
    />
  );
  /**
   * Order value = qty × that order's trigger price (market execution) / order
   * price (limit execution), one line per leg
   */
  const valueLines = legs.map((l) => ({
    key: l.planOrderId,
    leg: legOfPlan(l),
    value: withUnit(fmtOrderValue(planOrderValueBasis(l), l.quantity), quote),
  }));
  /**
   * Order status: in flight is the only state, and the only fork is the
   * exchange marking one paused — which must be stated explicitly (same as
   * PlanOrderRow). When both share a status print once; only when different
   * print per leg with the leg name. **No order ids**: in this tab an OKX
   * attached order is one order with two legs while a Bitget attach is two
   * orders with one leg each, so the same column would show sometimes one id,
   * sometimes two, and users would think the panel mixed the two up; ids are
   * still available in the protection leg list on the positions page.
   */
  const pausedHint = t('perp-exchange-has-paused-trigger-order-so');
  const statusOf = (l: PerpPlanOrder) =>
    l.paused ? (
      <Hint className='text-warning' text={pausedHint}>
        {t('misc-paused')}
      </Hint>
    ) : (
      <span className='text-muted-foreground'>{t('perp-waiting')}</span>
    );
  const sameStatus = legs.every(
    (l) => Boolean(l.paused) === Boolean(head.paused),
  );
  const statusCell = sameStatus ? (
    <span className='font-sans text-[11px]'>{statusOf(head)}</span>
  ) : (
    <TpslLegCell
      lines={legs.map((l) => ({
        key: l.planOrderId,
        leg: legOfPlan(l),
        value: <span className='font-sans text-[11px]'>{statusOf(l)}</span>,
      }))}
    />
  );
  const pausedTag = legs.some((l) => l.paused) ? (
    <Hint
      className='ml-1.5 rounded-sm bg-warning/15 px-1 py-px font-normal text-[10px] text-warning'
      text={pausedHint}
    >
      {t('misc-paused')}
    </Hint>
  ) : null;
  /**
   * One pencil each in the trigger condition and order price columns: two
   * entries into the same dialog (both orders' trigger prices are in one
   * form), so users go in from whichever column they're on — same trade-off as
   * ExchangeTpslRow.
   */
  const amendIcon = (
    <AmendIconButton
      onAmend={() => setAmending(true)}
      actionable
      unconfirmed={undefined}
      label={t('tpsl-edit-tp-sl')}
    />
  );
  const actions = (
    <>
      <button
        type='button'
        disabled={pending}
        onClick={() => setAmending(true)}
        className='text-primary hover:brightness-110 disabled:opacity-40'
      >
        {t('option-amend')}
      </button>
      {/* Ask only with multiple orders: with one, "撤销" (Cancel) is just that
          order, and another confirmation layer would be pointless */}
      <button
        type='button'
        disabled={pending}
        onClick={() =>
          legs.length > 1
            ? setConfirming(true)
            : cancelOne.mutate({
                exchange,
                accountId: head.accountId,
                symbol: head.symbol,
                planOrderId: head.planOrderId,
              })
        }
        className='text-destructive hover:brightness-110 disabled:opacity-40'
      >
        {t('positions-cancel')}
      </button>
    </>
  );
  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card (skeleton in OrderCard). Group-level info goes in
          the label row, with legs one per line in three columns: trigger
          price / order price / qty — like the exchange apps' TP/SL cards */}
      <OrderCard
        name={
          <SymbolName name={name} pick={{ exchange, symbol: head.symbol }} />
        }
        meta={fmtOrderTime(createdTs ?? 0)}
        chips={
          <>
            <CardChip tone='accent'>{t('tpsl-tp-sl')}</CardChip>
            <DirectionChip dir={dir} />
            {head.reduceOnly && dir === undefined ? (
              <CardChip>{t('order-reduce-only')}</CardChip>
            ) : null}
            <MarginModeChip marginMode={head.marginMode} />
            <LeverageChip leverage={head.leverage} />
            {/* Carrier: the three sources in this tab route cancel/amend
                differently, so the card must show which one it is too (same
                reason the wide-screen "委托类型" (Order type) column says
                "计划委托" (Plan order)) */}
            <CardChip>{t('order-trigger-order')}</CardChip>
            <ExchangeTag
              exchange={exchange}
              simulated={head.simulated}
              className={CHIP_SIZE}
            />
            {legs.some((l) => l.paused) ? (
              <CardChip tone='warning' hint={pausedHint}>
                {t('misc-paused')}
              </CardChip>
            ) : null}
          </>
        }
        actions={
          <>
            <CardButton onClick={() => setAmending(true)} disabled={pending}>
              {t('option-amend')}
            </CardButton>
            <CardButton
              onClick={() =>
                legs.length > 1
                  ? setConfirming(true)
                  : cancelOne.mutate({
                      exchange,
                      accountId: head.accountId,
                      symbol: head.symbol,
                      planOrderId: head.planOrderId,
                    })
              }
              disabled={pending}
            >
              {t('positions-cancel')}
            </CardButton>
          </>
        }
      >
        <CardFields cols={3}>
          {legs.map((l, i) => {
            const leg = legOfPlan(l);
            return (
              <Fragment key={l.planOrderId}>
                <CardField
                  label={legFieldLabel(leg, 'trigger', i)}
                  value={
                    <>
                      {triggerSourceShort(l.triggerSource)}{' '}
                      {fmtCellPrice(l.triggerPrice, tick)}
                    </>
                  }
                />
                <CardField
                  label={legFieldLabel(leg, 'price', i)}
                  value={priceLines[i]?.value}
                />
                {/* Qty: when the two match, print only once on the first line
                    (same reason as qtyCell); only when different, per leg */}
                {sameQty && i > 0 ? (
                  <span />
                ) : (
                  <CardField
                    label={t('perp-order-size-base', { base })}
                    value={fmtCellSize(l.quantity)}
                    align='end'
                  />
                )}
              </Fragment>
            );
          })}
        </CardFields>
      </OrderCard>

      {/* Wide screens: table row (the nine-column version for the "止盈止损"
          (TP/SL) tab, aligned column by column with TPSL_COLS). The outer
          level cuts only two tracks, content + the actions column stuck to
          the right edge, same reason as ActiveOrderRow */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid',
          TPSL_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            TPSL_COLS,
          )}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>
                <SymbolName
                  name={name}
                  pick={{ exchange, symbol: head.symbol }}
                />
              </span>
              <LeverageText leverage={head.leverage} buy={buy} />
              {head.reduceOnly && dir === undefined ? (
                <span className='ml-1.5 font-normal text-[10px] text-faint'>
                  {t('order-reduce-only')}
                </span>
              ) : null}
              {pausedTag}
            </span>
            <span className='flex min-w-0 items-center gap-1.5'>
              <ExchangeTag
                exchange={exchange}
                simulated={head.simulated}
                className=''
              />
              <MarginModeBadge marginMode={head.marginMode} />
            </span>
          </span>
          <span className='text-[11px] text-muted-foreground'>
            {fmtOrderTime(createdTs ?? 0)}
          </span>
          <span className={dirColor}>{dirLabel}</span>
          {/* Coverage: a plan order carries a **fixed qty**, not "the whole
              position at that time" — even if the number happens to equal the
              current position size, one add and it covers only part.
              The type says "计划委托" (Plan order) rather than "止盈止损"
              (TP/SL): the three carriers in this tab route cancel/amend
              completely differently, and the row must show which one it is */}
          <TpslScopeCell whole={false} kind={t('order-trigger-order')} />
          <span className='flex min-w-0 items-center gap-1.5'>
            <TpslLegCell lines={triggerLines} tint />
            {amendIcon}
          </span>
          <span className='flex min-w-0 items-center gap-1.5'>
            <TpslLegCell lines={priceLines} tint />
            {amendIcon}
          </span>
          <span className='min-w-0'>{qtyCell}</span>
          <span className='min-w-0'>
            <TpslLegCell lines={valueLines} />
          </span>
          <span className='min-w-0'>{statusCell}</span>
        </div>
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-2.5 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {actions}
        </span>
      </div>

      {/* actions renders once in the small-screen card and once in the
          wide-screen row, but the dialog must be mounted only once */}
      {amending &&
        (rowAmend ? (
          <PerpRowTpslAmendDialog
            position={rowAmend.position}
            exchange={exchange}
            tick={tick}
            targets={rowAmend.targets}
            onClose={() => setAmending(false)}
          />
        ) : (
          <AmendPlanTpslGroupDialog
            legs={legs}
            exchange={exchange}
            tick={tick}
            onClose={() => setAmending(false)}
          />
        ))}
      {confirming && (
        <ModalSheet
          onClose={() => {
            if (!pending) setConfirming(false);
          }}
          closable={!pending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('perp-cancel-these-n-protective-legs', { n: legs.length })}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('tpsl-they-one-set-reduce-only-trigger')}
            </div>
            <ConfirmDetail
              rows={legs.map(
                (l, i) =>
                  [
                    labelOf(l, i),
                    `${triggerSourceShort(l.triggerSource)} ${fmtPrice(l.triggerPrice, tick)} · ${fmtSize(l.quantity)} ${base}`,
                  ] as [string, string],
              )}
            />
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setConfirming(false)}
                disabled={pending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('positions-keep')}
              </button>
              <button
                type='button'
                disabled={pending}
                onClick={() =>
                  cancelGroup.mutate(
                    legs.map((l) => ({
                      exchange,
                      accountId: l.accountId,
                      symbol: l.symbol,
                      planOrderId: l.planOrderId,
                    })),
                    { onSuccess: () => setConfirming(false) },
                  )
                }
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {pending ? t('positions-canceling') : t('tpsl-cancel')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
    </div>
  );
}

/**
 * **One group** of platform-side conditional order legs (everything placed by
 * one order) — one row in the "止盈止损" (TP/SL) sub-tab.
 *
 * Why by group rather than by leg: a tp/sl leg's groupId is that opening
 * order's id, and one staged TP template places three rows, "2 TP levels + 1
 * SL". Listed as three rows, users see three unrelated orders — while they
 * were placed together, take effect together, and should be canceled
 * together (canceling down to one remaining TP while the position seems
 * fully protected is this table's costliest misreading). Grouping criteria
 * in `groupPlatformCondByOrder` in lib/order-subtabs.
 *
 * The per-leg cells (trigger condition / order price / order qty) share
 * exactly the same line order, so scanning one line across is one leg; the
 * three group-level cells (contract / order time / order direction) print
 * only once.
 *
 * Distinguished from the exchange-side rows (ExchangeTpslRow) by the
 * per-row "平台监控" (Platform monitoring) label: triggering is decided by
 * this platform's engine, the exchange sees no resting order, and
 * cancel/amend go through platform endpoints — the two sides' failure modes
 * are completely different.
 */
function PlatformCondGroupRow({
  legs,
  positionQty,
  tick,
  rowAmendOf,
}: {
  /** All legs of the same group (TP first, SL after, at least one) */
  legs: ConditionalOrderView[];
  /**
   * Size of the position the legs protect (0 = unknown), capping their
   * sizes (`platformLegQty`, #1679)
   */
  positionQty: number;
  tick: string | undefined;
  /**
   * The position the given legs protect, with them as amend targets (see
   * PlanTpslGroupRow's `rowAmend`). A function: only the not-yet-triggered
   * legs are amended, and that subset is decided here
   */
  rowAmendOf: (legs: ConditionalOrderView[]) => RowAmend | undefined;
}) {
  const cancel = useCancelTriggerOrder();
  const [amending, setAmending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Group-level fields come from the first leg: legs placed by the same order
  // necessarily share contract/time/direction
  const head = legs[0] as ConditionalOrderView;
  /**
   * The breakeven backstop (#1488) rides in the group but isn't a user leg:
   * it takes no part in the group's kind / scope, can't be amended (api
   * `field_not_amendable`, and the protection editor doesn't seed it), and
   * its row says what it is instead of "止损 100%" (SL 100%). Cancelling the
   * group still takes it along — it belongs to this group, and leaving an
   * armed one behind would keep closing the rest of the position
   */
  const userLegs = legs.filter((l) => !isBreakevenBackstop(l));
  /** Line label: none for the backstop, whose value carries its own name */
  const lineLeg = (l: ConditionalOrderView) =>
    isBreakevenBackstop(l) ? undefined : legOf(l.kind);
  const { quote } = parsePerpSymbol(head.symbol);
  const name = displaySymbol(head.symbol);
  const { label: dirLabel, className: dirColor } = directionCell(
    closeDirectionOf(head.positionSide),
  );
  /**
   * Trigger source short name (the parenthetical after the trigger price),
   * same definition as the plan orders tab
   */
  const sourceShort = (l: ConditionalOrderView) => legSourceNames(l).short;
  /**
   * Coverage: `baseQty` present = this leg watches one batch of entry qty
   * (attaches fan out per batch), covering only part of the position; an
   * attached leg without baseQty is based on the opening fill qty, and 100%
   * means the position that whole order filled into — only when **all legs
   * are the latter** does it count as "全部仓位" (Whole position). Staged TP is
   * inherently partial. When the ratio can't be determined it's absent
   * (TpslScopeCell writes "—"), no guessing.
   */
  const whole = userLegs.some((l) => l.baseQty)
    ? false
    : userLegs.some((l) => l.quantity === undefined)
      ? undefined
      : userLegs.every((l) => Number(l.quantity) >= 100);
  const kindLabel =
    userLegs.filter((l) => l.kind === 'tp').length > 1
      ? t('tpsl-staged-tp-sl')
      : userLegs.some((l) => l.trailing)
        ? t('tpsl-trailing-tp-sl')
        : t('tpsl-tp-sl');
  /**
   * Real protected qty when baseQty is present: what the leg closes now,
   * `platformLegQty` (baseQty × ratioPct%, minus what the group already
   * closed, capped at the position — #1679: a staged group's SL printed the
   * frozen 0.02 after TP1 left 0.01); otherwise only the ratio can be
   * reported
   */
  const sizeOf = (l: ConditionalOrderView): number | undefined => {
    if (!l.baseQty) return undefined;
    const q = platformLegQty(l, positionQty);
    return Number.isFinite(q) && q > 0 ? q : undefined;
  };
  const qtyOf = (l: ConditionalOrderView) => {
    // Whole leg: "group base − what the group already closed", not 100% of
    // the base (that would read as closing the full size again)
    if (isBreakevenBackstop(l)) return t('tpsl-breakeven-backstop-remaining');
    const q = sizeOf(l);
    if (q !== undefined) return fmtCellSize(String(q));
    return l.quantity ? `${l.quantity}%` : '—';
  };
  const statusOf = (l: ConditionalOrderView) =>
    l.status === 'pending'
      ? /**
         * Plan order platform legs and attached legs are both pending, but
         * they're **not waiting for the same thing**: attached legs wait for
         * the opening order already resting on the exchange to fill
         * ("待激活" (Pending activation)), while plan order legs wait for a
         * plan order **that hasn't triggered yet** — possibly for days.
         * Merged into one sentence, users would think their protection is
         * about to take effect.
         */
        l.planRequestId
        ? t('perp-waiting-trigger')
        : t('perp-pending-activation')
      : l.status === 'triggered'
        ? t('perp-executing')
        : l.trailing && !l.trailingExtreme
          ? t('perp-waiting-activate')
          : t('tpsl-monitoring');
  /**
   * Attribution (plan §7): which plan order this group of legs hangs on.
   * Without this sentence the panel shows a row of "等待触发" (Waiting for
   * trigger) out of nowhere — users can neither see which order it's waiting
   * for nor judge whether to cancel it.
   */
  const planNote = head.planOrder ? (
    <span className='flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground'>
      {t('perp-trigger-order')}
      {triggerConditionNode(
        head.planOrder.triggerDirection === 'risesTo'
          ? true
          : head.planOrder.triggerDirection === 'fallsTo'
            ? false
            : undefined,
        head.planOrder.triggerPrice,
        tick,
        // The trigger source isn't in this summary (the ledger's intent
        // snapshot carries price and direction): this line is about "which
        // order it's waiting for", not which price source that order triggers
        // on — the latter is in the "计划委托" (Plan orders) tab
        '',
      )}
      {head.planOrder.side
        ? head.planOrder.side === 'buy'
          ? t('order-buy')
          : t('order-sell')
        : null}
    </span>
  ) : null;
  /**
   * What price to order at after triggering (shared with the "移动/追踪委托"
   * (Trailing/tracking orders) tab, see condExecutionNode)
   */
  const execOf = (l: ConditionalOrderView): ReactNode =>
    condExecutionNode(l.execution, parsePerpSymbol(l.symbol).quote);
  /**
   * A trailing leg's string (activation price / extreme → trigger line) isn't
   * the same thing as a fixed leg's single price, so it's its own sentence
   * without ≥ / ≤ (same definition as the pre-rework trailingNote).
   */
  const trailingNote = (l: ConditionalOrderView): string | undefined => {
    if (!l.trailing) return undefined;
    const pct = l.trailing.callbackPct;
    const cb =
      pct !== undefined
        ? t('perp-pct-retracement', { pct })
        : t('perp-v0-retracement', {
            v0: fmtPrice(l.trailing.callbackAbs ?? '0', tick),
          });
    if (!l.trailingExtreme) {
      return t('perp-cb-activates-v1-floornote', {
        cb,
        v1: fmtPrice(l.trailing.activationPrice, tick),
        // The hard stop (#225) guards before activation, so the pre-activation
        // sentence must include it
        floorNote: l.trailing.hardStopPrice
          ? t('perp-hard-stop-v0', {
              v0: fmtPrice(l.trailing.hardStopPrice, tick),
            })
          : '',
      });
    }
    return t('perp-cb-peak-v1', {
      cb,
      v1: fmtPrice(l.trailingExtreme, tick),
    });
  };
  /** The backstop's armed line, formatted; undefined = dormant */
  const backstopPriceText = (l: ConditionalOrderView) => {
    const armed = backstopArmedPrice(l.trigger?.price);
    return armed === undefined ? undefined : fmtPrice(armed, tick);
  };
  const platformHint = t('perp-monitored-fired-hoko-engine-conditional-order');
  const platformTag = (
    <Hint
      className='ml-1.5 rounded-sm bg-secondary px-1 py-px font-normal text-[10px] text-muted-foreground'
      text={platformHint}
    >
      {t('perp-hoko-monitored')}
    </Hint>
  );
  /**
   * Triggered legs can be neither canceled nor amended (the order placed on
   * their behalf is in flight); the whole group is judged by "are there any
   * actionable legs left"
   */
  const actionable = legs.filter((l) => l.status !== 'triggered');
  const amendable = actionable.filter((l) => !isBreakevenBackstop(l));
  const amendRow = amending ? rowAmendOf(amendable) : undefined;
  const actions = (
    <>
      {amendable.length > 0 && (
        <button
          type='button'
          disabled={cancel.isPending}
          onClick={() => setAmending(true)}
          className='text-primary hover:brightness-110 disabled:opacity-40'
        >
          {t('option-amend')}
        </button>
      )}
      {actionable.length > 0 && (
        <button
          type='button'
          disabled={cancel.isPending}
          onClick={() =>
            actionable.length > 1
              ? setConfirming(true)
              : cancel.cancelPlatformSide(actionable[0]?.id ?? '')
          }
          className='text-destructive hover:brightness-110 disabled:opacity-40'
        >
          {t('positions-cancel')}
        </button>
      )}
    </>
  );
  const triggerLines = legs.map((l) => ({
    key: l.id,
    leg: lineLeg(l),
    value: isBreakevenBackstop(l) ? (
      <BackstopInline armedPriceText={backstopPriceText(l)} />
    ) : l.trailing ? (
      <Hint className='truncate' text={trailingNote(l)}>
        {trailingNote(l) ?? '—'}
      </Hint>
    ) : (
      <>
        {triggerConditionNode(
          l.trigger?.direction === 'risesTo'
            ? true
            : l.trigger?.direction === 'fallsTo'
              ? false
              : legTriggerUp(legOf(l.kind) ?? 'stopLoss', l.positionSide),
          l.trigger?.price,
          tick,
          sourceShort(l),
        )}
        {/* Effective line after the breakeven ratchet lifted it: the value is
            already the lifted one, and without a note users would think the
            panel miscalculated. With the floor in effect (#1511) the note
            carries the user's own price — two numbers, so an amend past the
            floor doesn't read as "didn't take" */}
        <FloorTag leg={l} tick={tick} />
      </>
    ),
  }));

  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card (skeleton in OrderCard). Group-level info goes in
          the label row, with legs one per line in three columns: trigger
          price / order price / qty; a trailing leg's trigger price is a whole
          sentence spanning the first two columns */}
      <OrderCard
        name={
          <SymbolName
            name={name}
            pick={{ exchange: head.exchange, symbol: head.symbol }}
          />
        }
        meta={fmtOrderTime(head.createdAt)}
        chips={
          <>
            <CardChip tone='accent'>{kindLabel}</CardChip>
            <DirectionChip dir={closeDirectionOf(head.positionSide)} />
            {whole === undefined ? null : (
              <CardChip>
                {whole ? t('perp-whole-position') : t('perp-partial-position')}
              </CardChip>
            )}
            <CardChip hint={platformHint}>{t('perp-hoko-monitored')}</CardChip>
            <ExchangeTag
              exchange={head.exchange}
              simulated={head.simulated}
              className={CHIP_SIZE}
            />
          </>
        }
        actions={
          actionable.length > 0 ? (
            <>
              {amendable.length > 0 ? (
                <CardButton
                  onClick={() => setAmending(true)}
                  disabled={cancel.isPending}
                >
                  {t('option-amend')}
                </CardButton>
              ) : null}
              <CardButton
                onClick={() =>
                  actionable.length > 1
                    ? setConfirming(true)
                    : cancel.cancelPlatformSide(actionable[0]?.id ?? '')
                }
                disabled={cancel.isPending}
              >
                {t('positions-cancel')}
              </CardButton>
            </>
          ) : undefined
        }
      >
        <CardFields cols={3}>
          {legs.map((l, i) => {
            const leg = legOf(l.kind);
            return (
              <Fragment key={l.id}>
                {isBreakevenBackstop(l) ? (
                  <CardField
                    span={2}
                    label={<BackstopName />}
                    value={backstopStateText(backstopPriceText(l))}
                  />
                ) : l.trailing ? (
                  <CardField
                    span={2}
                    label={legFieldLabel(leg, 'trigger', i)}
                    value={trailingNote(l) ?? '—'}
                  />
                ) : (
                  <>
                    <CardField
                      label={legFieldLabel(leg, 'trigger', i)}
                      value={
                        l.trigger?.price ? (
                          <>
                            {sourceShort(l)}{' '}
                            {fmtCellPrice(l.trigger.price, tick)}
                            {/* Effective line after the breakeven ratchet
                                lifted it, with the user's price while the
                                floor fires (reason in triggerLines) */}
                            <FloorTag
                              leg={l}
                              tick={tick}
                              className='font-normal'
                            />
                          </>
                        ) : (
                          '—'
                        )
                      }
                    />
                    <CardField
                      label={legFieldLabel(leg, 'price', i)}
                      value={execOf(l)}
                    />
                  </>
                )}
                <CardField
                  label={t('perp-ratio-size')}
                  value={qtyOf(l)}
                  align='end'
                />
              </Fragment>
            );
          })}
        </CardFields>
      </OrderCard>

      {/* Wide screens: table row (the nine-column version for the "止盈止损"
          (TP/SL) tab, aligned column by column with TPSL_COLS) */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid',
          TPSL_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            TPSL_COLS,
          )}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>
                <SymbolName
                  name={name}
                  pick={{ exchange: head.exchange, symbol: head.symbol }}
                />
              </span>
              {platformTag}
            </span>
            <ExchangeTag
              exchange={head.exchange}
              simulated={head.simulated}
              className='self-start'
            />
            {planNote}
          </span>
          <span className='text-[11px] text-muted-foreground'>
            {fmtOrderTime(head.createdAt)}
          </span>
          <span className={dirColor}>{dirLabel}</span>
          <TpslScopeCell whole={whole} kind={kindLabel} />
          <span className='flex min-w-0 items-center gap-1.5'>
            <TpslLegCell lines={triggerLines} tint />
            {amendable.length > 0 ? (
              <AmendIconButton
                onAmend={() => setAmending(true)}
                actionable
                unconfirmed={undefined}
                label={t('tpsl-edit-tp-sl')}
              />
            ) : null}
          </span>
          <span className='flex min-w-0 items-center gap-1.5'>
            <TpslLegCell
              lines={legs.map((l) => ({
                key: l.id,
                leg: lineLeg(l),
                // Absent execution = unreadable existing row (not "市价"
                // (Market), see execOf)
                ...(l.execution ? {} : { empty: true }),
                value: execOf(l),
              }))}
              tint
            />
          </span>
          <span className='min-w-0'>
            <TpslLegCell
              lines={legs.map((l) => ({
                key: l.id,
                leg: lineLeg(l),
                value: qtyOf(l),
              }))}
            />
          </span>
          {/* Order value: a ratio leg's base is the fill qty at that time, so
              no truthful number can be computed now; only legs watching a
              fixed batch qty (baseQty) can be computed */}
          <span className='min-w-0'>
            <TpslLegCell
              lines={legs.map((l) => ({
                key: l.id,
                leg: lineLeg(l),
                // The backstop closes "whatever is left", so base × price
                // isn't its value
                ...(sizeOf(l) !== undefined &&
                l.trigger?.price &&
                !isBreakevenBackstop(l)
                  ? {}
                  : { empty: true }),
                value:
                  sizeOf(l) !== undefined &&
                  l.trigger?.price &&
                  !isBreakevenBackstop(l) ? (
                    withUnit(
                      fmtOrderValue(l.trigger.price, String(sizeOf(l))),
                      quote,
                    )
                  ) : (
                    <span className='text-faint'>—</span>
                  ),
              }))}
            />
          </span>
          {/* Order status: printed once when the whole group shares it, per leg
              with leg names only when different; no ids (reasons in statusOf
              of PlanTpslGroupRow) */}
          <span className='min-w-0'>
            {legs.every((l) => statusOf(l) === statusOf(head)) ? (
              <span className='font-sans text-[11px] text-muted-foreground'>
                {statusOf(head)}
              </span>
            ) : (
              <TpslLegCell
                lines={legs.map((l) => ({
                  key: l.id,
                  leg: lineLeg(l),
                  value: (
                    <span className='font-sans text-[11px] text-muted-foreground'>
                      {statusOf(l)}
                    </span>
                  ),
                }))}
              />
            )}
          </span>
        </div>
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-2.5 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {actions}
        </span>
      </div>

      {amending &&
        (amendRow ? (
          <PerpRowTpslAmendDialog
            position={amendRow.position}
            exchange={head.exchange}
            tick={tick}
            targets={amendRow.targets}
            onClose={() => setAmending(false)}
          />
        ) : (
          <AmendConditionalDialog
            items={amendable}
            onClose={() => setAmending(false)}
          />
        ))}
      {/* Ask only with multiple legs: with one leg, "撤销" (Cancel) is just
          that leg, and another confirmation layer would be pointless */}
      {confirming && (
        <ModalSheet
          onClose={() => {
            if (!cancel.isPending) setConfirming(false);
          }}
          closable={!cancel.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('perp-cancel-these-n-protective-legs', {
                n: actionable.length,
              })}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {t('perp-they-placed-together-one-order-canceling')}
            </div>
            <ConfirmDetail
              rows={actionable.map(
                (l) =>
                  [
                    isBreakevenBackstop(l)
                      ? t('tpsl-breakeven-backstop')
                      : legOf(l.kind)
                        ? legShort(legOf(l.kind) as 'takeProfit')
                        : l.kind,
                    isBreakevenBackstop(l)
                      ? backstopStateText(backstopPriceText(l))
                      : l.trailing
                        ? (trailingNote(l) ?? '—')
                        : `${sourceShort(l)} ${fmtPrice(l.trigger?.price ?? '0', tick)} · ${qtyOf(l)}`,
                  ] as [string, string],
              )}
            />
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setConfirming(false)}
                disabled={cancel.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('positions-keep')}
              </button>
              <button
                type='button'
                disabled={cancel.isPending}
                onClick={() =>
                  cancel.cancelPlatformGroup(
                    actionable.map((l) => l.id),
                    { onSuccess: () => setConfirming(false) },
                  )
                }
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {cancel.isPending ? t('positions-canceling') : t('tpsl-cancel')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
    </div>
  );
}

/**
 * Exchange-side **position-level** protection order row (OKX oco/conditional
 * algos, Bitget preset tpsl rows — declared with the opening order, or placed
 * by the user in the exchange app).
 *
 * This is the third source in the "止盈止损" (TP/SL) sub-tab. It isn't in
 * `/positions/trigger-orders` (that list reads trigger-type plan orders) and
 * can only be expanded from the position row's `tpsl` array — otherwise, for
 * a position opened on OKX with attached TP/SL, this tab would show (0) while
 * the position row says "已设" (Set), and users would think the panel missed
 * an order and attach another set.
 *
 * **One row = one order** (`legs` is every leg under the same `orderId`,
 * grouped by the caller). Not a layout preference but an exchange fact:
 * cancel cancels the whole order, and amend sends both legs' target prices in
 * one request. One row per leg would make "cancel this TP" look like it
 * affects only that row, while the same order's SL actually goes too — and
 * nothing on the table could say so.
 *
 * Cancel/amend route per **order** (`orderId`), not mixed into the
 * exchangeSide / platformSide arrays: those each have their own ids and
 * endpoints, and mixing them would cancel nonexistent orders.
 */
function ExchangeTpslRow({
  position: p,
  exchange,
  legs,
  tick,
}: {
  position: PerpPanelPosition;
  exchange: ExchangeId;
  /**
   * All legs under the same exchange protection order (TP first, SL after, at
   * least one)
   */
  legs: PerpPanelTpslLeg[];
  tick: string | undefined;
}) {
  const { base, quote } = parsePerpSymbol(p.ref.symbol);
  const cancel = useCancelPerpPositionTpsl();
  const [amending, setAmending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const name = displaySymbol(p.ref.symbol);
  // At least one leg per group (the caller groups by orderId; empty groups
  // don't form rows); order-level fields come from the first leg
  const first = legs[0] as PerpPanelTpslLeg;
  const orderId = first.orderId;
  // The "方向" (Direction) column: protection legs of a long always close
  // long, of a short always close short; TP/SL moved to the order type column
  const { label: dirLabel, className: dirColor } = directionCell(
    closeDirectionOf(p.side),
  );
  /**
   * Coverage: when the exchange expresses it as "whole position" the qty is
   * absent. **Don't pass off the current position size** — that number
   * changes with adds/reductions, while this order covers "the whole position
   * at that time".
   */
  const quantity = legs.find((l) => l.quantity)?.quantity;
  const whole = quantity === undefined;
  /**
   * The two legs of one order share creation time and paused flag; when
   * absent the cell is "—", without passing off local time
   */
  const createdTs = legs.find((l) => l.createdTs)?.createdTs;
  const paused = legs.some((l) => l.paused);
  const legLabels = legs.map((l) => legShort(l.leg)).join(joinSep());
  /**
   * Whether this exchange can separately cancel protection orders attached
   * with an order (same criterion source as the server, see schemas)
   */
  const cancelBlocked = !canCancelAttachedPositionTpsl(exchange);

  const triggerLines = legs.map((l) => ({
    key: l.leg,
    leg: l.leg,
    value: triggerConditionNode(
      legTriggerUp(l.leg, p.side),
      l.triggerPrice,
      tick,
      triggerSourceShort(l.source),
    ),
  }));
  const priceLines = legs.map((l) => ({
    key: l.leg,
    leg: l.leg,
    value:
      l.execution === 'limit' && l.orderPrice ? (
        <>
          {fmtCellPrice(l.orderPrice, tick)}
          <span className='ml-1 text-faint'>{quote}</span>
        </>
      ) : (
        <span className='text-muted-foreground'>{t('order-market')}</span>
      ),
  }));
  /**
   * Order value = qty × that leg's trigger price, hence **one line per leg**
   * (the two legs' trigger prices differ, and a combined number could only be
   * made up). A whole-position order has no qty to multiply, so it honestly
   * says "全部仓位" (Whole position) — consistent with the exchange's own
   * expression and with the cell to the left.
   */
  const valueLines =
    quantity === undefined
      ? []
      : legs.map((l) => ({
          key: l.leg,
          leg: l.leg,
          value: withUnit(fmtOrderValue(l.triggerPrice, quantity), quote),
        }));
  const qtyCell = whole ? (
    <span className='text-muted-foreground'>{t('perp-whole-position')}</span>
  ) : (
    <>
      {fmtCellSize(quantity)}
      <span className='ml-1 text-faint'>{base}</span>
    </>
  );
  const valueCell = whole ? (
    <span className='text-muted-foreground'>{t('perp-whole-position')}</span>
  ) : (
    <TpslLegCell lines={valueLines} />
  );
  /**
   * "订单状态" (Order status): in flight is the only state, and the only fork
   * is the exchange marking it paused — which must be stated explicitly (same
   * as the plan order row's pausedTag: mixed in with normal rows, users would
   * think this position's protection is in effect).
   */
  const pausedHint = t('perp-exchange-has-paused-protective-order-not');
  const exchangeHint = t('tpsl-protection-order-submitted-main-order-placed');
  const cancelBlockedHint = cancelBlocked
    ? t('tpsl-v0-does-not-allow-canceling-protection', {
        v0: exchangeName(exchange),
      })
    : undefined;
  const statusCell = paused ? (
    <Hint className='block text-warning' text={pausedHint}>
      {t('misc-paused')}
    </Hint>
  ) : (
    <span className='text-muted-foreground'>{t('perp-waiting')}</span>
  );
  const exchangeTag = (
    <Hint
      className='ml-1.5 rounded-sm bg-secondary px-1 py-px font-normal text-[10px] text-muted-foreground'
      text={exchangeHint}
    >
      {t('perp-exchange')}
    </Hint>
  );
  const pausedTag = paused ? (
    <Hint
      className='ml-1.5 rounded-sm bg-warning/15 px-1 py-px font-normal text-[10px] text-warning'
      text={pausedHint}
    >
      {t('misc-paused')}
    </Hint>
  ) : null;
  /**
   * One pencil each in the trigger condition and order price columns: two
   * entries into **the same dialog** (both legs' trigger prices are in one
   * form), so users go in from whichever column they're on — trade-off
   * word-for-word as in the two TP/SL columns of the "限价|市价" (Limit|Market)
   * table.
   *
   * Only trigger prices can be amended on this order: order price / qty /
   * execution are the order's established shape, and changing them means a
   * different order (shown but locked in the dialog, see
   * PerpRowTpslAmendDialog).
   */
  const amendIcon = (
    <AmendIconButton
      onAmend={() => setAmending(true)}
      actionable
      unconfirmed={undefined}
      label={t('tpsl-edit-tp-sl')}
    />
  );
  const actions = (
    <>
      {/* The amend buttons of all three carriers in this tab read "修改"
          (Amend): the editable fields do differ by carrier (only trigger
          prices on this order, see above), but that's something to learn
          after opening the dialog; writing it on the button would make three
          rows in one tab look like three different operations */}
      <button
        type='button'
        disabled={cancel.isPending}
        onClick={() => setAmending(true)}
        className='text-primary hover:brightness-110 disabled:opacity-40'
      >
        {t('option-amend')}
      </button>
      {cancelBlockedHint ? (
        <Hint className='text-faint' text={cancelBlockedHint}>
          {t('tpsl-cannot-canceled-alone')}
        </Hint>
      ) : (
        <button
          type='button'
          disabled={cancel.isPending}
          onClick={() => setConfirming(true)}
          className='text-destructive hover:brightness-110 disabled:opacity-40'
        >
          {t('positions-cancel')}
        </button>
      )}
    </>
  );
  return (
    <div className='border-border/60 border-b last:border-0'>
      {/* Small screens: card (skeleton in OrderCard). Legs one per line in
          three columns: trigger price / order price / qty, with qty printed
          only once on the first line (two legs of one order share the same
          coverage) */}
      <OrderCard
        name={
          <SymbolName name={name} pick={{ exchange, symbol: p.ref.symbol }} />
        }
        meta={fmtOrderTime(createdTs ?? 0)}
        chips={
          <>
            <CardChip tone='accent'>{t('tpsl-tp-sl')}</CardChip>
            <DirectionChip dir={closeDirectionOf(p.side)} />
            <CardChip>
              {whole ? t('perp-whole-position') : t('perp-partial-position')}
            </CardChip>
            <MarginModeChip marginMode={p.marginMode} />
            <LeverageChip leverage={p.leverage} />
            {/* Carrier: exchange-side position-level protection order (reason
                as for exchangeTag) */}
            <CardChip hint={exchangeHint}>{t('perp-exchange')}</CardChip>
            <ExchangeTag
              exchange={exchange}
              simulated={p.simulated}
              className={CHIP_SIZE}
            />
            {paused ? (
              <CardChip tone='warning' hint={pausedHint}>
                {t('misc-paused')}
              </CardChip>
            ) : null}
          </>
        }
        actions={
          <>
            <CardButton
              onClick={() => setAmending(true)}
              disabled={cancel.isPending}
            >
              {t('option-amend')}
            </CardButton>
            {/* When this exchange can't cancel attached protection orders, the
                button is disabled with a reason rather than hidden: what users
                need to know is "why it can't be canceled", not "there's no
                cancel here" */}
            <CardButton
              onClick={() => setConfirming(true)}
              disabled={cancel.isPending}
              hint={cancelBlockedHint}
            >
              {t('positions-cancel')}
            </CardButton>
          </>
        }
      >
        <CardFields cols={3}>
          {legs.map((l, i) => (
            <Fragment key={l.leg}>
              <CardField
                label={legFieldLabel(l.leg, 'trigger', i)}
                value={
                  <>
                    {triggerSourceShort(l.source)}{' '}
                    {fmtCellPrice(l.triggerPrice, tick)}
                  </>
                }
              />
              <CardField
                label={legFieldLabel(l.leg, 'price', i)}
                value={priceLines[i]?.value}
              />
              {i > 0 ? (
                <span />
              ) : (
                <CardField
                  label={t('perp-order-size-base', { base })}
                  value={
                    whole ? t('perp-whole-position') : fmtCellSize(quantity)
                  }
                  align='end'
                />
              )}
            </Fragment>
          ))}
        </CardFields>
      </OrderCard>

      {/* Wide screens: table row (the nine-column version for the "止盈止损"
          (TP/SL) tab, aligned column by column with TPSL_COLS). The outer
          level cuts only two tracks, content + the actions column stuck to
          the right edge, same reason as ActiveOrderRow */}
      <div
        className={cn(
          'group hidden items-stretch gap-2 px-3 py-2.5 font-mono text-xs md:grid',
          TPSL_OUTER_COLS,
        )}
      >
        <div
          className={cn(
            'grid items-center gap-2 group-hover:bg-secondary/40',
            TPSL_COLS,
          )}
        >
          <span className='flex min-w-0 flex-col gap-0.5'>
            <span className='flex min-w-0 items-center font-semibold'>
              <span className='truncate'>
                <SymbolName
                  name={name}
                  pick={{ exchange, symbol: p.ref.symbol }}
                />
              </span>
              {exchangeTag}
              {pausedTag}
            </span>
            <span className='flex min-w-0 items-center gap-1.5'>
              <ExchangeTag
                exchange={exchange}
                simulated={p.simulated}
                className=''
              />
              <MarginModeBadge marginMode={p.marginMode} />
            </span>
          </span>
          <span className='text-[11px] text-muted-foreground'>
            {fmtOrderTime(createdTs ?? 0)}
          </span>
          <span className={dirColor}>{dirLabel}</span>
          <TpslScopeCell whole={whole} kind={t('tpsl-tp-sl')} />
          <span className='flex min-w-0 items-center gap-1.5'>
            <TpslLegCell lines={triggerLines} tint />
            {amendIcon}
          </span>
          <span className='flex min-w-0 items-center gap-1.5'>
            <TpslLegCell lines={priceLines} tint />
            {amendIcon}
          </span>
          <span className='truncate'>{qtyCell}</span>
          <span className='min-w-0 truncate'>{valueCell}</span>
          {/* Status only, no ids (reasons in statusOf of PlanTpslGroupRow) */}
          <span className='font-sans text-[11px]'>{statusCell}</span>
        </div>
        <span className='sticky right-0 z-20 -mr-3 flex items-center justify-end gap-2.5 bg-card py-2.5 pr-3 pl-2 font-sans text-[11px] group-hover:bg-row-hover'>
          {actions}
        </span>
      </div>

      {/* actions renders once in the small-screen card and once in the
          wide-screen row, but the dialog must be mounted only once */}
      {amending && (
        <PerpRowTpslAmendDialog
          position={p}
          exchange={exchange}
          tick={tick}
          targets={exchangeRowAmend(p, legs).targets}
          onClose={() => setAmending(false)}
        />
      )}
      {confirming && (
        <ModalSheet
          onClose={() => {
            if (!cancel.isPending) setConfirming(false);
          }}
          closable={!cancel.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('perp-cancel-v0-order', { v0: legLabels })}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {legs.length > 1
                ? t('perp-both-legs-sit-one-exchange-order')
                : t('tpsl-canceling-takes-protection-off-immediately-leaving')}
            </div>
            <ConfirmDetail
              rows={[
                [t('order-contract'), name],
                [
                  t('perp-exchange'),
                  `${exchangeName(exchange)}${tradeEnvSuffix(p.simulated)}`,
                ],
                ...legs.map(
                  (l) =>
                    [
                      t('perp-v0-trigger-price', { v0: legShort(l.leg) }),
                      `${triggerSourceShort(l.source)} ${fmtPrice(l.triggerPrice, tick)}`,
                    ] as [string, string],
                ),
                [
                  t('perp-order-size-col'),
                  quantity
                    ? `${fmtSize(quantity)} ${base}`
                    : t('perp-whole-position'),
                ],
              ]}
            />
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setConfirming(false)}
                disabled={cancel.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('positions-keep')}
              </button>
              <button
                type='button'
                disabled={cancel.isPending}
                onClick={() =>
                  cancel.mutate(
                    {
                      exchange,
                      accountId: p.accountId,
                      symbol: p.ref.symbol,
                      orderId,
                    },
                    { onSuccess: () => setConfirming(false) },
                  )
                }
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {cancel.isPending ? t('positions-canceling') : t('tpsl-cancel')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
    </div>
  );
}

// ---------- Panel ----------

type PanelTab = 'orders' | 'positions' | 'orderHistory' | 'fillHistory';

export function PerpPositionsPanel({
  onPickInstrument,
  initialTab,
  onCloseFloat,
}: {
  /**
   * Callback when a contract name in "当前委托" (Open orders) / "当前仓位"
   * (Open positions) is tapped: switches the upper half of the page (market
   * bar / order book / order panel) to this row's contract. This table is
   * **account-level and cross-exchange**, so the exchange comes along —
   * switching only the contract would have the order book look on another
   * exchange for a pair that may not even be listed there.
   *
   * Omitted = no linked order area, and contract names stay plain text (see
   * PickInstrumentContext).
   */
  onPickInstrument?: (exchange: ExchangeId, symbol: string) => void;
  /**
   * Which tab to land on at mount (initial value only, see
   * lib/trade-page-carry.ts); defaults to "当前委托" (Open orders)
   */
  initialTab?: PanelTab;
  /**
   * Given while the page floats this panel over the expanded chart: it fills
   * the box it's given, the rows scroll inside it, and the header gets a ×
   * calling this. Only styles change, so the open tab, loaded history pages
   * and an open dialog carry over between the two
   */
  onCloseFloat?: (() => void) | undefined;
} = {}) {
  const [tab, setTab] = useState<PanelTab>(initialTab ?? 'orders');
  /**
   * Sub-tab under "当前委托" (Open orders); switching main tabs doesn't reset
   * it (users come back to the same sub-tab)
   */
  const [sub, setSub] = useState<OrderSubTab>('plain');
  // A row type rather than a bare Position: the close dialog subscribes to the
  // live mark price using **this row's** simulated
  const [closing, setClosing] = useState<Row<PerpPanelPosition> | null>(null);
  const [amending, setAmending] = useState<Row<ActivityOrder> | null>(null);
  /**
   * The order row's "止盈止损" (TP/SL) dialog (amends the attached protection
   * declared with the order, see PerpOrderTpslDialog)
   */
  const [tpslEditing, setTpslEditing] = useState<Row<ActivityOrder> | null>(
    null,
  );
  /**
   * Attribution of history fills. Defaults to "仅本平台" (This platform only)
   * (definition unchanged), but **the toggle lives here** — it used to exist
   * only on the position management page, so positions closed in the exchange
   * app were never visible on this page, though the data had long been synced
   * into the DB. See the header comment of fill-attribution-toggle.tsx.
   */
  const [fillAttribution, setFillAttribution] =
    useState<FillAttribution>('hoko');

  const { positions, orders, planOrders, orderHistory, fillHistory } =
    usePerpActivity({
      fillAttribution,
      // Only the positions tab uses the 3s fast tier: other tabs don't show
      // position rows (#352)
      positionsFast: tab === 'positions',
    });
  // Same condition also subscribes to private pushes: invalidate the query as
  // soon as positions change, without waiting for the 3s tick (#353)
  useAccountPositionsStream(tab === 'positions');
  // Platform-side conditional orders (staged/trailing TP/SL legs, standalone
  // tracking orders): sorted by intent together with exchange-side plan orders
  // into the three sub-tabs "计划委托 / 止盈止损 / 移动/追踪委托" (Plan orders /
  // TP/SL / Trailing/tracking), fetched from the same endpoint as the position
  // management page (the two sides have different cancel entries, so merging
  // goes only as far as rendering)
  const platformTriggers = useActivityTriggerOrders('perp');
  const platformRows = platformTriggers.data?.platformSide ?? [];
  /**
   * Each side bucketed by sub-tab. The exchange side has only plan orders /
   * TP/SL (trailing has no exchange-side carrier); the platform side may have
   * all three. Bucketing is done once here and shared by tab counts, visible
   * contracts and rendering, so the three don't each write filter conditions
   * that drift apart someday.
   */
  const exchangeBy = {
    plan: planOrders.rows.filter((r) => planOrderSubTab(r.item) === 'plan'),
    tpsl: planOrders.rows.filter((r) => planOrderSubTab(r.item) === 'tpsl'),
    trail: [] as typeof planOrders.rows,
  };
  const platformBy = {
    plan: platformRows.filter((o) => platformOrderSubTab(o) === 'plan'),
    tpsl: platformRows.filter((o) => platformOrderSubTab(o) === 'tpsl'),
    trail: platformRows.filter((o) => platformOrderSubTab(o) === 'trail'),
  };
  /**
   * The platform side of the "止盈止损" (TP/SL) tab forms rows by **group**
   * (all legs placed by one order merged into one row, see
   * PlatformCondGroupRow). Grouping is done once here and shared by the tab
   * count and rendering — counting by leg while rendering by group would show
   * (4) on the tab with only 2 rows in the table.
   */
  const platformTpslGroups = groupPlatformCondByOrder(platformBy.tpsl);
  /**
   * Exchange-side reduce-only plan orders likewise form rows by **group**: the
   * TP and SL placed by a position attach are two independent orders, and
   * only the ledger's OCO group id can tell they were placed together (see
   * PlanTpslGroupRow / groupPlanTpslByOco). Grouped once here, shared by
   * counting and rendering.
   */
  const planTpslGroups = groupPlanTpslByOco(exchangeBy.tpsl);
  /**
   * The third source: exchange-side position-level protection legs (OKX
   * oco/conditional, Bitget tpsl), expanded from the position row's `tpsl`,
   * going only into the "止盈止损" (TP/SL) tab. Absent (not read) and empty
   * array (genuinely none) are both zero rows here — distinguishing the three
   * states is left to the position row; this tab doesn't conclude for it.
   *
   * **Grouped by order**: one order with two legs (`PositionTpslLeg.orderId`
   * identical on both legs) is a single order on the exchange — cancel cancels
   * all of it, and amend sends both legs' target prices in one request (see
   * amendPerpPositionTpslRequest). Previously one row per leg, one order took
   * two rows in the table, and canceling one row took the other along with no
   * way for users to tell from the table.
   *
   * Leg order within a group is fixed "TP first, SL after": these three columns
   * (trigger condition / order price / order value) are laid out per leg, and
   * if the order changed, the position users remembered from a glance ago
   * would no longer hold.
   */
  /** Position rows for matching a TP/SL-tab row to its position (row amend) */
  const positionItems = positions.rows.map((r) => r.item);
  const tpslOrders = positions.rows.flatMap(({ exchange, item: p }) =>
    groupPositionTpslByOrder(p.tpsl ?? []).map(({ orderId, legs }) => ({
      key: `pos:${exchange}:${p.ref.symbol}:${p.side}:${orderId}`,
      exchange,
      position: p,
      legs,
    })),
  );
  // Count = how many **rows** this tab has (not legs): the tab should say as
  // many as the rows users see when they open it
  const tpslTotal =
    planTpslGroups.length + platformTpslGroups.length + tpslOrders.length;
  /**
   * Total rows in the current trigger-order sub-tab (sum of three sources). An
   * empty table hides the horizontal scroll arrows and unsticks the header's
   * "操作" (Actions) cell (see ScrollXHints / ActionHeader), and the empty-state
   * check below reads this same value — written separately the two would drift
   * sooner or later into "showing the empty state yet still showing arrows".
   */
  const triggerRows =
    sub === 'plain'
      ? 0
      : sub === 'tpsl'
        ? tpslTotal
        : exchangeBy[sub].length + platformBy[sub].length;
  /**
   * Loading and truly empty look the same on the table (both a single Empty
   * row), so arrows and stickiness are both dropped
   */
  const triggerEmpty =
    (planOrders.isPending && platformTriggers.isPending) || triggerRows === 0;
  const reverse = useReversePerpPosition();
  /**
   * Each row's price decimals follow its own contract's tickSize: this table
   * spans exchanges and contracts, one row BTC (0.1), another ETH (0.01), which
   * shouldn't share one decimal count.
   *
   * **Only the current tab's** contracts are queried: querying all five tabs
   * together would exceed /perps/instruments' item cap (a few pages of history
   * is hundreds of rows), the excess gets dropped, and the current tab's
   * prices would instead degrade to the magnitude fallback. Requerying on tab
   * switch costs far less.
   */
  const visibleSymbols =
    tab === 'positions'
      ? positions.rows.map(({ exchange, item }) => ({
          exchange,
          symbol: item.ref.symbol,
        }))
      : tab === 'orders' && sub !== 'plain'
        ? [
            ...exchangeBy[sub].map(({ exchange, item }) => ({
              exchange,
              symbol: item.symbol,
            })),
            ...platformBy[sub].map((o) => ({
              exchange: o.exchange,
              symbol: o.symbol,
            })),
            ...(sub === 'tpsl'
              ? tpslOrders.map(({ exchange, position }) => ({
                  exchange,
                  symbol: position.ref.symbol,
                }))
              : []),
          ]
        : tab === 'fillHistory'
          ? fillHistory.rows.map(({ exchange, item }) => ({
              exchange,
              symbol: item.ref.symbol,
            }))
          : (tab === 'orders' ? orders : orderHistory).rows.map(
              ({ exchange, item }) => ({ exchange, symbol: item.ref.symbol }),
            );
  const tickOf = usePerpTickSizes(visibleSymbols);

  /**
   * Tab counts are given only for the two **in-flight** tabs.
   *
   * History is paginated, and `rows.length` is only "rows paged in so far" —
   * as a count it would show "历史委托 (50)" (Order history (50)), then (100)
   * after another page, and users would think data is growing. A real count
   * needs another count(*), and that number is useless for decisions.
   *
   * The "当前委托" (Open orders) count is the sum of the four sub-tabs: from the
   * main tab users should know how many orders they have resting in total,
   * not just the limit/market tab's number.
   */
  const subTabs: { key: OrderSubTab; label: string }[] = [
    {
      key: 'plain',
      label: t('perp-limit-market-length', { length: orders.rows.length }),
    },
    {
      key: 'plan',
      label: t('perp-trigger-orders-length', {
        length: exchangeBy.plan.length + platformBy.plan.length,
      }),
    },
    {
      key: 'tpsl',
      label: t('perp-tp-sl-length', { length: tpslTotal }),
    },
    {
      key: 'trail',
      label: t('perp-trailing-orders-length', {
        length: platformBy.trail.length,
      }),
    },
  ];
  const tabs = [
    {
      key: 'orders' as const,
      label: t('perp-open-orders-length', {
        length:
          // Same as tpslTotal: counted by rows, with platform-side TP/SL legs
          // already merged into groups
          orders.rows.length +
          planOrders.rows.length +
          platformBy.plan.length +
          platformTpslGroups.length +
          platformBy.trail.length +
          tpslOrders.length,
      }),
    },
    {
      key: 'positions' as const,
      label: t('perp-positions-length', { length: positions.rows.length }),
    },
    { key: 'orderHistory' as const, label: t('positions-order-history') },
    { key: 'fillHistory' as const, label: t('positions-trade-history') },
  ];

  // "更新于" (Updated) and the staleness check follow the data being viewed:
  // the three trigger-order sub-tabs read the conditional order sync
  // pipeline, not the ordinary orders'
  const active =
    tab === 'positions'
      ? positions
      : tab === 'orderHistory'
        ? orderHistory
        : tab === 'fillHistory'
          ? fillHistory
          : sub === 'plain'
            ? orders
            : planOrders;

  /**
   * Once data goes stale it reconciles on its own, no longer offering users a
   * banner to tap "立即同步" (Sync now). Only after it gives up (several rounds
   * without catching up) does the bar appear — then users really need to
   * know, and there's really something they can do.
   */
  const { sync, exhausted: syncExhausted } = usePerpAutoSync(active.stale);

  const floating = onCloseFloat !== undefined;

  return (
    <PickInstrumentContext.Provider value={onPickInstrument}>
      <div
        className={cn(
          'overflow-hidden rounded-lg border border-input bg-card',
          // The chart behind has the same background, and a shadow alone
          // barely shows on the dark theme: the border sets it apart
          floating &&
            'flex h-full flex-col border-muted-foreground/50 shadow-2xl',
        )}
      >
        <div className='flex shrink-0 items-center gap-3 border-input border-b px-3'>
          {/* Tabs scroll horizontally rather than wrap: English labels (Open
            orders / Conditional orders…) are more than twice as long as
            Chinese, and squeezed into one line on narrow screens each would
            wrap onto two or three lines, stretching the tab bar from 34px to
            80px. It gets its own scroll track, and the sync area on the right
            doesn't take part in the squeeze */}
          {/* The paging arrows at both ends come from TabScrollX: horizontal
            swiping used to have no visible handle, so the rightmost "历史委托
            / 历史成交" (Order history / Fill history) effectively didn't exist
            on narrow screens (details in that component) */}
          <TabScrollX
            className='min-w-0 flex-1'
            trackClassName='flex items-center gap-4'
          >
            {tabs.map((item) => (
              <button
                key={item.key}
                type='button'
                onClick={() => setTab(item.key)}
                className={cn(
                  'tap-h shrink-0 whitespace-nowrap border-b-2 py-2.5 text-[13px] transition-colors',
                  tab === item.key
                    ? 'border-primary font-semibold text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground',
                )}
              >
                {item.label}
              </button>
            ))}
          </TabScrollX>
          <span className='flex shrink-0 items-center gap-2 text-[11px] text-faint'>
            {/* "12s 后更新" (Updating in 12s) is as wide as the "更新于 x 秒前"
              (Updated x seconds ago) it replaced, still taking a hundred-plus
              pixels on narrow screens and leaving only one and a half tabs
              visible. On phones the "同步" (Sync) button takes priority and this
              segment yields (still shown on desktop) */}
            <SyncCountdown
              className='max-sm:hidden'
              syncedAt={active.syncedAt}
              syncing={sync.isPending}
            />
            <button
              type='button'
              onClick={() => sync.mutate()}
              disabled={sync.isPending}
              className='tap-h text-primary hover:brightness-110 disabled:opacity-40'
            >
              {sync.isPending ? t('perp-syncing') : t('perp-sync')}
            </button>
            {onCloseFloat ? (
              <button
                type='button'
                aria-label={t('perp-chart-close-activity')}
                onClick={onCloseFloat}
                className='tap-area text-muted-foreground hover:text-foreground'
              >
                <X size={14} />
              </button>
            ) : null}
          </span>
        </div>

        {/* Always there, so floating the panel doesn't remount the tables */}
        <div
          className={cn(
            floating &&
              'scrollbar-styled min-h-0 flex-1 overflow-y-auto overscroll-contain',
          )}
        >
          <StaleBar
            show={syncExhausted}
            syncedAt={active.syncedAt}
            onSync={() => sync.mutate()}
            syncing={sync.isPending}
          />

          {tab === 'orders' && (
            /* Sub-tabs: a pill-style segmented control, distinguishing the level
           from the main tabs' underline style. Scroll horizontally rather than
           wrap, same reason as the main tabs (English labels are more than
           twice as long) */
            <TabScrollX
              className='border-input border-b px-3 py-2'
              trackClassName='flex gap-1 text-[11px]'
            >
              {subTabs.map((item) => (
                <button
                  key={item.key}
                  type='button'
                  onClick={() => setSub(item.key)}
                  className={cn(
                    // 28px on touch, same as the Origin toggle / page-size select
                    // in this tab's toolbar
                    'pointer-coarse:min-h-7 shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 transition-colors',
                    sub === item.key
                      ? 'bg-secondary font-semibold text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {item.label}
                </button>
              ))}
            </TabScrollX>
          )}

          {tab === 'orders' && sub === 'plain' ? (
            <>
              <ErrorBars errors={orders.errors} />
              {/* 11 columns don't fit normal viewport width, so scroll
              horizontally rather than truncate numbers, see the note on
              ACTIVE_ORDER_CONTENT_COLS; the header must scroll with the rows,
              so it shares one min-w container with them. ScrollXHints handles
              the restyled scrollbar and the two direction arrows: both are
              hints of "where else there is to look", restyled rather than
              hidden (same trade-off as scrollbar-none). min-w and the header
              only apply at md and up: small screens render cards (see
              OrderCard) and shouldn't get a scrollbar from the table width */}
              <ScrollXHints
                actionWidth={ACTIVE_ORDER_ACTION_W}
                empty={orders.isPending || orders.rows.length === 0}
              >
                <div className='md:min-w-[1580px]'>
                  <div
                    data-scroll-header
                    className={cn(
                      'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
                      ACTIVE_ORDER_OUTER_COLS,
                    )}
                  >
                    <div
                      className={cn(
                        'grid items-center gap-2',
                        ACTIVE_ORDER_CONTENT_COLS,
                      )}
                    >
                      <span>{t('misc-instrument')}</span>
                      <span>{t('option-placed')}</span>
                      <span>{t('option-side')}</span>
                      <span>{t('order-order-type')}</span>
                      <span>{t('order-order-price')}</span>
                      <span>{t('perp-filled-size-order-size')}</span>
                      <span>{t('perp-filled-value-order-value')}</span>
                      <span>{t('perp-tp-sl-trigger-price')}</span>
                      <span>{t('perp-tp-sl-order-price')}</span>
                      <span>{t('order-reduce-only')}</span>
                      <span>{t('option-status-id')}</span>
                    </div>
                    <ActionHeader
                      sticky={!orders.isPending && orders.rows.length > 0}
                    />
                  </div>
                  {orders.isPending ? (
                    <Empty text={t('shell-loading')} />
                  ) : orders.rows.length === 0 ? (
                    <Empty
                      text={emptyText(
                        t('positions-no-orders-flight'),
                        orders.errors,
                      )}
                    />
                  ) : (
                    orders.rows.map(({ exchange, item: o }) => {
                      // Isolated/cross + leverage badge: prefer the order's own
                      // frozen values, falling back to matching against the
                      // position snapshot only for history rows without them, see
                      // orderLeverageBadge
                      const badge = orderLeverageBadge(
                        o,
                        matchOrderPosition(o, exchange, positions.rows),
                      );
                      return (
                        <ActiveOrderRow
                          key={o.localOrderId}
                          order={o}
                          exchange={exchange}
                          simulated={o.simulated}
                          tick={tickOf(exchange, o.ref.symbol)}
                          {...badge}
                          onAmend={() => setAmending({ exchange, item: o })}
                          onTpsl={() => setTpslEditing({ exchange, item: o })}
                        />
                      );
                    })
                  )}
                </div>
              </ScrollXHints>
              <LoadMore
                hasMore={orders.hasMore}
                loading={orders.isLoadingMore}
                onLoad={orders.loadMore}
              />
            </>
          ) : tab === 'orders' && sub !== 'plain' ? (
            <>
              <ErrorBars errors={planOrders.errors} />
              {platformTriggers.data?.truncated && (
                <div className='border-warning/30 border-b bg-warning/8 px-3 py-2 text-[11px] text-warning'>
                  {t('positions-too-many-conditional-orders-list-showing')}
                </div>
              )}
              {/* The "计划委托" (Plan orders) tab's header and rows are **a
              different set** (nine columns, see PLAN_ORDER_COLS): four more
              columns than the other two tabs (order time / order value /
              attached TP/SL / status id), which don't fit normal viewport
              width, so header and rows share one min-w container and scroll
              horizontally together (like the open orders table; min-w only
              applies at md and up, small screens render cards) */}
              <TriggerTableShell sub={sub} empty={triggerEmpty}>
                {sub === 'plan' ? (
                  <div
                    data-scroll-header
                    className={cn(
                      'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
                      PLAN_ORDER_OUTER_COLS,
                    )}
                  >
                    <div
                      className={cn('grid items-center gap-2', PLAN_ORDER_COLS)}
                    >
                      <span>{t('misc-instrument')}</span>
                      <span>{t('option-placed')}</span>
                      <span>{t('option-side')}</span>
                      <span>{t('perp-trigger-price')}</span>
                      <span>{t('perp-order-price-after-trigger')}</span>
                      <span>{t('perp-order-size-col')}</span>
                      <span>{t('perp-order-value')}</span>
                      <span>{t('perp-tp-sl-trigger-price')}</span>
                      <span>{t('option-status-id')}</span>
                    </div>
                    <ActionHeader sticky={!triggerEmpty} />
                  </div>
                ) : sub === 'tpsl' ? (
                  <div
                    data-scroll-header
                    className={cn(
                      'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
                      TPSL_OUTER_COLS,
                    )}
                  >
                    <div className={cn('grid items-center gap-2', TPSL_COLS)}>
                      <span>{t('misc-instrument')}</span>
                      <span>{t('option-placed')}</span>
                      <span>{t('perp-order-side')}</span>
                      <span>{t('order-order-type')}</span>
                      <span>{t('option-trigger')}</span>
                      <span>{t('tpsl-order-price')}</span>
                      <span>{t('perp-order-size-col')}</span>
                      <span>{t('perp-order-value')}</span>
                      <span>{t('perp-status')}</span>
                    </div>
                    <ActionHeader sticky={!triggerEmpty} />
                  </div>
                ) : (
                  <div
                    data-scroll-header
                    className={cn(
                      'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
                      PLAN_ORDER_OUTER_COLS,
                    )}
                  >
                    <div className={cn('grid items-center gap-2', TRAIL_COLS)}>
                      <span>{t('misc-instrument')}</span>
                      <span>{t('option-placed')}</span>
                      <span>{t('perp-order-side')}</span>
                      <span>{t('perp-trail-offset')}</span>
                      <span>{t('tpsl-order-price')}</span>
                      <span>{t('perp-trigger-price')}</span>
                      <span>{t('order-quantity')}</span>
                      <span>{t('order-reduce-only')}</span>
                      <span>{t('tpsl-tp-sl')}</span>
                      <span>{t('order-status')}</span>
                    </div>
                    <ActionHeader sticky={!triggerEmpty} />
                  </div>
                )}
                {planOrders.isPending && platformTriggers.isPending ? (
                  <Empty text={t('shell-loading')} />
                ) : triggerRows === 0 ? (
                  <Empty
                    text={emptyText(
                      sub === 'plan'
                        ? t('perp-no-trigger-orders')
                        : sub === 'tpsl'
                          ? t('perp-no-tp-sl-orders')
                          : t('perp-no-trailing-orders'),
                      planOrders.errors,
                    )}
                  />
                ) : (
                  <>
                    {/* The exchange side of the "止盈止损" (TP/SL) tab renders by
                    **group** (the two reduce-only plan orders placed by one
                    attach merged into one row, see PlanTpslGroupRow); the
                    "计划委托" (Plan orders) tab is still one order per row */}
                    {sub === 'tpsl'
                      ? planTpslGroups.map((g) => (
                          <PlanTpslGroupRow
                            key={`pl-${g.key}`}
                            legs={g.legs}
                            rowAmend={planRowAmend(positionItems, g.legs)}
                            exchange={g.exchange}
                            tick={tickOf(
                              g.exchange,
                              (g.legs[0] as PerpPlanOrder).symbol,
                            )}
                          />
                        ))
                      : exchangeBy[sub].map(({ exchange, item: o }) => (
                          <PlanOrderRow
                            key={`${exchange}-${o.planOrderId}`}
                            order={o}
                            exchange={exchange}
                            simulated={o.simulated}
                            tick={tickOf(exchange, o.symbol)}
                          />
                        ))}
                    {/* The "止盈止损" (TP/SL) tab renders by **group** (all legs
                    placed by one order merged into one row, see
                    PlatformCondGroupRow); the other two tabs are still one leg
                    per row — their columns are all single-value, and merging
                    would silently drop the other legs' numbers in the group */}
                    {sub === 'tpsl'
                      ? platformTpslGroups.map((g) => (
                          <PlatformCondGroupRow
                            key={`pf-${g.key}`}
                            legs={g.legs}
                            positionQty={platformLegsPositionQty(
                              positionItems,
                              g.legs,
                            )}
                            rowAmendOf={(legs) =>
                              platformRowAmend(positionItems, legs)
                            }
                            tick={tickOf(
                              (g.legs[0] as ConditionalOrderView).exchange,
                              (g.legs[0] as ConditionalOrderView).symbol,
                            )}
                          />
                        ))
                      : platformBy[sub].map((o) => (
                          <PlatformCondRow
                            key={`pf-${o.id}`}
                            item={o}
                            tick={tickOf(o.exchange, o.symbol)}
                            layout={sub === 'plan' ? 'plan' : 'trail'}
                          />
                        ))}
                    {sub === 'tpsl' &&
                      tpslOrders.map((row) => (
                        <ExchangeTpslRow
                          key={row.key}
                          position={row.position}
                          exchange={row.exchange}
                          legs={row.legs}
                          tick={tickOf(row.exchange, row.position.ref.symbol)}
                        />
                      ))}
                  </>
                )}
              </TriggerTableShell>
              <LoadMore
                hasMore={planOrders.hasMore}
                loading={planOrders.isLoadingMore}
                onLoad={planOrders.loadMore}
              />
            </>
          ) : tab === 'positions' ? (
            <>
              <ErrorBars errors={positions.errors} />
              {/* Header and rows share one min-w container and move together when
              scrolling horizontally (like the open orders table).
              min-w only applies at md and up: small screens render cards and
              shouldn't get a scrollbar from the table width (and hence no
              arrows — ScrollXHints shows them based on actual overflow). */}
              <ScrollXHints
                actionWidth={POSITION_ACTION_W}
                empty={positions.isPending || positions.rows.length === 0}
              >
                <div className={POSITION_MIN_W}>
                  <div
                    data-scroll-header
                    className={cn(
                      'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
                      POSITION_OUTER_COLS,
                    )}
                  >
                    <div
                      className={cn(
                        'grid items-center gap-2',
                        POSITION_CONTENT_COLS,
                      )}
                    >
                      <span>{t('misc-instrument')}</span>
                      <span>{t('positions-position-size')}</span>
                      {/* Each half of the merged header has its own
                        explanation: the two lines of this cell are two
                        different prices, and one sentence can't explain two
                        numbers. The vertical bar stays outside both triggers
                        — it's a separator belonging to neither side */}
                      <span>
                        <LabelHint text={ENTRY_PRICE_HINT}>
                          {t('perp-avg-entry-price')}
                        </LabelHint>
                        {' | '}
                        <LabelHint text={MARK_PRICE_HINT}>
                          {t('perp-mark-price-merged-header')}
                        </LabelHint>
                      </span>
                      <span>
                        <LabelHint text={LIQ_PRICE_HINT}>
                          {t('perp-estimated-liquidation-price')}
                        </LabelHint>
                      </span>
                      <span>
                        <LabelHint text={MARGIN_HINT}>
                          {t('perp-margin')}
                        </LabelHint>
                      </span>
                      <span>{t('perp-unrealized-pnl-roe')}</span>
                      <span>{t('positions-realized-pnl')}</span>
                    </div>
                    <ActionHeader
                      sticky={!positions.isPending && positions.rows.length > 0}
                    />
                  </div>
                  {positions.isPending ? (
                    <Empty text={t('shell-loading')} />
                  ) : positions.rows.length === 0 ? (
                    <Empty
                      text={emptyText(
                        t('perp-no-open-perp-positions'),
                        positions.errors,
                      )}
                    />
                  ) : (
                    positions.rows.map(({ exchange, item: p }) => (
                      <PositionRow
                        key={positionRowKey(exchange, p)}
                        position={p}
                        exchange={exchange}
                        simulated={p.simulated}
                        tick={tickOf(exchange, p.ref.symbol)}
                        onClose={() => setClosing({ exchange, item: p })}
                        onReverse={({ onSuccess }) =>
                          reverse.mutate(reverseRequestOf(p, exchange), {
                            onSuccess,
                          })
                        }
                        reversing={
                          reverse.isPending &&
                          reverse.variables?.exchange === exchange &&
                          reverse.variables?.symbol === p.ref.symbol
                        }
                        stale={positions.stale}
                        onGoConditional={() => {
                          setTab('orders');
                          setSub('tpsl');
                        }}
                      />
                    ))
                  )}
                </div>
              </ScrollXHints>
            </>
          ) : tab === 'orderHistory' ? (
            <>
              <ErrorBars errors={orderHistory.errors} />
              <PageSizeBar
                left={<OrderHistoryScopeNote />}
                pageSize={orderHistory.rows.length > 0}
              />
              <div
                className={cn(
                  'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
                  ORDER_COLS,
                )}
              >
                <span>{t('misc-instrument')}</span>
                <span className='text-right'>{t('order-side')}</span>
                <span className='text-right'>{t('positions-type')}</span>
                <span className='text-right'>{t('order-order-price')}</span>
                <span className='text-right'>{t('order-quantity')}</span>
                <span className='text-right'>{t('perp-filled-done')}</span>
                <span className='text-right'>{t('order-filled-at')}</span>
                <span className='text-right'>{t('order-status')}</span>
              </div>
              {orderHistory.isPending ? (
                <Empty text={t('shell-loading')} />
              ) : orderHistory.rows.length === 0 ? (
                <Empty
                  text={emptyText(
                    t('positions-no-order-history'),
                    orderHistory.errors,
                  )}
                />
              ) : (
                orderHistory.rows.map(({ exchange, item: o }) => (
                  /* No onAmend = history row: the last column shows the final
                   state rather than cancel/amend buttons */
                  <OrderRow
                    key={o.localOrderId}
                    order={o}
                    exchange={exchange}
                    simulated={o.simulated}
                    tick={tickOf(exchange, o.ref.symbol)}
                  />
                ))
              )}
              <LoadMore
                hasMore={orderHistory.hasMore}
                loading={orderHistory.isLoadingMore}
                onLoad={orderHistory.loadMore}
              />
            </>
          ) : (
            <>
              <ErrorBars errors={fillHistory.errors} />
              <PageSizeBar
                left={
                  <FillAttributionToggle
                    value={fillAttribution}
                    onChange={setFillAttribution}
                  />
                }
                pageSize={fillHistory.rows.length > 0}
              />
              <div
                className={cn(
                  'hidden gap-2 border-input border-b px-3 py-2 text-[11px] text-faint md:grid',
                  FILL_COLS,
                )}
              >
                <span>{t('misc-instrument')}</span>
                <span className='text-right'>{t('order-side')}</span>
                <span className='text-right'>{t('order-fill-price')}</span>
                <span className='text-right'>{t('order-quantity')}</span>
                <span className='text-right'>{t('order-fee')}</span>
                <span className='text-right'>{t('perp-time')}</span>
              </div>
              {fillHistory.isPending ? (
                <Empty text={t('shell-loading')} />
              ) : fillHistory.rows.length === 0 ? (
                <Empty
                  text={emptyText(
                    t('positions-no-trade-history'),
                    fillHistory.errors,
                  )}
                />
              ) : (
                fillHistory.rows.map(({ exchange, item: f }) => (
                  <FillRow
                    key={`${exchange}-${f.fillId}`}
                    fill={f}
                    exchange={exchange}
                    simulated={f.simulated}
                    tick={tickOf(exchange, f.ref.symbol)}
                  />
                ))
              )}
              <LoadMore
                hasMore={fillHistory.hasMore}
                loading={fillHistory.isLoadingMore}
                onLoad={fillHistory.loadMore}
              />
            </>
          )}
        </div>

        {closing ? (
          <ClosePerpPositionDialog
            position={closing.item}
            exchange={closing.exchange}
            simulated={closing.item.simulated}
            onClose={() => setClosing(null)}
          />
        ) : null}
        {amending ? (
          <AmendOrderDialog
            order={amending.item}
            exchange={amending.exchange}
            onClose={() => setAmending(null)}
          />
        ) : null}
        {tpslEditing ? (
          <PerpOrderTpslDialog
            // The list polls every 10s: while the dialog is open, use the
            // latest snapshot (keep up with legs changed elsewhere)
            order={
              orders.rows.find(
                (r) => r.item.localOrderId === tpslEditing.item.localOrderId,
              )?.item ?? tpslEditing.item
            }
            exchange={tpslEditing.exchange}
            tick={tickOf(tpslEditing.exchange, tpslEditing.item.ref.symbol)}
            leverage={
              orderLeverageBadge(
                tpslEditing.item,
                matchOrderPosition(
                  tpslEditing.item,
                  tpslEditing.exchange,
                  positions.rows,
                ),
              ).leverage
            }
            onClose={() => setTpslEditing(null)}
          />
        ) : null}
      </div>
    </PickInstrumentContext.Provider>
  );
}
