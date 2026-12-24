import type {
  ActivityFill,
  ActivityOrder,
  ConditionalOrderView,
  InstrumentRef,
} from '@hoko/schemas';
import { displaySymbol } from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { type ReactNode, useState } from 'react';
import {
  CardChip,
  CardField,
  CardFields,
  CHIP_SIZE,
  ExchangeTag,
  OrderCard,
} from '@/components/activity-layout';
import { ConfirmDetail } from '@/components/confirm-detail';
import { DisabledHint, Hint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import { TradeNoteEntry } from '@/components/trade-note';
import { t } from '@/i18n';
import { useCancelActivityOrder } from '@/lib/activity-actions';
import {
  CONDITIONAL_STATUS_TEXT,
  conditionalFailReason,
  conditionalKindText,
  conditionalQtyBrief,
  conditionalTriggerBrief,
} from '@/lib/conditional-rows';
import { EXCHANGES } from '@/lib/exchanges';
import { parseOptionSymbol } from '@/lib/option-format';
import { fmtTime } from '@/lib/time-format';
import { useGoToTradePage } from '@/lib/trade-page-carry';

/**
 * Cross-product "历史委托 / 历史成交" (Order history / Trade history)
 * tables: the option page's bottom panel and the position management page's
 * "历史" (History) tab share one rendering.
 *
 * Sharing works because rows are already unified on the server
 * (`ActivityOrder` / `ActivityFill`, see `packages/schemas/src/activity.ts`),
 * each carrying `ref.marketType`. The only per-product fork here is **how
 * the contract name is written** — perps are `BTCUSDT`, options
 * `BTC-27MAR26-70000-C`; the other columns (side, quantity, price, time)
 * mean exactly the same for both.
 */

const EXCHANGE_NAMES: Record<string, string> = Object.fromEntries(
  EXCHANGES.map((e) => [e.id, e.name]),
);

const STATUS_TEXT: Record<ActivityOrder['status'], string> = {
  pending: t('order-open'),
  open: t('order-open'),
  partiallyFilled: t('order-partially-filled'),
  filled: t('order-filled'),
  canceled: t('order-canceled'),
  rejected: t('order-rejected'),
  expired: t('order-expired'),
};

/**
 * The **nature of the fill/order** as labeled by the exchange. Three of the
 * four kinds mean "you didn't click this yourself" — exactly the one thing
 * users want to know when asking "how did my position disappear". Before,
 * this whole dimension had no mapping, so liquidation, ADL, expiry
 * settlement and user-initiated closes looked identical on the panel.
 *
 * `normal` **gets no badge**: an ordinary fill is the default case, and
 * labeling it too would drown the three kinds that really need to be seen.
 * Absent (upstream didn't say) gets none either — if we don't know, say
 * nothing.
 */
const EXEC_KIND_LABEL: Record<string, { text: string; tone: string }> = {
  trigger: { text: t('order-trigger-fired'), tone: 'text-muted-foreground' },
  liquidation: { text: t('order-liquidated'), tone: 'text-destructive' },
  adl: { text: t('order-auto-deleveraged'), tone: 'text-warning' },
  delivery: { text: t('order-settled-expiry'), tone: 'text-muted-foreground' },
};

const EXEC_KIND_HINT: Record<string, string> = {
  trigger: t('order-fired-conditional-order-held-exchange-trigger'),
  liquidation: t('order-margin-ran-out-exchange-force-closed'),
  adl: t('order-counterparty-went-bankrupt-so-exchange-auto'),
  delivery: t('order-contract-expired-settled-settlement-price'),
};

export function ExecKindTag({ kind }: { kind?: string }) {
  const label = kind ? EXEC_KIND_LABEL[kind] : undefined;
  if (!label) return null;
  return (
    <Hint
      className={`block font-sans text-[10px] ${label.tone}`}
      text={EXEC_KIND_HINT[kind as string] ?? ''}
    >
      {label.text}
    </Hint>
  );
}

/**
 * "Who sent this order".
 *
 * Only `exchange` gets a badge — it's the kind this change brought back:
 * the execution order the **exchange itself** generates when Hoko's
 * exchange-side TP/SL / plan order triggers. Before, it wasn't stored at
 * all: the user's stop-loss closed the position, yet order history had not
 * a single row.
 *
 * `engine` (placed by this platform) is labeled too: it likewise isn't
 * clicked by the user, but we sent it and its cancel/amend entries match
 * ordinary orders, so the wording must differ from exchange-placed.
 */
export function OrderOriginTag({
  origin,
  triggerLeg,
}: {
  origin: ActivityOrder['origin'];
  /**
   * The Hoko-monitored TP / SL leg that placed it (engine rows only, from
   * the api): named outright, since a limit stop that rests unfilled must
   * read as the stop, not as "some strategy order" (2026-12-19)
   */
  triggerLeg?: ActivityOrder['triggerLeg'];
}) {
  if (origin === 'user') return null;
  if (origin === 'engine' && triggerLeg) {
    return (
      <Hint
        className='block font-sans text-[10px] text-warning'
        text={t(
          triggerLeg === 'tp'
            ? 'order-placed-hoko-when-take-profit-fired'
            : 'order-placed-hoko-when-stop-loss-fired',
        )}
      >
        {t(triggerLeg === 'tp' ? 'tpsl-tp-triggered' : 'tpsl-sl-triggered')}
      </Hint>
    );
  }
  return (
    <Hint
      className='block font-sans text-[10px] text-muted-foreground'
      text={
        origin === 'exchange'
          ? t('order-conditional-order-set-here-held-exchange')
          : t('order-placed-hoko-when-one-strategy-legs')
      }
    >
      {origin === 'exchange'
        ? t('order-placed-exchange')
        : t('order-placed-strategy')}
    </Hint>
  );
}

// Definition lives in lib/time-format; re-exported here as is so existing
// imports don't change
export { fmtTime };

/**
 * Unit after the price. These tables are **cross-product**, so three
 * margin bases appear in the same column: perps and spot in the quote
 * currency (`BTC-USDT-PERP` → USDT), options split into coin-margined
 * (premium in the underlying coin) and USDT-margined (in USD; see
 * parseOptionSymbol in lib/option-format). Without units, 0.0715 and
 * 79,061.6 crammed into one column don't read as two kinds of money.
 *
 * If it can't be parsed, return an empty string and show the bare number —
 * better one unit missing than one unit wrong.
 */
function priceUnit(ref: InstrumentRef): string {
  if (ref.marketType === 'option') return parseOptionSymbol(ref.symbol).unit;
  return ref.symbol.split('-')[1] ?? '';
}

function withUnit(value: string, unit: string): string {
  return unit ? `${value} ${unit}` : value;
}

/**
 * The "委托价" (Order price) column (shared by open orders and order
 * history).
 *
 * Market orders have no order price, so the main value stays "市价"
 * (Market) rather than passing off the avg fill price as the order price —
 * but **the fill price is a number to reconcile**, and the market-order cell
 * used to have no number at all. So the avg fill price is shown truthfully
 * as a second line, labeled "成交" (Filled), so it isn't read as a price the
 * user entered.
 *
 * Limit orders show the second line only when the avg fill price
 * **differs** from the order price: when filled exactly at the order price,
 * writing the same number twice is just noise.
 */
function OrderPriceCell({ order: o }: { order: ActivityOrder }) {
  const unit = priceUnit(o.ref);
  const avg =
    o.avgFillPrice &&
    Number(o.avgFillPrice) > 0 &&
    (o.price === undefined || Number(o.avgFillPrice) !== Number(o.price))
      ? o.avgFillPrice
      : undefined;
  return (
    <td className='py-2.5 pr-3 text-right'>
      <div>
        {o.type === 'market'
          ? t('order-market')
          : o.price
            ? withUnit(o.price, unit)
            : '—'}
      </div>
      {avg && (
        <div className='text-[10px] text-faint'>
          {t('order-filled-price', { price: withUnit(avg, unit) })}
        </div>
      )}
    </td>
  );
}

/**
 * Contract name + source exchange. Product only affects how the first line
 * is written: perps fold into `BTCUSDT`, options keep the exchange's full
 * contract name (expiry and strike are information to read; abbreviating
 * them deletes information).
 */
export function Instrument({
  ref: r,
  simulated,
  after,
}: {
  ref: InstrumentRef;
  simulated: boolean;
  /** After the name on the first line (the trade-note icon, #1984) */
  after?: ReactNode;
}) {
  return (
    <>
      <div className='font-semibold'>
        {r.marketType === 'perp' ? displaySymbol(r.symbol) : r.symbol}
        {after}
      </div>
      <div className='font-sans text-[10px] text-faint'>
        {EXCHANGE_NAMES[r.exchange] ?? r.exchange}
        <span className='ml-1'>
          {r.marketType === 'perp'
            ? t('order-perp')
            : r.marketType === 'option'
              ? t('shell-options')
              : t('order-spot')}
        </span>
        {simulated && (
          <span className='ml-1 font-semibold text-warning'>
            {t('shell-demo')}
          </span>
        )}
      </div>
    </>
  );
}

/**
 * The trade-note icon of a history order row (#1984): shown when the order
 * has a note, editable on its own layer; no "add" entry on history (write it
 * on the position, or while the order is open)
 */
function OrderNoteEntry({
  order: o,
  className,
}: {
  order: ActivityOrder;
  className?: string;
}) {
  return (
    <TradeNoteEntry
      opensEditor
      notes={o.note ? [o.note] : undefined}
      target={{ kind: 'order', orderId: o.localOrderId }}
      subtitle={cardName(o.ref)}
      facts={orderNoteFacts(o)}
      className={className}
    />
  );
}

/**
 * The order's key figures above the note editor: order price (or "市价"),
 * size, value. Values carry their unit — the price unit is the quote /
 * premium currency, the size unit the perp's base (options keep the raw
 * size, as the history table does). Market orders take the avg fill price
 * as the value basis, like the order tables
 */
function orderNoteFacts(o: ActivityOrder) {
  const unit = priceUnit(o.ref);
  const base =
    o.ref.marketType === 'perp' ? (o.ref.symbol.split('-')[0] ?? '') : '';
  const basis = o.type === 'market' ? o.avgFillPrice : o.price;
  const value = Number(basis) * Number(o.quantity);
  const dp = unit === 'USDT' || unit === 'USD' || unit === 'USDC' ? 2 : 6;
  return [
    {
      label: t('trade-note-fact-order-price'),
      value:
        o.type === 'market'
          ? t('order-market')
          : o.price
            ? withUnit(o.price, unit)
            : '—',
    },
    {
      label: t('trade-note-fact-order-qty'),
      value: withUnit(o.quantity, base),
    },
    {
      label: t('trade-note-fact-order-value'),
      value:
        Number.isFinite(value) && value > 0
          ? withUnit(
              // Truncated, not rounded (display rule across the app)
              (Math.trunc(value * 10 ** dp) / 10 ** dp).toLocaleString(
                'en-US',
                { maximumFractionDigits: dp },
              ),
              unit,
            )
          : '—',
    },
  ];
}

/**
 * Short product name (for the card tag row; in tables it comes from the
 * second line of `Instrument`)
 */
function marketTypeText(r: InstrumentRef): string {
  return r.marketType === 'perp'
    ? t('order-perp')
    : r.marketType === 'option'
      ? t('shell-options')
      : t('order-spot');
}

/**
 * Instrument name in the card title row: perps fold into BTCUSDT, options
 * keep the full contract name (same as `Instrument`)
 */
function cardName(r: InstrumentRef): string {
  return r.marketType === 'perp' ? displaySymbol(r.symbol) : r.symbol;
}

/**
 * Small-screen row shape for the two history tables: one row = one card
 * (skeleton in `OrderCard`, the same as the option panel's "当前委托 / 当前
 * 仓位" (Open orders / Positions) and the perp panel's four subtabs).
 *
 * Previously these two tables were tables on small screens too — a
 * `min-w-130` horizontally scrolling table squeezed into 375px with fill
 * time and status off screen; while neighboring tabs in the same group were
 * already cards, so switching tabs meant switching reading styles.
 *
 * Read-only, so no bottom button row (leaving `OrderCard`'s `actions` empty
 * omits the row). `nameOwnLine`: an option contract code beside the order
 * time would get its strike and C/P truncated.
 */
function HistoryCard({
  ref: r,
  simulated,
  time,
  chips,
  nameAfter,
  children,
}: {
  ref: InstrumentRef;
  simulated: boolean;
  time: number;
  chips: ReactNode;
  /** After the name (the trade-note icon, #1984) */
  nameAfter?: ReactNode;
  children: ReactNode;
}) {
  return (
    <OrderCard
      name={
        <>
          {cardName(r)}
          {nameAfter}
        </>
      }
      nameOwnLine
      meta={fmtTime(time)}
      chips={
        <>
          {chips}
          <CardChip>{marketTypeText(r)}</CardChip>
          <ExchangeTag
            exchange={r.exchange}
            simulated={simulated}
            className={CHIP_SIZE}
          />
        </>
      }
    >
      {children}
    </OrderCard>
  );
}

/**
 * Buy / sell chip (shared by both cards, colored like that table column)
 */
function SideChip({ side }: { side: 'buy' | 'sell' }) {
  return (
    <CardChip tone={side === 'buy' ? 'up' : 'down'}>
      {side === 'buy' ? t('order-buy') : t('order-sell')}
    </CardChip>
  );
}

/**
 * Shell for the activity tables. Column widths, row height, borders and
 * font size live here — the position management page's conditional order
 * table uses this shell too: if two tables under one tab each drew their
 * own, users would read "two modules" rather than "two kinds of orders for
 * the same thing".
 *
 * The pagination trio is optional: conditional orders aren't paginated
 * (over 200 shows a truncation notice).
 */
export function TableShell({
  head,
  children,
  cards,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  head: ReactNode;
  children: ReactNode;
  /**
   * The small-screen version (card list). If given, it replaces the table
   * below md and the table is hidden entirely; if not, both breakpoints show
   * the table (the position page's conditional order table hasn't moved to
   * cards yet).
   */
  cards?: ReactNode;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}) {
  return (
    <div>
      {/* Small screens render cards (see `cards`) and no table at all —
          `min-w-130` would force a horizontal scroll at 375px, and cards
          shouldn't scroll anyway */}
      <div className={cn('overflow-x-auto', cards && 'hidden md:block')}>
        <table className='w-full min-w-130 text-left text-xs'>
          <thead>
            <tr className='border-border border-b text-[11px] text-muted-foreground'>
              {head}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </div>
      {cards && <div className='md:hidden'>{cards}</div>}
      {/* "加载更多" (Load more): cursor-pagination entry, disappears on the
          last page (same shape as the two trading panels) */}
      {hasMore && onLoadMore && (
        <div className='border-border/60 border-t px-3 py-2.5 text-center'>
          <button
            type='button'
            onClick={onLoadMore}
            disabled={loadingMore}
            className='text-[12px] text-primary hover:brightness-110 disabled:opacity-40'
          >
            {loadingMore ? t('shell-loading') : t('order-load-more')}
          </button>
        </div>
      )}
    </div>
  );
}

export interface PagedTableProps {
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}

/**
 * Open orders (cross-product), with cancel.
 *
 * Cancel doesn't need "a per-product reimplementation": both paths take
 * **exactly the same input shape** (`{exchange, symbol, orderId}`) and
 * differ only in which endpoint they hit, and `ref.marketType` is on the
 * row — the dispatcher is in `lib/activity-actions.ts`; this only asks "are
 * you sure".
 *
 * Confirmation is required: cancel is irreversible, and unlike the trading
 * page this page has no market data or order panel for context; the user
 * likely spotted this row among dozens on screen. The dialog restates
 * contract, side, price and filled quantity so they can double-check before
 * canceling.
 */
export function OpenOrdersTable({
  rows,
  ...paging
}: { rows: ActivityOrder[] } & PagedTableProps) {
  const cancel = useCancelActivityOrder();
  const goToTradePage = useGoToTradePage();
  const [confirming, setConfirming] = useState<ActivityOrder | null>(null);
  return (
    <TableShell
      {...paging}
      head={
        <>
          <th className='py-2 pr-3 font-normal'>{t('misc-instrument')}</th>
          <th className='py-2 pr-3 font-normal'>{t('order-side')}</th>
          <th className='py-2 pr-3 text-right font-normal'>
            {t('order-order-price')}
          </th>
          <th className='py-2 pr-3 text-right font-normal'>
            {t('order-filled-total')}
          </th>
          <th className='py-2 pr-3 font-normal'>{t('order-status')}</th>
          <th className='py-2 pr-3 text-right font-normal'>
            {t('order-submitted')}
          </th>
          <th className='py-2 text-right font-normal'>{t('order-actions')}</th>
        </>
      }
    >
      {rows.map((o) => (
        <tr
          key={o.localOrderId}
          className='border-border/60 border-b font-mono text-[11px]'
        >
          <td className='py-2.5 pr-3'>
            <Instrument ref={o.ref} simulated={o.simulated} />
            {/* Amending stays on the trading page: it needs the order book,
                tick and available balance to fill in a new price, which this
                page doesn't have. **Navigate carrying this order's contract**
                (see lib/trade-page-carry.ts) — landing on the default
                contract makes the hop pointless, and the user has to find it
                again in a dropdown of hundreds. Closing is different; it's
                done entirely on this page */}
            <button
              type='button'
              onClick={() => goToTradePage(o.ref)}
              className='font-sans text-[10px] text-primary'
            >
              {t('order-amend-trading-page')}
            </button>
          </td>
          <td className='py-2.5 pr-3 font-sans'>
            <span className={o.side === 'buy' ? 'text-up' : 'text-down'}>
              {o.side === 'buy' ? t('order-buy') : t('order-sell')}
            </span>
            {o.reduceOnly && (
              <span className='ml-1 text-[10px] text-faint'>
                {t('order-reduce-only')}
              </span>
            )}
            {/* Orders that haven't reached the exchange can't be canceled or
                amended; label it truthfully so users don't go to the trading
                page for nothing */}
            {!o.hasExchangeId && (
              <Hint
                className='block text-[10px] text-warning'
                text={t('order-exchange-has-not-acknowledged-order-yet')}
              >
                {t('order-flight')}
              </Hint>
            )}
          </td>
          <OrderPriceCell order={o} />
          <td className='py-2.5 pr-3 text-right'>
            {o.filledQuantity} / {o.quantity}
          </td>
          <td className='py-2.5 pr-3 font-sans text-muted-foreground'>
            {STATUS_TEXT[o.status]}
          </td>
          <td className='py-2.5 pr-3 text-right'>{fmtTime(o.createdTs)}</td>
          <td className='py-2.5 text-right font-sans'>
            <DisabledHint
              text={
                o.hasExchangeId
                  ? undefined
                  : t('order-exchange-has-not-acknowledged-order-yet-so')
              }
            >
              <button
                type='button'
                // Can't cancel before the order reaches the exchange: there's
                // nothing to cancel exchange-side, and sending a made-up id
                // would only cancel someone else's (see the contract comment
                // on hasExchangeId)
                disabled={!o.hasExchangeId || cancel.isPending}
                onClick={() => setConfirming(o)}
                className='text-destructive hover:brightness-110 disabled:opacity-40'
              >
                {t('order-cancel-order-action')}
              </button>
            </DisabledHint>
          </td>
        </tr>
      ))}
      <CancelOrderDialog
        order={confirming}
        pending={cancel.isPending}
        onClose={() => setConfirming(null)}
        onConfirm={(o) => cancel.cancel(o, () => setConfirming(null))}
      />
    </TableShell>
  );
}

/**
 * Cancel confirmation. Content is portaled to body, so being inside the
 * table doesn't affect positioning. Can't be closed while the request is in
 * progress — otherwise users would think they called off the cancel.
 * Small screens use ModalSheet (bottom Sheet), the same shape as the
 * amend/close form dialogs
 */
function CancelOrderDialog({
  order,
  pending,
  onClose,
  onConfirm,
}: {
  order: ActivityOrder | null;
  pending: boolean;
  onClose: () => void;
  onConfirm: (o: ActivityOrder) => void;
}) {
  if (!order) return null;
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
          {t('order-cancel-order-confirm')}
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {t('order-order-stop-waiting-fill-anything-already')}
        </div>
        <ConfirmDetail
          rows={[
            [
              t('order-contract'),
              `${
                order.ref.marketType === 'perp'
                  ? displaySymbol(order.ref.symbol)
                  : order.ref.symbol
              } · ${EXCHANGE_NAMES[order.ref.exchange] ?? order.ref.exchange}`,
            ],
            [
              t('order-side-price'),
              `${order.side === 'buy' ? t('order-buy') : t('order-sell')} ${
                order.type === 'market'
                  ? t('order-market')
                  : order.price
                    ? withUnit(order.price, priceUnit(order.ref))
                    : '—'
              }`,
            ],
            [
              t('order-filled-total-done'),
              `${order.filledQuantity} / ${order.quantity}`,
            ],
          ]}
        />
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={pending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-keep-order')}
          </button>
          <button
            type='button'
            disabled={pending}
            onClick={() => onConfirm(order)}
            className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
          >
            {pending ? t('order-canceling') : t('order-cancel-order')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}

/**
 * A **terminated conditional order** row in history (wide screens).
 *
 * It shares the table's six columns with order rows, but three cells can't
 * be filled, and **must not be padded with defaults**:
 * - "方向" (Side): a conditional order's buy/sell side is buried in the spec
 *   and the contract has no such dimension (tp/sl legs only have the
 *   protected position's side), so write "—"; the type is conveyed by the
 *   badge under the instrument cell.
 * - "委托价" (Order price): it never became an order, so there's no order
 *   price. This cell shows the **trigger condition** instead, prefixed with
 *   "触发" (Trigger) — without that word, `0.05` would read as a price that
 *   was posted.
 * - "成交 / 委托" (Filled / Ordered): fills are always 0 (nothing was
 *   placed); only the order quantity is written.
 */
function ConditionalHistoryRow({ leg: l }: { leg: ConditionalOrderView }) {
  const cond = conditionalTriggerBrief(l);
  const reason = conditionalFailReason(l);
  return (
    <tr className='border-border/60 border-b font-mono text-[11px]'>
      <td className='py-2.5 pr-3'>
        <Instrument
          ref={{
            exchange: l.exchange,
            marketType: l.marketType,
            symbol: l.symbol,
          }}
          simulated={l.simulated}
        />
        <span className='block font-sans text-[10px] text-muted-foreground'>
          {conditionalKindText(l)}
        </span>
      </td>
      <td className='py-2.5 pr-3 font-sans text-muted-foreground'>—</td>
      <td className='py-2.5 pr-3 text-right'>
        {cond
          ? t('tpsl-trigger-cond', { cond })
          : l.triggerAt !== undefined
            ? fmtTime(l.triggerAt)
            : '—'}
      </td>
      <td className='py-2.5 pr-3 text-right'>{conditionalQtyBrief(l)}</td>
      <td className='py-2.5 pr-3 font-sans'>
        <span
          className={
            l.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'
          }
        >
          {CONDITIONAL_STATUS_TEXT[l.status]}
        </span>
        {reason && (
          <span className='block text-[10px] text-faint'>{reason}</span>
        )}
      </td>
      <td className='py-2.5 text-right'>{fmtTime(l.createdAt)}</td>
    </tr>
  );
}

/**
 * Same as above, the small-screen card (field definitions identical word
 * for word)
 */
function ConditionalHistoryCard({ leg: l }: { leg: ConditionalOrderView }) {
  const cond = conditionalTriggerBrief(l);
  const reason = conditionalFailReason(l);
  return (
    <div className='border-border/60 border-b last:border-0'>
      <HistoryCard
        ref={{
          exchange: l.exchange,
          marketType: l.marketType,
          symbol: l.symbol,
        }}
        simulated={l.simulated}
        time={l.createdAt}
        chips={
          <>
            <CardChip tone='accent'>{conditionalKindText(l)}</CardChip>
            <CardChip tone={l.status === 'failed' ? 'danger' : 'neutral'}>
              {CONDITIONAL_STATUS_TEXT[l.status]}
            </CardChip>
          </>
        }
      >
        <CardFields>
          <CardField
            label={t('option-trigger')}
            value={
              cond ?? (l.triggerAt !== undefined ? fmtTime(l.triggerAt) : '—')
            }
            wrap
          />
          <CardField
            label={t('order-quantity')}
            value={conditionalQtyBrief(l)}
            align='end'
          />
          {reason && (
            <CardField label={t('tpsl-reason')} value={reason} span={2} wrap />
          )}
        </CardFields>
      </HistoryCard>
    </div>
  );
}

/**
 * Order history: terminal-state rows. Fill progress is "filled / ordered"
 * rather than a percentage — how many contracts filled before cancel is a
 * number to reconcile
 */
export function OrderHistoryTable({
  rows,
  conditionals = [],
  highlightOrderId,
  ...paging
}: {
  rows: ActivityOrder[];
  /**
   * **Terminated conditional orders** (plan orders rejected on trigger,
   * those that expired untriggered, those canceled by the user),
   * **interleaved with order rows into one timeline**. The server has
   * already merged this page by the same sort key (see
   * activity.listActivityOrderHistory); here we just reorder by submit time.
   *
   * Why not a separate table: users ask "what happened to that order of
   * mine", and the answer is on the timeline — moving the ones that never
   * placed into another table makes them line up times across two tables
   * themselves.
   */
  conditionals?: ConditionalOrderView[];
  /**
   * The row to locate when arriving from positions/review (local order id).
   * On match it's highlighted and scrolled into view — without it, a user
   * clicking "平仓委托" (Close order) lands on a table of dozens of rows and
   * has to search row by row.
   */
  highlightOrderId?: string;
} & PagedTableProps) {
  /**
   * The highlighted row must scroll into view, but cards and table rows are
   * **mounted in the DOM at the same time** (each shown at its breakpoint).
   * `offsetParent === null` means this copy is the `display:none` one right
   * now — without that check, the hidden one would also get a
   * scrollIntoView.
   */
  const scrollHere = (el: HTMLElement | null) => {
    // block:'nearest' — don't drag the whole page vertically (same trade-off
    // as the comment on the option panel tabs: only bring this row into
    // view)
    if (el && el.offsetParent !== null) el.scrollIntoView({ block: 'nearest' });
  };
  /**
   * Merge the two kinds of rows into one timeline: the key matches the
   * server cursor `(submit time, id)`; only with both sides in the same
   * order won't "all conditional orders pile up at the end of this page".
   */
  const items = [
    ...rows.map((o) => ({ ts: o.createdTs, id: o.localOrderId, order: o })),
    ...conditionals.map((c) => ({ ts: c.createdAt, id: c.id, cond: c })),
  ].sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return (
    <TableShell
      {...paging}
      cards={items.map((it) => {
        if ('cond' in it)
          return <ConditionalHistoryCard key={it.id} leg={it.cond} />;
        const o = it.order;
        const unit = priceUnit(o.ref);
        return (
          <div
            key={o.localOrderId}
            ref={o.localOrderId === highlightOrderId ? scrollHere : undefined}
            className={cn(
              'border-border/60 border-b last:border-0',
              o.localOrderId === highlightOrderId && 'bg-primary/10',
            )}
          >
            <HistoryCard
              ref={o.ref}
              simulated={o.simulated}
              time={o.createdTs}
              nameAfter={<OrderNoteEntry order={o} className='ml-2' />}
              chips={
                <>
                  <SideChip side={o.side} />
                  <CardChip
                    tone={o.status === 'rejected' ? 'danger' : 'neutral'}
                  >
                    {STATUS_TEXT[o.status]}
                  </CardChip>
                  {o.reduceOnly && (
                    <CardChip>{t('order-reduce-only')}</CardChip>
                  )}
                  <OrderOriginTag origin={o.origin} triggerLeg={o.triggerLeg} />
                  <ExecKindTag kind={o.kind} />
                </>
              }
            >
              <CardFields>
                <CardField
                  label={t('order-order-price')}
                  value={
                    o.type === 'market'
                      ? t('order-market')
                      : o.price
                        ? withUnit(o.price, unit)
                        : '—'
                  }
                />
                <CardField
                  label={t('tpsl-avg-fill-price')}
                  value={
                    o.avgFillPrice && Number(o.avgFillPrice) > 0
                      ? withUnit(o.avgFillPrice, unit)
                      : '—'
                  }
                  align='end'
                />
                <CardField
                  label={t('option-filled-size')}
                  value={o.filledQuantity}
                />
                <CardField
                  label={t('perp-order-size-col')}
                  value={o.quantity}
                  align='end'
                />
              </CardFields>
            </HistoryCard>
          </div>
        );
      })}
      head={
        <>
          <th className='py-2 pr-3 font-normal'>{t('misc-instrument')}</th>
          <th className='py-2 pr-3 font-normal'>{t('order-side')}</th>
          <th className='py-2 pr-3 text-right font-normal'>
            {t('order-order-price')}
          </th>
          <th className='py-2 pr-3 text-right font-normal'>
            {t('order-filled-total')}
          </th>
          <th className='py-2 pr-3 font-normal'>{t('order-status')}</th>
          <th className='py-2 text-right font-normal'>
            {t('order-submitted')}
          </th>
        </>
      }
    >
      {items.map((it) => {
        if ('cond' in it)
          return <ConditionalHistoryRow key={it.id} leg={it.cond} />;
        const o = it.order;
        return (
          <tr
            key={o.localOrderId}
            ref={o.localOrderId === highlightOrderId ? scrollHere : undefined}
            className={cn(
              'border-border/60 border-b font-mono text-[11px]',
              o.localOrderId === highlightOrderId && 'bg-primary/10',
            )}
          >
            <td className='py-2.5 pr-3'>
              <Instrument
                ref={o.ref}
                simulated={o.simulated}
                after={<OrderNoteEntry order={o} className='ml-1.5' />}
              />
              <OrderOriginTag origin={o.origin} triggerLeg={o.triggerLeg} />
              <ExecKindTag kind={o.kind} />
            </td>
            <td className='py-2.5 pr-3 font-sans'>
              <span className={o.side === 'buy' ? 'text-up' : 'text-down'}>
                {o.side === 'buy' ? t('order-buy') : t('order-sell')}
              </span>
              {o.reduceOnly && (
                <span className='ml-1 text-[10px] text-faint'>
                  {t('order-reduce-only')}
                </span>
              )}
            </td>
            <OrderPriceCell order={o} />
            <td className='py-2.5 pr-3 text-right'>
              {o.filledQuantity} / {o.quantity}
            </td>
            <td className='py-2.5 pr-3 font-sans'>
              <span
                className={
                  o.status === 'filled'
                    ? 'text-foreground'
                    : o.status === 'rejected'
                      ? 'text-destructive'
                      : 'text-muted-foreground'
                }
              >
                {STATUS_TEXT[o.status]}
              </span>
            </td>
            <td className='py-2.5 text-right'>{fmtTime(o.createdTs)}</td>
          </tr>
        );
      })}
    </TableShell>
  );
}

/**
 * Badge for fills from other clients (shared by the perp panel and this
 * file's fill table).
 *
 * Rows with `source='external'` must be **recognizable**: they're orders
 * the user placed in the exchange App; Hoko has no matching order row, they
 * can't be opened for details, and they don't take part in this platform's
 * strategy attribution. Unlabeled, users would think they placed these in
 * Hoko and go looking for an order that doesn't exist.
 */
export function ExternalFillTag({
  source,
}: {
  source: ActivityFill['source'];
}) {
  if (source !== 'external') return null;
  return (
    <Hint
      className='block font-sans text-[10px] text-warning'
      text={t('order-fill-came-from-exchange-side-placed')}
    >
      {t('order-exchange-side')}
    </Hint>
  );
}

/**
 * Trade history table (shared by the option panel bottom and the position
 * management page)
 */
export function FillHistoryTable({
  rows,
  ...paging
}: { rows: ActivityFill[] } & PagedTableProps) {
  return (
    <TableShell
      {...paging}
      cards={rows.map((f) => (
        <div
          key={`${f.ref.exchange}:${f.ref.symbol}:${f.fillId}`}
          className='border-border/60 border-b last:border-0'
        >
          <HistoryCard
            ref={f.ref}
            simulated={f.simulated}
            time={f.ts}
            chips={
              <>
                <SideChip side={f.side} />
                <CardChip>
                  {f.liquidity === 'maker' ? 'Maker' : 'Taker'}
                </CardChip>
                <ExternalFillTag source={f.source} />
                <ExecKindTag kind={f.kind} />
              </>
            }
          >
            <CardFields>
              <CardField
                label={t('order-fill-price')}
                value={withUnit(f.price, priceUnit(f.ref))}
              />
              <CardField
                label={t('order-quantity')}
                value={f.quantity}
                align='end'
              />
              {/* Fees are uniformly "outflow positive" (normalized in the
                  adapter layer); a negative value is a fee kickback, sign
                  kept */}
              <CardField
                label={t('order-fee')}
                value={`${f.fee} ${f.feeCurrency}`}
              />
            </CardFields>
          </HistoryCard>
        </div>
      ))}
      head={
        <>
          <th className='py-2 pr-3 font-normal'>{t('misc-instrument')}</th>
          <th className='py-2 pr-3 font-normal'>{t('order-side')}</th>
          <th className='py-2 pr-3 text-right font-normal'>
            {t('order-fill-price')}
          </th>
          <th className='py-2 pr-3 text-right font-normal'>
            {t('order-quantity')}
          </th>
          <th className='py-2 pr-3 text-right font-normal'>{t('order-fee')}</th>
          <th className='py-2 text-right font-normal'>
            {t('order-filled-at')}
          </th>
        </>
      }
    >
      {rows.map((f) => (
        <tr
          key={`${f.ref.exchange}:${f.ref.symbol}:${f.fillId}`}
          className='border-border/60 border-b font-mono text-[11px]'
        >
          <td className='py-2.5 pr-3'>
            <Instrument ref={f.ref} simulated={f.simulated} />
            <ExternalFillTag source={f.source} />
            <ExecKindTag kind={f.kind} />
          </td>
          <td className='py-2.5 pr-3 font-sans'>
            <span className={f.side === 'buy' ? 'text-up' : 'text-down'}>
              {f.side === 'buy' ? t('order-buy') : t('order-sell')}
            </span>
            <span className='ml-1 text-[10px] text-faint'>
              {f.liquidity === 'maker' ? 'Maker' : 'Taker'}
            </span>
          </td>
          <td className='py-2.5 pr-3 text-right'>
            {withUnit(f.price, priceUnit(f.ref))}
          </td>
          <td className='py-2.5 pr-3 text-right'>{f.quantity}</td>
          {/* Fees are uniformly "outflow positive" (normalized in the adapter
              layer); a negative value is a fee kickback, sign kept */}
          <td className='py-2.5 pr-3 text-right'>
            {f.fee} {f.feeCurrency}
          </td>
          <td className='py-2.5 text-right'>{fmtTime(f.ts)}</td>
        </tr>
      ))}
    </TableShell>
  );
}
