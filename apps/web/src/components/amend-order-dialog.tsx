import type { InstrumentMeta, Order, Position } from '@hoko/schemas';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { FillablePrice } from '@/components/fillable-price';
import { ModalSheet } from '@/components/modal-sheet';
import { useOptionInstrument, useOptionQuote } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { usePortfolio } from '@/lib/exchange-accounts';
import { snapToStep, snapToStepAtLeastOne } from '@/lib/grid';
import { decStr, fmtPx, fmtQty, parseOptionSymbol } from '@/lib/option-format';
import {
  type useAmendOptionOrder,
  useOptionMaxAvail,
} from '@/lib/option-orders';
import { balanceCcyOf } from '@/lib/option-settle-ccy';
import {
  fallbackPriceStep,
  optionPriceStep,
  optionPriceStepBelow,
} from '@/lib/option-tick';
import { decimalsOf } from '@/lib/price-format';
import { truncFixed, truncTo } from '@/lib/truncate';

/**
 * Amend dialog (the "修改" (Amend) entry on the open orders panel): change
 * order price / quantity, same shape as the close dialog (ModalSheet +
 * price and quantity inputs), replacing the old inline expanding editor.
 * Layout follows exchanges' amend dialogs: market reference row (mark
 * price / USD / mark vol) → order price (with read-only IV backed out live
 * from that price; coin-margined also shows a read-only USD conversion) →
 * quantity (in contracts) + percentage slider.
 *
 * Only changed fields are sent to the exchange; price is snapped to the
 * tickSize queried for this contract (non-conforming prices get silently
 * adjusted or rejected by the exchange), quantity to lotSize. Quantity is
 * shown in contracts (same basis as exchange Apps) and converted back to
 * base via contractMultiplier before submit — the API only accepts base.
 */

const PERCENTS = [0, 25, 50, 75, 100];

export function AmendOrderDialog({
  order,
  orders,
  positions,
  exchangeName,
  amend,
  onClose,
}: {
  order: Order & { accountId: string };
  /**
   * All open orders (cross-exchange): the sell cap must subtract what other
   * open sell orders take from the position
   */
  orders: Order[];
  /**
   * All current positions (cross-exchange): the cap for sell orders (close
   * direction) comes from the position size on the same contract
   */
  positions: Position[];
  exchangeName: string;
  /**
   * The mutation instance held by the panel: success/failure notices go
   * through global toasts; the dialog only builds params and closes
   */
  amend: ReturnType<typeof useAmendOptionOrder>;
  onClose: () => void;
}) {
  // Contract↔base conversion and steps come from instrument rules: don't
  // render the form until the rules arrive, otherwise the input prefills in
  // base and then jumps to contracts once rules arrive — switching units
  // mid-way is worse than waiting a beat
  const instQ = useOptionInstrument(order.ref.exchange, order.ref.symbol);
  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-115'
    >
      <div className='shrink-0 border-border border-b px-4.5 py-3.5 font-bold text-[15px]'>
        {t('order-amend-order')}
      </div>
      {instQ.isPending ? (
        <div className='animate-pulse px-4.5 py-10 text-center text-faint text-xs'>
          {t('order-loading-contract-rules')}
        </div>
      ) : (
        // Rules unavailable (isError) still enter the form: fall back to the
        // default step and base counting; don't block amending
        <AmendForm
          order={order}
          orders={orders}
          positions={positions}
          meta={instQ.data}
          exchangeName={exchangeName}
          amend={amend}
          onClose={onClose}
        />
      )}
    </ModalSheet>
  );
}

function AmendForm({
  order: o,
  orders,
  positions,
  meta,
  exchangeName,
  amend,
  onClose,
}: {
  order: Order & { accountId: string };
  orders: Order[];
  positions: Position[];
  meta: InstrumentMeta | undefined;
  exchangeName: string;
  amend: ReturnType<typeof useAmendOptionOrder>;
  onClose: () => void;
}) {
  const s = parseOptionSymbol(o.ref.symbol);

  const tickStr = meta?.tickSize;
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
   * function rather than a constant
   */
  const stepAt = (v: number) => optionPriceStep(meta, v, baseStep);
  /**
   * Distance of one step down (threshold prices go to the finer tier; see
   * optionPriceStepBelow)
   */
  const stepBelow = (v: number) => optionPriceStepBelow(meta, v, baseStep);

  /**
   * 1 contract = how much base; with rules missing, fall back to counting in
   * base (qtyUnit follows)
   */
  const ctMult =
    Number(meta?.contractMultiplier) > 0 ? Number(meta?.contractMultiplier) : 0;
  const hasLots = ctMult > 0;
  const qtyUnit = hasLots ? t('order-contracts-unit') : s.asset;
  const toLots = (base: number) => (hasLots ? base / ctMult : base);
  // Quantity step converted to display units (OKX lotSize=ctMult → 1
  // contract)
  const lotBase = Number(meta?.lotSize);
  const qtyStep =
    lotBase > 0
      ? hasLots
        ? lotBase / ctMult
        : lotBase
      : Number.isInteger(toLots(Number(o.quantity)))
        ? 1
        : 0.0001;
  const qtyDp = decimalsOf(decStr(qtyStep));

  /**
   * Order total / filled converted to display units; change comparisons are
   * all done on base strings (see newBase)
   */
  const totalQty = Number(decStr(toLots(Number(o.quantity))));
  const filledQty = Number(decStr(toLots(Number(o.filledQuantity))));

  // Market reference (mark price / mark IV / index price / best bid & ask):
  // follows every 5s; unavailable doesn't block amending
  const quoteQ = useOptionQuote(o.ref.exchange, o.ref.symbol, meta?.option);
  const quote = quoteQ.data;
  const spot = Number(quote?.underlyingPrice);
  const counterPx = o.side === 'buy' ? quote?.ask?.price : quote?.bid?.price;
  const isCoinSettle = s.unit !== 'USD';

  // Prefill the current order's price and quantity: the amend's baseline is
  // this order itself, not auto-overwritten by market data
  const uid = useId();
  const [price, setPrice] = useState(o.price ?? '');
  const [qty, setQty] = useState(() => decStr(toLots(Number(o.quantity))));

  /**
   * Market-value fill / stepping: give the snapped valid price directly, no
   * need to show the adjustment hint again
   */
  const setPriceSnapped = (v: number) => {
    setPrice(decStr(snapToStepAtLeastOne(v, stepAt(v), priceDp)));
  };
  const bumpPrice = (dir: 1 | -1) => {
    const base = Number(price) || Number(counterPx) || 0;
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

  const priceNum = Number(price);
  const qtyNum = Number(qty);
  const priceValid = priceNum > 0;

  // IV for the order price (read-only, backed out live from input): the
  // exchange doesn't return it, so we compute it. Coin-margined quotes are
  // "a fraction of the index price"; × index price gives the USD premium;
  // USDT-margined is already USD
  const pxUsd = isCoinSettle ? priceNum * spot : priceNum;
  const priceIv =
    priceValid && meta?.option && spot > 0
      ? impliedVolFromPrice(
          pxUsd,
          spot,
          Number(meta.option.strike),
          (Number(meta.option.expiryTs) - Date.now()) / (365 * 86400e3),
          meta.option.type,
        )
      : undefined;

  /**
   * The order price must lie on the tickSize grid (OKX and other exchanges
   * silently adjust or reject outright). Hint and auto-adjust follow the
   * exchange's behavior: while typing, only hint what it will become; snap
   * to the grid on blur/submit — numbers jumping while typing confuse more
   * than invalid ones. Same for quantity vs lotSize.
   */
  const priceStep = stepAt(priceNum);
  const snappedPrice = priceValid
    ? snapToStepAtLeastOne(priceNum, priceStep, priceDp)
    : 0;
  const priceOffGrid =
    priceValid && Math.abs(priceNum - snappedPrice) > priceStep / 1e6;
  // No outer fallback here: less than one step must become one step,
  // otherwise newBase would be '0' and get rejected
  const snappedQty =
    qtyNum > 0 ? snapToStepAtLeastOne(qtyNum, qtyStep, qtyDp) : 0;
  const qtyOffGrid =
    qtyNum > 0 && Math.abs(qtyNum - snappedQty) > qtyStep / 1e6;

  /**
   * Max orderable quantity (basis for slider 100% and the "最多可委托" (Max
   * orderable) hint):
   * - Buy: current order quantity + contracts the available balance can
   *   still pay for. Premium already frozen for this order isn't in
   *   available, and the exchange only checks the incremental freeze when
   *   amending quantity, so just add them.
   * - Sell (close direction): long position size on the same exchange and
   *   contract, minus unfilled quantity of other open sell orders, plus this
   *   order's filled part (the constraint is the unfilled frozen quantity).
   *   Exceeding it is rejected by the exchange as "options can't go net
   *   short" (OKX 51018). The cap for naked sells without a position depends
   *   on margin, which the frontend can't compute accurately; the slider
   *   falls back to percentages of the current order quantity.
   */
  const { data: portfolio } = usePortfolio();
  // meta.settle is the exchange's literal value: OKX USDT-margined reports
  // `USD`, which has no row in the account; filtering balances by it would
  // always give 0 (zeroing the slider and "最多可委托" (Max orderable)), hence
  // a translation step.
  const rawSettle = meta?.settle ?? (isCoinSettle ? s.asset : undefined);
  const settleCcy = rawSettle
    ? balanceCcyOf(o.ref.exchange, rawSettle)
    : undefined;
  const balanceAvail = useMemo(() => {
    if (!settleCcy) return undefined;
    // Only count the balance of the account owning this order (#830): an
    // amend freezes money from its own account
    const accts = (portfolio?.accounts ?? []).filter(
      (a) => a.accountId === o.accountId && a.coinBalances,
    );
    if (!accts.length) return undefined;
    return accts.reduce(
      (sum, a) =>
        sum +
        (a.coinBalances ?? [])
          .filter((b) => b.currency === settleCcy)
          .reduce((acc, b) => acc + Number(b.available), 0),
      0,
    );
  }, [portfolio, o.accountId, settleCcy]);
  /**
   * The exchange's figure first, falling back to the balance row only when
   * it can't be queried (same as the pro order panel; see
   * useOptionMaxAvail). Affects only the buy branch — the sell cap comes
   * from positions and is unrelated to balance.
   */
  const maxAvailQ = useOptionMaxAvail(o.ref.exchange, o.ref.symbol);
  const availBal =
    maxAvailQ.data?.available !== undefined
      ? Number(maxAvailQ.data.available)
      : balanceAvail;
  /**
   * Floor to the quantity step (with epsilon to absorb float tails), then
   * normalize via decStr
   */
  const floorToQtyStep = (v: number) =>
    Number(decStr(Math.floor(v / qtyStep + 1e-9) * qtyStep));
  // Premium per contract in the settlement currency: coin-margined quotes
  // are already in coin, USDT-margined quotes are USD (≈ settlement
  // stablecoin)
  const effPrice = priceValid ? snappedPrice : Number(o.price) || 0;
  const perLotSettle = hasLots ? effPrice * ctMult : effPrice;
  // biome-ignore lint/correctness/useExhaustiveDependencies: floorToQtyStep/toLots are closures derived from qtyStep/ctMult; listing the latter is equivalent
  const maxQty = useMemo(() => {
    if (o.side === 'buy') {
      return availBal !== undefined && perLotSettle > 0
        ? Number(decStr(totalQty + floorToQtyStep(availBal / perLotSettle)))
        : undefined;
    }
    const longPos = positions.find(
      (p) =>
        p.ref.exchange === o.ref.exchange &&
        p.ref.symbol === o.ref.symbol &&
        p.side === 'long',
    );
    if (!longPos) return undefined;
    const otherPendingBase = orders
      .filter(
        (x) =>
          x.orderId !== o.orderId &&
          x.ref.exchange === o.ref.exchange &&
          x.ref.symbol === o.ref.symbol &&
          x.side === 'sell',
      )
      .reduce(
        (sum, x) =>
          sum + Math.max(0, Number(x.quantity) - Number(x.filledQuantity)),
        0,
      );
    const maxBase =
      Number(longPos.quantity) - otherPendingBase + Number(o.filledQuantity);
    return maxBase > 0 ? floorToQtyStep(toLots(maxBase)) : 0;
  }, [o, orders, positions, availBal, perLotSettle, totalQty, qtyStep, ctMult]);
  /**
   * Quantity at slider 100%: the cap when computable, else the current order
   * quantity
   */
  const sliderBase = maxQty !== undefined && maxQty > 0 ? maxQty : totalQty;

  const setPercent = (pct: number) => {
    if (pct >= 100) return setQty(decStr(sliderBase));
    const raw = snapToStep((sliderBase * pct) / 100, qtyStep, qtyDp);
    // Small orders round to 0 by percentage: give the minimum step so the
    // slider doesn't look broken
    setQty(decStr(pct > 0 ? Math.max(raw, qtyStep) : 0));
  };
  const percent =
    sliderBase > 0 ? Math.min(100, (qtyNum / sliderBase) * 100) : 0;

  // Partially filled orders: amending quantity changes the order total,
  // which must exceed the filled quantity or the exchange rejects it
  const underFilled = qtyNum > 0 && filledQty > 0 && snappedQty <= filledQty;
  const qtyValid = qtyNum > 0 && !underFilled;

  /**
   * Base quantity submitted: contracts × multiplier, decStr to converge
   * float tails (the API validates decimal strings)
   */
  const newBase = decStr(hasLots ? snappedQty * ctMult : snappedQty);

  // Only send changed fields (matching the exchange's amend semantics); with
  // nothing changed there's no point submitting
  const pxChanged = priceValid && snappedPrice !== Number(o.price ?? 0);
  const qtyChanged = qtyValid && newBase !== decStr(Number(o.quantity));
  const changed = pxChanged || qtyChanged;
  // Whether the button copy says "changed" is judged on raw input: when
  // changed to an invalid value the warning already explains why, and also
  // showing "未做修改" (No changes) would contradict it
  const dirty =
    price !== (o.price ?? '') || qty !== decStr(toLots(Number(o.quantity)));

  const submitting = amend.isPending;
  const submit = () => {
    amend.mutate(
      {
        // Exchange and account come from this row (the panel spans
        // exchanges and accounts), not the order exchange selected on the
        // page
        exchange: o.ref.exchange,
        accountId: o.accountId,
        symbol: o.ref.symbol,
        orderId: o.orderId,
        // Submit the step-snapped value, normalized by decStr: the server
        // validates decimal strings
        ...(pxChanged ? { newPrice: decStr(snappedPrice) } : {}),
        ...(qtyChanged ? { newQuantity: newBase } : {}),
      },
      { onSuccess: onClose },
    );
  };

  const markIvText =
    quote?.markIv !== undefined && Number.isFinite(Number(quote.markIv))
      ? `${truncFixed(Number(quote.markIv) * 100, 1)}%`
      : '—';

  return (
    <>
      <div className='flex flex-col gap-3.5 overflow-y-auto px-4.5 py-3.5 text-[13px]'>
        {/* Once the dialog covers the table, row info is invisible: first
            restate which order is being amended */}
        <div className='flex flex-wrap items-center gap-2'>
          <span className='font-mono font-semibold text-[13px]'>
            {o.ref.symbol}
          </span>
          <span
            className={`text-[11px] ${o.side === 'buy' ? 'text-up' : 'text-down'}`}
          >
            {o.side === 'buy' ? t('order-buy') : t('order-sell')}
          </span>
          <span className='rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground'>
            {exchangeName}
          </span>
        </div>

        {/* Market reference row: mark price is click-to-fill. Coin-margined
            adds a USD conversion column, USDT-margined adds index price */}
        <div className='grid grid-cols-3 gap-2'>
          <div>
            <div className='text-[11px] text-faint'>
              {tNodes('order-mark-price-v0', { v0: s.unit })}
            </div>
            {quote ? (
              <FillablePrice
                value={fmtPx(quote.markPrice)}
                onClick={() => setPriceSnapped(Number(quote.markPrice))}
              />
            ) : (
              <span className='font-mono'>—</span>
            )}
          </div>
          <div>
            <div className='text-[11px] text-faint'>
              {isCoinSettle
                ? t('order-mark-price-usd')
                : t('order-index-price-usd')}
            </div>
            <span className='font-mono'>
              {quote && spot > 0
                ? truncTo(
                    isCoinSettle ? Number(quote.markPrice) * spot : spot,
                    2,
                  ).toLocaleString('en-US', { maximumFractionDigits: 2 })
                : '—'}
            </span>
          </div>
          <div>
            <div className='text-[11px] text-faint'>{t('order-mark-iv')}</div>
            <span className='font-mono'>{markIvText}</span>
          </div>
        </div>

        <div>
          <label className='mb-1 block text-[12px]' htmlFor={`${uid}-px`}>
            {tNodes('order-order-price-v0', { v0: s.unit })}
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
              onChange={(e) => setPrice(e.target.value)}
              onBlur={() => {
                if (priceOffGrid) setPriceSnapped(priceNum);
              }}
              inputMode='decimal'
              placeholder={
                o.price ? fmtPx(o.price) : t('order-enter-order-price')
              }
              className='min-w-0 flex-1 bg-transparent px-3 py-2.5 font-mono text-sm outline-none'
            />
            <span className='flex shrink-0 items-center pr-3 text-muted-foreground text-xs'>
              {s.unit}
            </span>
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
              {o.side === 'buy'
                ? t('order-best-ask-price')
                : t('order-best-bid-price')}{' '}
              {counterPx ? (
                <FillablePrice
                  value={`${fmtPx(counterPx)} ${s.unit}`}
                  onClick={() => setPriceSnapped(Number(counterPx))}
                />
              ) : quoteQ.isPending ? (
                t('shell-loading')
              ) : (
                t('order-no-opposing-quote')
              )}
            </div>
          )}
        </div>

        {/*
         * Read-only reference pair: USD-converted price first (coin-margined
         * only; quotes are "a fraction of the index price", and USD is more
         * intuitive), then the IV backed out live from that price; one row
         * each on small screens
         */}
        <div className='grid grid-cols-1 gap-3.5 md:grid-cols-2 md:gap-2'>
          {isCoinSettle && spot > 0 && priceValid && (
            <div>
              <div className='mb-1 text-[12px]'>
                {t('order-order-price-usd')}
              </div>
              <div className='flex items-center rounded-lg border border-input bg-secondary/50 px-3 py-2.5 text-muted-foreground text-sm'>
                <span className='min-w-0 flex-1 font-mono'>
                  {truncTo(pxUsd, 2).toLocaleString('en-US', {
                    maximumFractionDigits: 2,
                  })}
                </span>
                <span className='shrink-0 text-xs'>USD</span>
              </div>
              <div className='mt-1 text-[11px] text-faint'>
                {tNodes('order-converted-index-price-v0', {
                  v0: truncTo(spot, 2).toLocaleString('en-US', {
                    maximumFractionDigits: 2,
                  }),
                })}
              </div>
            </div>
          )}
          <div>
            <div className='mb-1 text-[12px]'>{t('order-order-iv')}</div>
            <div className='flex items-center rounded-lg border border-input bg-secondary/50 px-3 py-2.5 text-muted-foreground text-sm'>
              <span className='min-w-0 flex-1 font-mono'>
                {priceIv !== undefined ? truncFixed(priceIv * 100, 1) : '—'}
              </span>
              <span className='shrink-0 text-xs'>%</span>
            </div>
          </div>
        </div>

        <div>
          <label className='mb-1 block text-[12px]' htmlFor={`${uid}-qty`}>
            {tNodes('order-order-size-qtyunit', { qtyUnit })}
          </label>
          <div
            className={`flex items-stretch rounded-lg border bg-background ${
              qtyOffGrid
                ? 'border-warning'
                : 'border-input focus-within:border-primary/60'
            }`}
          >
            <input
              id={`${uid}-qty`}
              value={qty}
              onChange={(e) => setQty(e.target.value)}
              onBlur={() => {
                if (qtyOffGrid) setQty(decStr(snappedQty));
              }}
              inputMode='decimal'
              className='min-w-0 flex-1 bg-transparent px-3 py-2.5 font-mono text-sm outline-none'
            />
            <span className='flex shrink-0 items-center pr-3 text-muted-foreground text-xs'>
              {qtyUnit}
            </span>
          </div>
          <input
            type='range'
            aria-label={t('order-share-maximum-order-size')}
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
          <div className='mt-1.5 text-[11px] text-faint'>
            {tNodes('order-current-order-v0-qtyunit-v2-v3', {
              v0: fmtQty(decStr(totalQty)),
              qtyUnit,
              v2:
                filledQty > 0 &&
                tNodes('order-v0-qtyunit-filled', {
                  v0: fmtQty(decStr(filledQty)),
                  qtyUnit,
                }),
              v3:
                maxQty !== undefined && maxQty > 0
                  ? tNodes('order-up-v0-qtyunit-v2-slider-share', {
                      v0: fmtQty(decStr(maxQty)),
                      qtyUnit,
                      v2:
                        o.side === 'buy'
                          ? t('order-includes-order-estimated-from-order-price')
                          : t('order-based-closable-position-size-less-other'),
                    })
                  : t('order-slider-share-current-order-size-increasing'),
            })}
          </div>
          {qtyOffGrid && (
            <div className='mt-1 text-[11px] text-warning'>
              {tNodes('order-must-multiple-v0-qtyunit-adjusted-v2', {
                v0: decStr(qtyStep),
                qtyUnit,
                v2: decStr(snappedQty),
              })}
            </div>
          )}
        </div>

        {underFilled && (
          <div className='text-[11px] text-warning'>
            {tNodes('order-order-partly-filled-amended-size-total', {
              v0: fmtQty(decStr(filledQty)),
              qtyUnit,
            })}
          </div>
        )}
        <div className='text-[11px] text-faint leading-relaxed'>
          {t('order-note-if-order-fills-completely-gets')}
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
            disabled={submitting || !priceValid || !qtyValid || !changed}
            onClick={submit}
            className='flex-[2] rounded-lg bg-primary py-2.5 font-semibold text-[13px] text-primary-foreground hover:brightness-108 disabled:opacity-60'
          >
            {submitting
              ? t('order-amending')
              : dirty
                ? t('order-amend-order-confirm')
                : t('order-nothing-changed')}
          </button>
        </div>
      </div>
    </>
  );
}

// ---------- Order price → IV (BS inversion, r=0): exchanges don't return a single order's IV, so we compute it ----------

/**
 * Standard normal CDF (Abramowitz–Stegun approximation, ~1e-7 precision,
 * enough for display)
 */
function normCdf(x: number): number {
  const k = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
  const p =
    d *
    k *
    (0.31938153 +
      k *
        (-0.356563782 +
          k * (1.781477937 + k * (-1.821255978 + k * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

/** BS option price (r=0); inputs and output in USD */
function bsPrice(
  spot: number,
  strike: number,
  sigma: number,
  years: number,
  type: 'call' | 'put',
): number {
  const sqrtT = Math.sqrt(years);
  const d1 =
    (Math.log(spot / strike) + ((sigma * sigma) / 2) * years) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  return type === 'call'
    ? spot * normCdf(d1) - strike * normCdf(d2)
    : strike * normCdf(-d2) - spot * normCdf(-d1);
}

/**
 * Back out annualized volatility from a USD premium by bisection (decimal,
 * 0.55 = 55%). No solution when the price is outside the no-arbitrage range
 * (below intrinsic value / above the upper bound); returns undefined and
 * the UI shows a placeholder.
 */
function impliedVolFromPrice(
  premiumUsd: number,
  spot: number,
  strike: number,
  years: number,
  type: 'call' | 'put',
): number | undefined {
  if (!(premiumUsd > 0) || !(spot > 0) || !(strike > 0) || !(years > 0))
    return undefined;
  const intrinsic =
    type === 'call' ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);
  const upper = type === 'call' ? spot : strike;
  if (premiumUsd <= intrinsic || premiumUsd >= upper) return undefined;
  let lo = 1e-4;
  let hi = 10;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (bsPrice(spot, strike, mid, years, type) > premiumUsd) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}
