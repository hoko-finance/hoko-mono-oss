import type { ExchangeId, Position, Ticker } from '@hoko/schemas';
import { displaySymbol } from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { useState } from 'react';
import { toast } from 'react-toastify';
import { ModalSheet } from '@/components/modal-sheet';
import { usePositionTicker } from '@/hooks/use-position-ticker';
import { type MessageKey, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { ceilToStep, floorToStep, snapToStep } from '@/lib/grid';
import {
  decStr,
  fmtSignedCcyAmount,
  fmtSize,
  parsePerpSymbol,
} from '@/lib/perp-format';
import {
  isInversePerp,
  LIVE_MARK_MAX_AGE_MS,
  livePositionPnl,
} from '@/lib/perp-live-pnl';
import {
  isDeterministicPerpReject,
  useClosePerpPosition,
  usePerpIdempotencyKey,
  usePerpInstrument,
} from '@/lib/perp-orders';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import type { LiveEntry } from '@/stores/market';

/**
 * Perp close / reduce dialog.
 *
 * **Its own file rather than inside `perp-positions-panel`**: it has two
 * callers — the position panel on the perp trading page, and the position
 * rows on the position management page (`/positions`). The latter used to
 * offer only a "去交易页平仓" (Go to trading page to close) link, an
 * unnecessary hop: nothing this dialog needs (tick / lot from
 * `/perps/instrument`, default order price from the position's own
 * `markPrice`) depends on the order book, so the cross-exchange,
 * cross-product position page has it all.
 * What needs the order book is **amend** (see the comment in
 * activity-tables.tsx), which still navigates away.
 */

const PERCENTS = [25, 50, 75, 100];

/**
 * Limit price the "保本价" (Break-even) shortcut fills, or undefined when
 * there's none to offer.
 *
 * **Source is only the exchange's own number** (`breakEvenPrice`: OKX
 * `bePx`, Bitget `breakEvenPrice`, the paper venue's own; adapters drop
 * empty / 0). The avg entry price is never used as a stand-in: it leaves
 * out open/close fees and funding, so "closing at entry" still loses those
 * — exactly what a user reaching for break-even wants to avoid.
 *
 * **Snapped to tick toward the side that doesn't lose**: closing a long
 * sells, so round **up** (selling one tick higher is still ≥ break-even);
 * closing a short buys back, so round **down**. Nearest-rounding would put
 * half the cases one tick on the losing side of break-even. Tick unknown
 * (instrument still loading / failed) → the exchange's value as is; submit
 * snaps it anyway.
 */
export function breakEvenClosePrice(
  p: Pick<Position, 'breakEvenPrice' | 'side'>,
  tickSize: number,
  priceDp: number,
): number | undefined {
  const be = Number(p.breakEvenPrice);
  if (!p.breakEvenPrice || !Number.isFinite(be) || !(be > 0)) return undefined;
  if (!(tickSize > 0)) return be;
  return p.side === 'long'
    ? ceilToStep(be, tickSize, priceDp)
    : floorToStep(be, tickSize, priceDp);
}

/**
 * The price a close would fill against **right now**: closing a long sells
 * into the bid, closing a short buys from the ask. A fresh ticker's book
 * side when there is one (same freshness rule as the live PnL), else the
 * mark price — only a reference for "does this limit cross", never sent.
 * `fromBook` says which: a price equal to the bid / ask fills, a price equal
 * to the mark price is not known to
 */
export function closeFillReference(
  side: Position['side'],
  ticker: LiveEntry<Ticker> | undefined,
  mark: number,
  now: number = Date.now(),
): { price: number; fromBook: boolean } {
  const fresh = ticker !== undefined && now - ticker.at < LIVE_MARK_MAX_AGE_MS;
  const book = fresh
    ? Number(side === 'long' ? ticker.data.bid : ticker.data.ask)
    : Number.NaN;
  return book > 0
    ? { price: book, fromBook: true }
    : { price: mark, fromBook: false };
}

/**
 * Whether a limit close at `price` is already marketable against `ref`
 * (closeFillReference): a long's sell at or below the bid, a short's buy at
 * or above the ask. Such an order does **not** rest at its price — the
 * exchange fills it at once against the book (up to the limit), so the user
 * gets roughly the current price, not the one typed (exchanges also reject
 * prices beyond their price-limit band)
 */
export function limitCloseCrosses(
  side: Position['side'],
  price: number,
  ref: { price: number; fromBook: boolean },
): boolean {
  if (!(price > 0) || !(ref.price > 0)) return false;
  // At the bid / ask it fills; at the mark price (no book to compare with)
  // only strictly past it is known to — otherwise the dialog, which opens at
  // the mark price, would greet every limit close with "fills now"
  if (ref.fromBook)
    return side === 'long' ? price <= ref.price : price >= ref.price;
  return side === 'long' ? price < ref.price : price > ref.price;
}

/**
 * "Fills now" wording by side and by what it was compared with: a long's
 * close sells **below** the bid, a short's buys **above** the ask — said
 * plainly, since "past the fill price" read as "above it" either way
 */
const LIMIT_CROSSES = {
  long: {
    book: 'perp-close-limit-crosses-long-book',
    mark: 'perp-close-limit-crosses-long-mark',
  },
  short: {
    book: 'perp-close-limit-crosses-short-book',
    mark: 'perp-close-limit-crosses-short-mark',
  },
} as const satisfies Record<
  Position['side'],
  Record<'book' | 'mark', MessageKey>
>;
const BREAK_EVEN_NOW = {
  long: 'perp-close-break-even-now-long',
  short: 'perp-close-break-even-now-short',
} as const satisfies Record<Position['side'], MessageKey>;

/** Where the limit price comes from: typed by hand, or the break-even */
export type LimitPriceMode = 'custom' | 'breakeven';

/**
 * The price box's value when a source is picked: the break-even (already
 * snapped by breakEvenClosePrice), or for "custom" the current mark price —
 * what the dialog opens with. Undefined = the pick can't be honoured (no
 * break-even), the box stays as it is
 */
export function limitPriceForMode(
  mode: LimitPriceMode,
  ctx: { breakEven: number | undefined; mark: number; priceDp: number },
): string | undefined {
  if (mode === 'breakeven')
    return ctx.breakEven === undefined
      ? undefined
      : decStr(ctx.breakEven, ctx.priceDp || 8);
  return ctx.mark > 0 ? decStr(ctx.mark, ctx.priceDp || 8) : undefined;
}

export function ClosePerpPositionDialog({
  position: p,
  exchange,
  simulated,
  onClose,
}: {
  /**
   * Carries its owning account (#830): the close is sent for this row's
   * account
   */
  position: Position & { accountId: string };
  exchange: ExchangeId;
  /**
   * This row's environment (demo / live): only used to subscribe to the
   * right matching book's live mark price. **Absent means "unknown", not
   * "live"** — then nothing is subscribed and estimated PnL uses the
   * snapshot mark price; better a stale price than estimating a demo
   * position's exit price from live quotes.
   */
  simulated?: boolean;
  onClose: () => void;
}) {
  // quote is this position's PnL currency (linear contracts): hardcoding
  // USDT would lie on USDC-margined ones
  const { base, quote } = parsePerpSymbol(p.ref.symbol);
  const close = useClosePerpPosition();
  const instQ = usePerpInstrument(exchange, p.ref.symbol);
  const tickSize = Number(instQ.data?.tickSize) || 0;
  const lotSize = Number(instQ.data?.lotSize) || 0;
  const priceDp = decimalsOf(instQ.data?.tickSize);
  const qtyDp = decimalsOf(instQ.data?.lotSize);

  const held = Number(p.quantity);
  const [execution, setExecution] = useState<'market' | 'limit'>('market');
  const [qty, setQty] = useState(decStr(held, qtyDp || 8));
  const [price, setPrice] = useState(decStr(Number(p.markPrice), priceDp || 8));
  const [priceMode, setPriceMode] = useState<LimitPriceMode>('custom');

  const bePrice = breakEvenClosePrice(p, tickSize, priceDp);

  const qtyNum = Number(qty);
  const invalid =
    !(qtyNum > 0) ||
    qtyNum > held ||
    (execution === 'limit' && !(Number(price) > 0));

  /**
   * Quantity and price actually sent: **estimated PnL and submit must read
   * the same two values**; computing each separately diverges sooner or
   * later, and the divergence shows up as "dialog estimates +12.3, ack comes
   * back +11.8", which users only read as the platform misreporting.
   * Quantity is floored to lot (exchanges only accept integer multiples),
   * price snapped to tick (submit sends the snapped price).
   */
  const closeQty = lotSize > 0 ? floorToStep(qtyNum, lotSize, qtyDp) : qtyNum;
  const limitPrice =
    tickSize > 0 ? snapToStep(Number(price), tickSize, priceDp) : Number(price);
  /**
   * Exit-price reference: for limit it's the order price; market has no
   * order price, so it can only be estimated from the **mark price** — IOC
   * actually takes the opposite best price, which differs from mark by a
   * bid/ask spread + slippage, hence the copy says it's an estimate.
   * The mark price comes from the same source as the position row (fresh WS
   * frame if available, falling back to the snapshot when stale; see
   * lib/perp-live-pnl): the dialog sits over the position row, and taking a
   * price in each place would show two PnLs for the same position on one
   * screen.
   */
  const ticker = usePositionTicker(exchange, p.ref.symbol, simulated);
  const markView = livePositionPnl(p, ticker);
  const markNum = Number(markView.markPrice);
  /**
   * What a close fills against now (bid for a long, ask for a short). A limit
   * on the far side of it doesn't rest at its price: the exchange fills it at
   * once against the book — 1,200 typed with the bid at 1,500 sells at about
   * 1,500, not 1,200 — and the limit only caps how bad the fill can get.
   * So a crossing price is said to fill now, and the estimate is taken at the
   * book rather than at the typed price.
   *
   * The break-even stays selectable when the position is already past it
   * (user's call, 2026-12-05): "get out now, but no worse than break-even" is
   * a real use. Its hint then says it fills now at the book; closing only
   * when price comes back to break-even is a break-even stop, not this
   */
  const fillNow = closeFillReference(p.side, ticker, markNum);
  const beSelectable = bePrice !== undefined;
  const limitCrosses =
    execution === 'limit' && limitCloseCrosses(p.side, limitPrice, fillNow);
  const refPrice =
    execution === 'limit'
      ? limitCrosses
        ? fillNow.price
        : limitPrice
      : markNum;
  const pickPriceMode = (mode: LimitPriceMode) => {
    const next = limitPriceForMode(mode, {
      breakEven: bePrice,
      mark: markNum > 0 ? markNum : Number(p.markPrice),
      priceDp,
    });
    if (next === undefined) return;
    setPrice(next);
    setPriceMode(mode);
  };
  const entry = Number(p.entryPrice);
  /**
   * Estimated PnL = (exit price − avg entry) × this close quantity × side,
   * in the quote currency.
   *
   * Same definition as the position row's unrealized PnL and the figure in
   * TP/SL notifications: **the exchange's definition — computed from the
   * position avg price, excluding fees and funding fees**. Adding a
   * platform-computed fee would only yield a number that doesn't match the
   * exchange App (see the comment on position.realizedPnl in
   * packages/schemas).
   *
   * Coin-margined (inverse contracts) is **not estimated**: PnL is in base
   * and the formula is contract value × (1/entry − 1/exit); there's no
   * contract value here, and the result shouldn't be printed in quote. The
   * perp order path only handles linear contracts anyway; inverse positions
   * only appear on the position page as mirrors from other clients (same
   * trade-off as livePositionPnl).
   */
  const estPnl =
    isInversePerp(p.ref.symbol) ||
    !(refPrice > 0) ||
    !(entry > 0) ||
    !(closeQty > 0)
      ? undefined
      : (refPrice - entry) *
        Math.min(closeQty, held) *
        (p.side === 'long' ? 1 : -1);
  /**
   * Idempotency key. The signature includes `p.quantity`: after a partial
   * close the position size changes → new key, so closing can continue;
   * when it's uncertain whether "this one went out", size is unchanged →
   * same key, and the retry is converged by the server into the same order,
   * never closing double the quantity.
   */
  const idem = usePerpIdempotencyKey([
    exchange,
    p.ref.symbol,
    p.side,
    p.marginMode ?? '',
    p.quantity,
    execution,
    price,
    qty,
  ]);

  const submit = () => {
    if (invalid) return;
    const q = closeQty;
    if (!(q > 0)) {
      toast.error(
        t('perp-size-must-multiple-v0-base', { v0: fmtSize(lotSize), base }),
      );
      return;
    }
    close.mutate(
      {
        idempotencyKey: idem.key,
        exchange,
        accountId: p.accountId,
        symbol: p.ref.symbol,
        positionSide: p.side,
        // Pin the bucket: OKX can hold both a cross and an isolated position
        // on the same contract and side; with only side, the server can't
        // know which to close (absent, it's rejected with
        // margin_mode_required)
        ...(p.marginMode ? { marginMode: p.marginMode } : {}),
        execution,
        // Full close omits quantity: leave it to the server to compute from
        // the live position, so a position change at this instant can't make
        // the sent quantity slightly exceed the actual position and get the
        // whole order rejected by reduceOnly
        ...(q >= held ? {} : { quantity: decStr(q, qtyDp || 8) }),
        ...(execution === 'limit'
          ? { price: decStr(limitPrice, priceDp || 8) }
          : {}),
      },
      {
        onSuccess: () => {
          idem.reset();
          onClose();
        },
        // Deterministic rejects get a new key (ackUnknown / network failures
        // don't, so retries can't become a double close)
        onError: (e) => {
          if (isDeterministicPerpReject(e)) idem.reset();
        },
      },
    );
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!close.isPending}
      className='md:w-100'
    >
      {/* On small screens it's a bottom Sheet: the last row of buttons must
          clear the iOS Home indicator */}
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {tNodes('perp-close-v0', { v0: displaySymbol(p.ref.symbol) })}
        </div>
        <div className='flex items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-xs'>
          <span className='text-muted-foreground'>
            {t('perp-open-positions')}
          </span>
          <span className='font-mono'>
            <span className={p.side === 'long' ? 'text-up' : 'text-down'}>
              {p.side === 'long' ? t('positions-long') : t('positions-short')}
            </span>{' '}
            {fmtSize(held)} {base}
          </span>
        </div>

        <div className='flex rounded-md border border-input bg-background p-0.5 text-xs'>
          {(['market', 'limit'] as const).map((e) => (
            <button
              key={e}
              type='button'
              onClick={() => setExecution(e)}
              className={cn(
                'flex-1 rounded px-3 py-1.5',
                execution === e
                  ? 'bg-secondary font-semibold text-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {e === 'market' ? t('perp-market-close') : t('perp-limit-close')}
            </button>
          ))}
        </div>

        {execution === 'limit' ? (
          <div className='flex flex-col gap-1.5'>
            <div className='flex items-center justify-between gap-2 rounded-md border border-input bg-background py-1 pr-3 pl-1 text-xs focus-within:border-primary'>
              {/* Where the price comes from, in place of the "委托价" label:
                  custom (starts at the mark price) or the break-even (only
                  disabled when the exchange gave none) */}
              <Select
                value={priceMode}
                onValueChange={(v) => pickPriceMode(v as LimitPriceMode)}
              >
                <SelectTrigger
                  aria-label={t('perp-close-price-source')}
                  className='h-7 gap-1 border-0 bg-transparent px-2 py-0 text-muted-foreground text-xs'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className='max-w-72'>
                  <SelectItem value='custom'>
                    {t('perp-close-price-custom')}
                  </SelectItem>
                  {/* Label only: the price itself lands in the box beside */}
                  <SelectItem value='breakeven' disabled={!beSelectable}>
                    {t('perp-close-fill-break-even')}
                  </SelectItem>
                  {beSelectable ? null : (
                    <div className='px-2 pt-1 pb-1.5 text-[11px] text-muted-foreground leading-snug'>
                      {t('perp-close-break-even-unavailable')}
                    </div>
                  )}
                </SelectContent>
              </Select>
              <input
                inputMode='decimal'
                aria-label={t('order-order-price')}
                value={price}
                onChange={(e) => {
                  setPrice(e.target.value);
                  // A hand edit is no longer "the break-even"
                  setPriceMode('custom');
                }}
                className='w-32 bg-transparent text-right font-mono outline-none'
              />
            </div>
            {limitCrosses ? (
              // Past the book: fills now. With the break-even picked that's
              // the point ("out now, no worse than break-even") — said
              // plainly, not as a warning; a typed price gets the warning
              <div
                className={cn(
                  'text-[10px] leading-snug',
                  priceMode === 'breakeven'
                    ? 'text-muted-foreground'
                    : 'text-warning',
                )}
              >
                {t(
                  priceMode === 'breakeven'
                    ? BREAK_EVEN_NOW[p.side]
                    : LIMIT_CROSSES[p.side][fillNow.fromBook ? 'book' : 'mark'],
                  { v0: fmtPrice(fillNow.price, instQ.data?.tickSize) },
                )}
              </div>
            ) : priceMode === 'breakeven' ? (
              <div className='text-[10px] text-faint leading-snug'>
                {t('perp-close-break-even-hint')}
              </div>
            ) : null}
          </div>
        ) : (
          <div className='rounded-md border border-input border-dashed px-3 py-2 text-[11px] text-muted-foreground'>
            {t('perp-takes-opposing-quote-ioc-fills-what')}
          </div>
        )}

        <label className='flex items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-xs focus-within:border-primary'>
          <span className='text-muted-foreground'>{t('order-quantity')}</span>
          <span className='flex items-center gap-1 font-mono'>
            <input
              inputMode='decimal'
              value={qty}
              onChange={(e) => setQty(e.target.value)}
              className='w-28 bg-transparent text-right outline-none'
            />
            <span className='text-faint'>{base}</span>
          </span>
        </label>
        <div className='grid grid-cols-4 gap-1.5'>
          {PERCENTS.map((pct) => (
            <button
              key={pct}
              type='button'
              onClick={() => setQty(decStr((held * pct) / 100, qtyDp || 8))}
              className='rounded border border-input py-1 text-[11px] text-muted-foreground hover:border-primary hover:text-primary'
            >
              {pct}%
            </button>
          ))}
        </div>

        {/* Estimated PnL: before confirming, what users really want to see
            is "how much this banks / loses", not "how much quantity is
            closed". When unavailable (inverse contracts, price or quantity
            not yet valid) the whole block is omitted — a row that's always
            `—` only makes people think the UI is broken */}
        {estPnl !== undefined && (
          <div className='flex flex-col gap-1 rounded-md border border-input border-dashed px-3 py-2 text-[11px]'>
            <div className='flex items-center justify-between'>
              <span className='text-muted-foreground'>
                {t('perp-avg-entry-price')}
              </span>
              <span className='font-mono'>
                {fmtPrice(p.entryPrice, instQ.data?.tickSize)}
              </span>
            </div>
            <div className='flex items-center justify-between'>
              <span className='text-muted-foreground'>
                {execution === 'market'
                  ? t('positions-mark-price')
                  : limitCrosses
                    ? t('perp-close-est-book-price')
                    : t('order-order-price')}
              </span>
              <span className='font-mono'>
                {fmtPrice(refPrice, instQ.data?.tickSize)}
              </span>
            </div>
            <div className='flex items-center justify-between'>
              <span className='text-muted-foreground'>
                {t('positions-estimated-pnl')}
              </span>
              <span
                className={cn(
                  'font-mono font-semibold',
                  estPnl >= 0 ? 'text-up' : 'text-down',
                )}
              >
                {fmtSignedCcyAmount(estPnl, quote)}
              </span>
            </div>
            <div className='text-faint'>
              {execution === 'market'
                ? t('positions-estimated-mark-price-fill-price-depends')
                : limitCrosses
                  ? t('perp-close-est-book-note')
                  : t('positions-estimated-order-price-only-realized-once')}
            </div>
          </div>
        )}

        <button
          type='button'
          onClick={submit}
          disabled={invalid || close.isPending}
          className='disabled:disabled-skin rounded-md bg-destructive py-2.5 font-bold text-[13px] text-destructive-foreground transition-[filter] hover:brightness-110'
        >
          {close.isPending ? t('auth-submitting') : t('perp-close-position')}
        </button>
      </div>
    </ModalSheet>
  );
}
