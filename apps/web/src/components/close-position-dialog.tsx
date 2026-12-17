import type { Position } from '@hoko/schemas';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { FillablePrice } from '@/components/fillable-price';
import { ModalSheet } from '@/components/modal-sheet';
import { InfoTip } from '@/components/stat-row';
import {
  useOptionBook,
  useOptionInstrument,
  useOptionQuote,
  useOptionWholeContracts,
} from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { snapToStep, snapToStepAtLeastOne } from '@/lib/grid';
import { rebaseTypedQty } from '@/lib/option-close-qty';
import {
  decStr,
  fmtMarkPx,
  fmtPx,
  fmtQty,
  fmtSignedPnl,
  isBullishOnUnderlying,
  parseOptionSymbol,
} from '@/lib/option-format';
import {
  useAmendOptionOrder,
  useCancelOptionOrder,
  type useCloseOptionPosition,
} from '@/lib/option-orders';
import {
  type AccountOrder,
  approxPnlUsdText,
  unfilledBase,
} from '@/lib/option-position-close';
import {
  fallbackPriceStep,
  optionPriceStep,
  optionPriceStepBelow,
} from '@/lib/option-tick';
import { decimalsOf } from '@/lib/price-format';
import { truncTo } from '@/lib/truncate';

/**
 * Close dialog (the "平仓" (Close) entry on the current positions panel):
 * a limit close with price + quantity.
 *
 * Why a form rather than a one-line confirm: option books are thin with
 * wide spreads, so posting at the opposite best price often isn't the exit
 * price the user wants; and partial close (bank half first) is one of the
 * most common option actions, which an "OK/Cancel" confirm can't express.
 *
 * What's posted here is a limit order: until filled it sits in "当前委托"
 * (Open orders), cancelable and amendable, and may rest unfilled. Closing
 * immediately goes through the row's "市价全平" (Market close all) (same
 * mutation with execution=market), not this dialog — the two paths have
 * different semantics, and mixing them in one dialog would leave users
 * unsure which they clicked.
 */

const PERCENTS = [0, 25, 50, 75, 100];

export function ClosePositionDialog({
  position: p,
  exchangeName,
  pendingOrders = [],
  close,
  onClose,
}: {
  /**
   * Carries its owning account (#830): the close is sent for this row's
   * account
   */
  position: Position & { accountId: string };
  exchangeName: string;
  /**
   * Resting close orders of this position (same account, see
   * `pendingCloseOrders`). Their unfilled quantity is taken and can't be
   * closed again: posting it too would exceed the position and be rejected
   * by the exchange with 51018 (options can't go net short). Listed in the
   * dialog with "改为此价" (Move to this price) / cancel, so a fully taken
   * position is handled here instead of in "当前委托" (Open orders).
   */
  pendingOrders?: AccountOrder[];
  /**
   * The mutation instance held by the panel: success/failure notices go
   * through global toasts; the dialog only builds params and closes
   */
  close: ReturnType<typeof useCloseOptionPosition>;
  onClose: () => void;
}) {
  const s = parseOptionSymbol(p.ref.symbol);
  // Closing a long sells, closing a short buys — the opposite best price
  // follows as best bid / best ask
  const closeSide = p.side === 'long' ? 'sell' : 'buy';

  /** The position carries a contract count (sent along with the close) */
  const hasLots = Number(p.contracts) > 0;
  /**
   * The form counts in 张 only where a lot is a whole number of contracts
   * (`lotsAreWholeContracts`, same unit as the position row and the TP/SL
   * dialog); Deribit (lot 0.1 of a 1-coin contract) counts in coin rather
   * than "0.1 张". Instrument rules not loaded yet → the old rule.
   */
  const whole = useOptionWholeContracts(p.ref.exchange, p.ref.symbol);
  const showLots = hasLots && whole !== false;
  const held = showLots ? Number(p.contracts) : Number(p.quantity);
  const qtyUnit = showLots ? t('order-contracts-unit') : s.asset;
  /** Base per contract, from the position snapshot itself */
  const contractBase = hasLots ? Number(p.quantity) / Number(p.contracts) : 1;
  /** One form unit = how much base (1 when the form counts in coin) */
  const multiplier = showLots ? contractBase : 1;
  /**
   * Resting-order quantity converted to display units (contracts or base),
   * same basis as position size
   */
  const pendingCloseBase = pendingOrders.reduce(
    (sum, o) => sum + unfilledBase(o),
    0,
  );
  const pendingQty = pendingCloseBase > 0 ? pendingCloseBase / multiplier : 0;
  /**
   * Closable cap this time = position − resting-order quantity; form
   * quantities are always based on it
   */
  const rawTotal = held - pendingQty;
  /**
   * Float residue converges to 0 (same as the panel's `fullyPending`): an
   * order placed for 3 with 2 filled leaves 0.03 − 0.02 = 0.00999…98 base,
   * i.e. 1e-17 contracts "closable" — the warning below then never showed,
   * and the dialog just sat at quantity 0 with no explanation.
   */
  const total = rawTotal < 1e-9 ? 0 : rawTotal;
  const noneClosable = pendingQty > 0 && total <= 0;

  const instQ = useOptionInstrument(p.ref.exchange, p.ref.symbol);
  const inst = instQ.data;
  const tickStr = inst?.tickSize;
  /**
   * **Base** step: the smallest tier in the instrument table. Only used for
   * display decimals — option steps vary by price band, and snapping a
   * high-priced order price to this tier yields prices the exchange
   * rejects (see optionPriceStep). Taking decimals from the base tier is
   * safe: coarser tiers never have more digits, so `toFixed` won't cut
   * significant digits.
   */
  const baseStep =
    Number(tickStr) > 0 ? Number(tickStr) : fallbackPriceStep(s.unit);
  const priceDp = decimalsOf(
    tickStr && Number(tickStr) > 0 ? tickStr : String(baseStep),
  );
  /**
   * The step applicable at a price: changes with the entered price, hence a
   * function rather than a constant. useCallback keeps the dependency of
   * the prefill effect below stable.
   */
  const stepAt = useCallback(
    (v: number) => optionPriceStep(inst, v, baseStep),
    [inst, baseStep],
  );
  /**
   * Distance of one step down (threshold prices go to the finer tier; see
   * optionPriceStepBelow)
   */
  const stepBelow = (v: number) => optionPriceStepBelow(inst, v, baseStep);
  // Quantity step: the exchange counts in base and the panel shows
  // contracts, so convert back to contracts
  const lotBase = Number(inst?.lotSize);
  const qtyStep =
    lotBase > 0
      ? showLots
        ? lotBase / multiplier
        : lotBase
      : Number.isInteger(total)
        ? 1
        : 0.0001;
  const qtyDp = decimalsOf(decStr(qtyStep));

  // The book is only for the opposite best price and the reference price
  // for "预计收益" (Est. PnL); unavailable doesn't block closing (price can
  // be entered manually)
  const bookQ = useOptionBook(p.ref.exchange, p.ref.symbol);
  const levels = closeSide === 'sell' ? bookQ.data?.bids : bookQ.data?.asks;
  const counterPx = levels?.[0]?.[0];

  const uid = useId();
  const [price, setPrice] = useState('');
  // Once the user touches the price, market data no longer overwrites it:
  // having a value mid-typing wiped by the 3s poll is the most annoying
  // interaction
  const [priceTouched, setPriceTouched] = useState(false);
  const [qty, setQtyRaw] = useState(() => decStr(total));
  // Same rule as the price: once the user sets a quantity, the closable cap
  // changing underneath no longer overwrites it
  const [qtyTouched, setQtyTouched] = useState(false);
  const setQty = (v: string) => {
    setQtyTouched(true);
    setQtyRaw(v);
  };
  /**
   * Follow the closable cap until the user touches the quantity: canceling
   * a listed order (below) frees quantity only after the order list
   * refetches, and a dialog that opened with nothing closable would
   * otherwise stay at 0 with the submit button disabled.
   */
  useEffect(() => {
    if (!qtyTouched) setQtyRaw(decStr(total));
  }, [total, qtyTouched]);
  /**
   * The form's unit can flip under an open dialog: instrument rules arrive
   * after it opened and `showLots` goes from the old rule (张) to coin. A
   * quantity the user already typed keeps its **base amount** — "2" typed as
   * 2 张 of a 0.01-coin contract becomes "0.02", not 2 coins (which would
   * close 100× what they meant, or trip the over-size check for no visible
   * reason). An untouched quantity is re-seeded from `total` by the effect
   * above. Deribit (1 contract = 1 coin) converts to the same number.
   */
  const unitBaseRef = useRef(multiplier);
  useEffect(() => {
    const prev = unitBaseRef.current;
    unitBaseRef.current = multiplier;
    if (prev === multiplier || !qtyTouched) return;
    setQtyRaw((q) => rebaseTypedQty(q, prev, multiplier));
  }, [multiplier, qtyTouched]);

  useEffect(() => {
    // Snap the opposite best price to tick before filling: the prefill
    // itself should be a valid, placeable price
    if (!priceTouched && counterPx) {
      const px = Number(counterPx);
      setPrice(decStr(snapToStepAtLeastOne(px, stepAt(px), priceDp)));
    }
  }, [counterPx, priceTouched, stepAt, priceDp]);

  /**
   * Typed input: kept as is; validity is left to the hint below and snapping
   * on blur (same interaction as the exchange)
   */
  const setPriceTyped = (v: string) => {
    setPriceTouched(true);
    setPrice(v);
  };
  /**
   * Market-value fill / stepping: give the snapped valid price directly, no
   * need to show the adjustment hint again
   */
  const setPriceSnapped = (v: number) => {
    setPriceTouched(true);
    setPrice(decStr(snapToStepAtLeastOne(v, stepAt(v), priceDp)));
  };
  const bumpPrice = (dir: 1 | -1) => {
    const base = Number(price) || Number(counterPx) || Number(p.markPrice) || 0;
    // First land on the grid of the current price's tier, then move one
    // step. The tier depends on direction: up uses the starting tier, down
    // uses the **landing** tier — a threshold price (OKX BTC-USD's 0.005)
    // belongs to the coarse tier, but the cell just below it belongs to the
    // fine tier; using the coarse tier both ways would jump 0.005 straight
    // to 0.0045, skipping four valid prices, and subtracting then adding
    // wouldn't return to the start (see optionPriceStepBelow).
    const from = snapToStepAtLeastOne(base, stepAt(base), priceDp);
    setPriceSnapped(from + dir * (dir > 0 ? stepAt(from) : stepBelow(from)));
  };

  const setPercent = (pct: number) => {
    if (pct >= 100) return setQty(decStr(total));
    const raw = snapToStep((total * pct) / 100, qtyStep, qtyDp);
    // Small positions (e.g. 1 contract) round to 0 by percentage: give the
    // minimum step so the slider doesn't look broken
    setQty(decStr(pct > 0 ? Math.max(raw, qtyStep) : 0));
  };

  const qtyNum = Number(qty);
  const priceNum = Number(price);
  const percent = total > 0 ? Math.min(100, (qtyNum / total) * 100) : 0;
  const overSize = qtyNum > total + qtyStep / 2;
  const qtyValid = qtyNum > 0 && !overSize;
  const priceValid = priceNum > 0;

  /**
   * The order price must lie on the tickSize grid (OKX and other exchanges
   * silently adjust or reject outright). Hint and auto-adjust follow the
   * exchange's behavior: while typing, only hint what it will become; snap
   * to the grid on blur/submit — numbers jumping while typing confuse more
   * than invalid ones.
   */
  const priceStep = stepAt(priceNum);
  const snappedPrice = priceValid
    ? snapToStepAtLeastOne(priceNum, priceStep, priceDp)
    : 0;
  const priceOffGrid =
    priceValid && Math.abs(priceNum - snappedPrice) > priceStep / 1e6;

  /**
   * Base quantity for this close: with no resting-order quantity taken, a
   * full close uses the position snapshot's raw value to avoid conversion
   * rounding residue; with some taken, "全平" (Close all) only closes the
   * remaining closable quantity and must go through conversion.
   */
  const closeBaseQty =
    pendingQty === 0 && Math.abs(qtyNum - total) < qtyStep / 2
      ? p.quantity
      : decStr(qtyNum * multiplier);
  /**
   * Est. PnL = (close price − avg entry) × close base quantity, sign
   * flipped for shorts. Uses the snapped price: that's what is actually
   * posted, and estimating from the unsnapped value wouldn't match the ack.
   */
  const estPnl =
    (snappedPrice - Number(p.entryPrice)) *
    Number(closeBaseQty) *
    (p.side === 'long' ? 1 : -1);
  /**
   * Coin-margined: the same estimate in dollars at the underlying index
   * price, as a second line (`approxPnlUsdText`). The quote is fetched only
   * for coin-margined positions; until it arrives the line is just absent
   */
  const quoteQ = useOptionQuote(
    p.ref.exchange,
    p.ref.symbol,
    s.unit !== 'USD' ? inst?.option : undefined,
  );
  const spot = Number(quoteQ.data?.underlyingPrice);
  const estUsd = priceValid
    ? approxPnlUsdText(estPnl, s.unit, spot > 0 ? spot : undefined)
    : undefined;

  const marginMode =
    p.marginMode === 'cross' || p.marginMode === 'isolated'
      ? p.marginMode
      : undefined;
  const submitting = close.isPending;

  const submit = () => {
    close.mutate(
      {
        exchange: p.ref.exchange,
        accountId: p.accountId,
        symbol: p.ref.symbol,
        positionSide: p.side,
        baseQty: closeBaseQty,
        contracts: !hasLots
          ? undefined
          : showLots
            ? decStr(qtyNum)
            : closeBaseQty === p.quantity
              ? p.contracts
              : decStr(Number(closeBaseQty) / contractBase),
        marginMode,
        // Submit the tick-snapped price, normalized by decStr: the server
        // validates decimal strings, and a typed ".5"/"1." sent as is gets a
        // 400 — a format error that could only be reported as "平仓失败"
        // (Close failed)
        price: decStr(snappedPrice),
      },
      { onSuccess: onClose },
    );
  };

  return (
    <ModalSheet onClose={onClose} closable={!submitting} className='md:w-115'>
      <div className='shrink-0 border-border border-b px-4.5 py-3.5 font-bold text-[15px]'>
        {t('positions-close')}
      </div>

      <div className='flex flex-col gap-3.5 overflow-y-auto px-4.5 py-3.5 text-[13px]'>
        {/* Once the dialog covers the table, row info is invisible: first
            restate which position is being closed */}
        <div className='flex flex-wrap items-center gap-2'>
          <span className='font-mono font-semibold text-[13px]'>
            {p.ref.symbol}
          </span>
          {/* Long/short follows direction relative to the underlying (same
              basis as the current positions table), not the holding side of
              the option */}
          <span
            className={`text-[11px] ${isBullishOnUnderlying(p.side, s.isPut) ? 'text-up' : 'text-down'}`}
          >
            {isBullishOnUnderlying(p.side, s.isPut)
              ? t('positions-long')
              : t('positions-short')}
            ·{s.kind}
          </span>
          <span className='rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground'>
            {exchangeName}
          </span>
          {marginMode && (
            <span className='rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground'>
              {marginMode === 'cross'
                ? t('positions-cross')
                : t('positions-isolated')}
            </span>
          )}
        </div>

        <div className='grid grid-cols-2 gap-2'>
          <div>
            <div className='text-[11px] text-faint'>
              {t('positions-mark-price')}
            </div>
            <FillablePrice
              value={fmtMarkPx(p.markPrice)}
              onClick={() => setPriceSnapped(Number(p.markPrice))}
            />
          </div>
          <div>
            <div className='text-[11px] text-faint'>
              {t('perp-avg-entry-price')}
            </div>
            <FillablePrice
              value={fmtPx(p.entryPrice)}
              onClick={() => setPriceSnapped(Number(p.entryPrice))}
            />
          </div>
        </div>

        <div>
          <label className='mb-1 block text-[12px]' htmlFor={`${uid}-px`}>
            {tNodes('positions-close-price-v0', { v0: s.unit })}
          </label>
          <div
            className={`flex items-stretch rounded-lg border bg-background ${
              priceOffGrid
                ? 'border-warning'
                : 'border-input focus-within:border-primary/60'
            }`}
          >
            <input
              id={`${uid}-px`}
              value={price}
              onChange={(e) => setPriceTyped(e.target.value)}
              onBlur={() => {
                if (priceOffGrid) setPriceSnapped(priceNum);
              }}
              inputMode='decimal'
              placeholder={
                counterPx ? fmtPx(counterPx) : t('order-enter-order-price')
              }
              className='min-w-0 flex-1 bg-transparent px-3 py-2.5 font-mono text-sm outline-none'
            />
            <div className='flex w-8 shrink-0 flex-col border-input border-l'>
              <button
                type='button'
                aria-label={t('order-one-tick-up')}
                onClick={() => bumpPrice(1)}
                className='flex flex-1 items-center justify-center text-muted-foreground hover:text-primary'
              >
                <ChevronUp size={12} />
              </button>
              <button
                type='button'
                aria-label={t('order-one-tick-down')}
                onClick={() => bumpPrice(-1)}
                className='flex flex-1 items-center justify-center border-input border-t text-muted-foreground hover:text-primary'
              >
                <ChevronDown size={12} />
              </button>
            </div>
          </div>
          {priceOffGrid ? (
            <div className='mt-1 text-[11px] text-warning'>
              {tNodes('order-must-multiple-v0-adjusted-v1', {
                // Refers to the tier applicable at **this price**, not the
                // instrument table's base tick: the latter is always 0.0001
                // on OKX BTC-USD, while the ≥0.005 band is actually 0.0005
                v0: decStr(priceStep),
                v1: decStr(snappedPrice),
              })}
            </div>
          ) : (
            <div className='mt-1 text-[11px] text-faint'>
              {closeSide === 'sell'
                ? t('order-best-bid-price')
                : t('order-best-ask-price')}{' '}
              {counterPx ? (
                <FillablePrice
                  value={`${fmtPx(counterPx)} ${s.unit}`}
                  onClick={() => setPriceSnapped(Number(counterPx))}
                />
              ) : bookQ.isPending ? (
                t('shell-loading')
              ) : (
                t('positions-no-opposing-quote-book')
              )}
              {tickStr && (
                <span className='ml-2'>
                  {/* Same as above: report the current price's tier. With no
                      price entered, priceStep falls back to the base tier */}
                  {tNodes('positions-price-step-tickstr', {
                    tickStr: decStr(priceStep),
                  })}
                </span>
              )}
            </div>
          )}
        </div>

        <div>
          <label className='mb-1 block text-[12px]' htmlFor={`${uid}-qty`}>
            {tNodes('positions-close-size-qtyunit', { qtyUnit })}
          </label>
          <input
            id={`${uid}-qty`}
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            inputMode='decimal'
            className='w-full rounded-lg border border-input bg-background px-3 py-2.5 font-mono text-sm outline-none focus:border-primary/60'
          />
          <input
            type='range'
            aria-label={t('positions-share-close')}
            min={0}
            max={100}
            step={1}
            value={Number.isFinite(percent) ? percent : 0}
            onChange={(e) => setPercent(Number(e.target.value))}
            className='mt-3 h-1 w-full cursor-pointer appearance-none rounded-full bg-input accent-primary'
          />
          <div className='mt-1.5 flex justify-between'>
            {PERCENTS.map((pct) => (
              <button
                key={pct}
                type='button'
                onClick={() => setPercent(pct)}
                className='text-[10px] text-faint hover:text-primary'
              >
                {pct}%
              </button>
            ))}
          </div>
        </div>

        <div className='flex flex-col gap-1 text-[12px]'>
          <div className='flex justify-between'>
            <span className='text-faint'>{t('positions-position-size')}</span>
            <span className='font-mono'>
              {fmtQty(String(held))} {qtyUnit}
            </span>
          </div>
          {pendingQty > 0 && (
            <>
              <div className='flex justify-between'>
                <span className='text-faint'>
                  {t('positions-close-orders-resting')}
                </span>
                <span className='font-mono text-warning'>
                  {fmtQty(decStr(pendingQty))} {qtyUnit}
                </span>
              </div>
              <div className='flex justify-between'>
                <span className='text-faint'>
                  {t('positions-closable-now')}
                </span>
                <span className='font-mono'>
                  {fmtQty(decStr(total))} {qtyUnit}
                </span>
              </div>
            </>
          )}
          <div className='flex justify-between'>
            <span className='text-faint'>{t('positions-estimated-pnl')}</span>
            <span
              className={`font-mono ${estPnl >= 0 ? 'text-up' : 'text-down'}`}
            >
              {priceValid ? fmtSignedPnl(estPnl, s.unit) : '—'}
            </span>
          </div>
          {estUsd && (
            // Which index price the dollars came from (#774), behind an ⓘ
            // rather than a line of its own: the number is the point, the
            // rate is for whoever asks
            <div className='flex items-center justify-end gap-1 text-[11px]'>
              <span
                className={`font-mono ${estPnl >= 0 ? 'text-up' : 'text-down'}`}
              >
                {estUsd}
              </span>
              <InfoTip
                text={t('order-converted-index-price-v0', {
                  v0: truncTo(spot, 2).toLocaleString('en-US', {
                    maximumFractionDigits: 2,
                  }),
                })}
              />
            </div>
          )}
        </div>

        {noneClosable && (
          <div className='text-[11px] text-warning'>
            {t('positions-close-orders-already-out-whole-position')}
          </div>
        )}
        {pendingOrders.length > 0 && (
          <PendingCloseOrders
            orders={pendingOrders}
            multiplier={multiplier}
            qtyUnit={qtyUnit}
            unit={s.unit}
            newPrice={priceValid ? decStr(snappedPrice) : undefined}
            onAmended={noneClosable ? onClose : undefined}
            disabled={submitting}
          />
        )}
        {/* With nothing closable the line above already says why; "exceeds
            what can be closed" on top of it repeats the same fact */}
        {overSize && !noneClosable && (
          <div className='text-[11px] text-warning'>
            {pendingQty > 0
              ? t('positions-size-exceeds-what-can-closed-right')
              : t('positions-size-exceeds-position-excess-would-open')}
          </div>
        )}
        <div className='text-[11px] text-faint leading-relaxed'>
          {t('positions-note-reduce-only-not-available-when')}
        </div>
      </div>

      <div className='shrink-0 border-border border-t px-4.5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]'>
        <div className='flex items-center gap-2'>
          <button
            type='button'
            disabled={submitting}
            onClick={onClose}
            className='flex-1 rounded-lg border border-input py-2.5 text-[13px] text-muted-foreground hover:text-foreground disabled:opacity-60'
          >
            {t('order-cancel')}
          </button>
          <button
            type='button'
            disabled={submitting || !qtyValid || !priceValid}
            onClick={submit}
            className='flex-[2] rounded-lg bg-primary py-2.5 font-semibold text-[13px] text-primary-foreground hover:brightness-108 disabled:opacity-60'
          >
            {submitting ? t('positions-closing') : t('positions-close')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}

/**
 * The resting close orders taking this position, each with "改为此价"
 * (Move to this price: amend the order's price to the one entered above,
 * quantity untouched) and cancel.
 *
 * Why here: a fully taken position used to leave the dialog with nothing
 * but a warning pointing at "当前委托" (Open orders) — and the user had
 * opened it precisely to re-price that close. Amend and cancel go through
 * the same mutations as the open-orders table (same endpoints, toasts and
 * invalidation); nothing new is submitted from here.
 */
function PendingCloseOrders({
  orders,
  multiplier,
  qtyUnit,
  unit,
  newPrice,
  onAmended,
  disabled,
}: {
  orders: AccountOrder[];
  /** 1 contract = how much base (the position's own ratio) */
  multiplier: number;
  qtyUnit: string;
  /** Price unit (settlement currency) */
  unit: string;
  /** The tick-snapped price entered above; undefined while invalid */
  newPrice: string | undefined;
  /**
   * After a successful amend: closes the dialog when nothing else could be
   * done in it (fully taken); otherwise it stays open
   */
  onAmended: (() => void) | undefined;
  /** The close itself is in flight */
  disabled: boolean;
}) {
  const amend = useAmendOptionOrder();
  const cancel = useCancelOptionOrder();
  const busy = disabled || amend.isPending || cancel.isPending;
  const target = (o: AccountOrder) => ({
    exchange: o.ref.exchange,
    accountId: o.accountId,
    symbol: o.ref.symbol,
    orderId: o.orderId,
  });
  return (
    <div className='flex flex-col gap-1.5'>
      {orders.map((o) => {
        // Equal by value, not string: '0.0315' vs '0.03150'
        const samePrice =
          newPrice !== undefined && Number(newPrice) === Number(o.price);
        return (
          <div
            key={o.orderId}
            className='flex items-center gap-2 rounded-lg border border-border px-2.5 py-2 text-[12px]'
          >
            <div className='min-w-0 flex-1 font-mono'>
              <span className={o.side === 'buy' ? 'text-up' : 'text-down'}>
                {o.side === 'buy' ? t('order-buy') : t('order-sell')}
              </span>{' '}
              {o.price ? `${fmtPx(o.price)} ${unit}` : t('order-market')}
              <span className='text-faint'> · </span>
              {fmtQty(decStr(unfilledBase(o) / multiplier))} {qtyUnit}
            </div>
            <button
              type='button'
              disabled={busy || newPrice === undefined || samePrice}
              title={
                samePrice ? t('positions-order-already-at-price') : undefined
              }
              onClick={() =>
                amend.mutate(
                  { ...target(o), newPrice },
                  { onSuccess: () => onAmended?.() },
                )
              }
              className='shrink-0 rounded-md border border-primary/50 px-2 py-1 text-[11px] text-primary hover:bg-primary/10 disabled:opacity-50'
            >
              {t('positions-move-to-this-price')}
            </button>
            <button
              type='button'
              disabled={busy}
              onClick={() => cancel.mutate(target(o))}
              className='shrink-0 rounded-md border border-input px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50'
            >
              {t('confirm-cancel-order')}
            </button>
          </div>
        );
      })}
    </div>
  );
}
