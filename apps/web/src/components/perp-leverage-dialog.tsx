import type { ExchangeId, PerpMarginMode } from '@hoko/schemas';
import {
  displaySymbol,
  estimatePerpRisk,
  maxPerpQuantity,
} from '@hoko/schemas';
import { Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useId, useState } from 'react';
import { toast } from 'react-toastify';
import { ModalSheet } from '@/components/modal-sheet';
import { Row } from '@/components/stat-row';
import { t } from '@/i18n';
import { floorToStep } from '@/lib/grid';
import { hiddenOnSmallScreen, leverageTicks } from '@/lib/leverage-ticks';
import {
  fmtCcyAmount,
  fmtSize,
  fmtUsd,
  parsePerpSymbol,
} from '@/lib/perp-format';
import { useSetPerpLeverage } from '@/lib/perp-orders';
import { fmtPrice } from '@/lib/price-format';

/**
 * Slider range when the cap can't be read (pair missing from Bitget's
 * table, instrument rules still in flight)
 */
const FALLBACK_MAX = 125;

/**
 * Diameter of the native range thumb (must be the same number as range-bare
 * in index.css). The native control places the thumb on a track "inset by
 * half a thumb at each end", and our drawn track, ticks and thumb must all
 * sit on that inset line: drawing the track full width leaves a half-thumb
 * stub left of the 1x dot, which looks like it can be dragged further left.
 */
const THUMB = 20;

export interface PerpLeverageSides {
  long: number;
  short: number;
}

function clampInt(n: number, max: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(max, Math.max(1, Math.round(n)));
}

/**
 * Adjust leverage.
 *
 * **Why not a dropdown**: selectable multiples are every integer from 1 to
 * the contract's cap, and the cap is a live value differing per exchange
 * and contract (measured the same day: Bitget BTC 150, OKX BTC 100).
 * Enumerating options either hardcodes the cap in the frontend or lists
 * tiers that never line up with the exchange; and an account already set
 * to 137x on the exchange side couldn't even "keep as is" in an 8-option
 * dropdown.
 *
 * **Whether long/short are separate depends on the account** (`perSide`,
 * decided by the server per exchange, see getLeverage): only under
 * "isolated + hedge mode" does the exchange store two multiples, and then
 * the dialog shows two blocks; other modes have one multiple, one block,
 * called just "杠杆" (Leverage) — drawing one number as two linked sliders
 * only makes people think they can set them separately. Evidence from both
 * exchanges is in the `perSide` comment.
 *
 * **No guessing before it's read**: with `perSide` absent (the half second
 * after switching margin mode), neither shape renders; a placeholder shows.
 * A wrong guess costs the user watching the dialog go from one block to two,
 * or seeing two linked sliders on an account where "isolated can be set
 * separately" — exactly the source of the "it's isolated yet can't be
 * separated" impression.
 *
 * **Confirm writes to the exchange immediately** (POST /perps/leverage),
 * matching the exchange App: it changes the contract-level setting, so
 * leverage of current positions and resting orders changes too. On write
 * failure the dialog stays open and the panel's value is unchanged.
 */
export function PerpLeverageDialog({
  exchange,
  accountId,
  symbol,
  marginMode,
  value,
  perSide,
  perSideKnown,
  maxLeverage,
  availableMargin,
  price,
  markPrice,
  marketOrder = false,
  quantity,
  base,
  tickSize,
  lotSize,
  qtyDp,
  note,
  onConfirm,
  onClose,
}: {
  exchange: ExchangeId;
  /**
   * Which account's leverage is changed (#830: the order account currently
   * selected in the order panel)
   */
  accountId: string | undefined;
  symbol: string;
  marginMode: PerpMarginMode;
  /** The panel's current long/short multiples */
  value: PerpLeverageSides;
  /**
   * Whether this account can set long/short separately under this margin
   * mode; **absent = not read yet**.
   *
   * Measured on both exchanges (2026-09-08, demo trading):
   * - OKX cross + hedge mode with `posSide` **doesn't error**, but the ack's
   *   posSide is an empty string and both sides are changed to the same
   *   value — this "fake success" is worse than an error and can only be
   *   blocked by this flag;
   * - Bitget cross with `longLeverage/shortLeverage` is rejected outright
   *   with 25200 (`adjustLeverage leverage all null`; cross only accepts the
   *   `leverage` field).
   * Both only separate under "isolated + hedge mode", matching the
   * decision here.
   */
  perSide: boolean | undefined;
  /**
   * Whether the false above was **actually read**, or "couldn't read, so
   * treated as not separable". Only a read value deserves an explanation —
   * saying "currently in net mode" on a read failure would be made up.
   */
  perSideKnown: boolean;
  /** Cap from instrument metadata; 0 = not read yet */
  maxLeverage: number;
  availableMargin: number;
  /**
   * Price used for estimates (the panel's effectivePrice: order price or
   * last price)
   */
  price: number;
  /**
   * Mark price: a limit order's openable quantity subtracts the immediate
   * unrealized loss of "order price − mark price" (#840, see
   * perpLimitMarkGapReserve). Absent = no deduction (plan orders, mark price
   * not read yet).
   */
  markPrice?: number;
  /**
   * This order executes at market: openable quantity is estimated at the
   * marked-up protection price, same basis as the panel
   */
  marketOrder?: boolean;
  /** Quantity currently entered in the panel (in base); 0 = not entered */
  quantity: number;
  base: string;
  tickSize: string | undefined;
  lotSize: number;
  qtyDp: number;
  /** Why the dialog opened by itself (a 「行情」 window's unset leverage) */
  note?: string | undefined;
  onConfirm: (next: PerpLeverageSides) => void;
  onClose: () => void;
}) {
  const save = useSetPerpLeverage();

  const submit = (draft: PerpLeverageSides) => {
    save.mutate(
      {
        exchange,
        accountId,
        symbol,
        marginMode,
        long: draft.long,
        short: draft.short,
      },
      {
        onSuccess: () => {
          toast.success(t('perp-leverage-updated'));
          onConfirm(draft);
        },
        // On write failure stop here, no onConfirm(draft): closing the dialog
        // while the panel shows a multiple the exchange didn't accept would
        // make the next order compute margin and liquidation price from that
        // number. The panel's number is re-read from the exchange's actual
        // state by useSetPerpLeverage's onSettled (#572: a per-side set may
        // have written only the long side, so failure ≠ "unchanged"); this
        // only states the reason
        onError: (e: Error) => toast.error(e.message),
      },
    );
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!save.isPending}
      className='md:w-100'
    >
      {/*
        On small screens it's a bottom Sheet: the last row of buttons must
        clear the iOS Home indicator. overflow-y-auto is not optional — some
        phones are shorter than the two blocks (long / short) stacked (on
        iPhone SE 88svh is only 587px); without scrolling, "the confirm button
        can't be reached".
      */}
      <div className='flex flex-col gap-3 overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='flex flex-col gap-1'>
          <div className='font-semibold text-sm'>
            {t('perp-adjust-leverage')}
          </div>
          {note ? <div className='text-xs leading-snug'>{note}</div> : null}
          <div className='text-[11px] text-muted-foreground leading-snug'>
            {t('perp-changing-leverage-also-applies-open-position')}
          </div>
        </div>
        <div className='font-mono text-xs'>
          {displaySymbol(symbol)} ·{' '}
          {marginMode === 'cross'
            ? t('positions-cross')
            : t('positions-isolated')}
        </div>

        {perSide === undefined ? (
          <div className='py-8 text-center text-muted-foreground text-xs'>
            {t('perp-reading-leverage-set-exchange')}
          </div>
        ) : (
          <LeverageEditor
            perSide={perSide}
            perSideKnown={perSideKnown}
            marginMode={marginMode}
            value={value}
            maxLeverage={maxLeverage}
            pending={save.isPending}
            onSubmit={submit}
            onClose={onClose}
            {...{
              availableMargin,
              price,
              markPrice,
              marketOrder,
              quantity,
              base,
              // Quote currency is determined by the symbol (USDT / USDC
              // margined), only used as the unit of the margin row
              quote: parsePerpSymbol(symbol).quote,
              tickSize,
              lotSize,
              qtyDp,
            }}
          />
        )}
      </div>
    </ModalSheet>
  );
}

/**
 * Dialog body: one block (shared multiple) or two blocks (long/short set
 * separately) + bottom buttons
 */
function LeverageEditor({
  perSide,
  perSideKnown,
  marginMode,
  value,
  maxLeverage,
  pending,
  onSubmit,
  onClose,
  availableMargin,
  price,
  markPrice,
  marketOrder,
  quantity,
  base,
  quote,
  tickSize,
  lotSize,
  qtyDp,
}: {
  perSide: boolean;
  perSideKnown: boolean;
  marginMode: PerpMarginMode;
  value: PerpLeverageSides;
  maxLeverage: number;
  pending: boolean;
  onSubmit: (next: PerpLeverageSides) => void;
  onClose: () => void;
  availableMargin: number;
  price: number;
  markPrice: number | undefined;
  marketOrder: boolean;
  quantity: number;
  base: string;
  quote: string;
  tickSize: string | undefined;
  lotSize: number;
  qtyDp: number;
}) {
  const max = maxLeverage > 0 ? maxLeverage : FALLBACK_MAX;
  const [draft, setDraft] = useState<PerpLeverageSides>(() => {
    const long = clampInt(value.long, max);
    const short = clampInt(value.short, max);
    // On accounts that can't separate, both sides must start equal: the
    // panel's two numbers may have been set separately under **another**
    // margin mode (switching modes doesn't reset the panel's multiples);
    // entering with two different numbers, a user pressing confirm without
    // touching anything would hit a "this mode can't separate" rejection.
    // Take the smaller one — multiples may only auto-change in the
    // conservative direction.
    const both = Math.min(long, short);
    return perSide ? { long, short } : { long: both, short: both };
  });

  const stats = {
    availableMargin,
    price,
    markPrice,
    marketOrder,
    quantity,
    base,
    quote,
    tickSize,
    lotSize,
    qtyDp,
  };

  return (
    <>
      {perSide ? (
        <>
          <SideBlock
            label={t('perp-long-leverage')}
            value={draft.long}
            max={max}
            onChange={(n) =>
              setDraft((d) => ({ ...d, long: clampInt(n, max) }))
            }
            side='buy'
            {...stats}
          />
          <div className='border-input border-t' />
          <SideBlock
            label={t('perp-short-leverage')}
            value={draft.short}
            max={max}
            onChange={(n) =>
              setDraft((d) => ({ ...d, short: clampInt(n, max) }))
            }
            side='sell'
            {...stats}
          />
        </>
      ) : (
        <>
          {/* One multiple shows one block: drawing a shared long/short
              multiple as two linked sliders only makes people think they can
              set them separately, then find dragging either moves the
              other */}
          <SideBlock
            label={t('positions-leverage')}
            value={draft.long}
            max={max}
            onChange={(n) => {
              const v = clampInt(n, max);
              setDraft({ long: v, short: v });
            }}
            side='buy'
            shared
            {...stats}
          />
          {perSideKnown ? (
            <div className='text-[10px] text-muted-foreground leading-snug'>
              {marginMode === 'cross'
                ? t('perp-cross-margin-exchange-stores-single-multiplier')
                : t('perp-account-one-way-mode-where-exchange')}
            </div>
          ) : null}
        </>
      )}

      <div className='grid grid-cols-2 gap-2'>
        <button
          type='button'
          onClick={onClose}
          disabled={pending}
          className='rounded-md border border-input py-2.5 text-[13px] text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50'
        >
          {t('order-cancel')}
        </button>
        <button
          type='button'
          onClick={() => onSubmit(draft)}
          disabled={pending}
          className='disabled:disabled-skin rounded-md bg-primary py-2.5 font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
        >
          {pending ? t('auth-submitting') : t('order-confirm')}
        </button>
      </div>
    </>
  );
}

/** One block: number input + slider + this side's three estimate rows */
function SideBlock({
  label,
  value,
  max,
  onChange,
  side,
  shared = false,
  availableMargin,
  price,
  markPrice,
  marketOrder,
  quantity,
  base,
  quote,
  tickSize,
  lotSize,
  qtyDp,
}: {
  label: string;
  value: number;
  max: number;
  onChange: (n: number) => void;
  side: 'buy' | 'sell';
  /**
   * This is the shared long/short block: openable quantity takes the
   * smaller of the two sides — when limit and mark prices differ, the sides'
   * openable quantities differ (see maxQty below), and a shared multiple can
   * only report one number; reporting the smaller means filling to 100% is
   * openable on both sides (same basis as the panel's percentage buttons).
   */
  shared?: boolean;
  availableMargin: number;
  price: number;
  markPrice: number | undefined;
  marketOrder: boolean;
  quantity: number;
  base: string;
  /**
   * Quote currency: unit of the margin row (USDT for USDT-margined)
   */
  quote: string;
  tickSize: string | undefined;
  lotSize: number;
  qtyDp: number;
}) {
  const sliderId = useId();
  /**
   * The input's literal text is stored separately from the multiple: storing
   * only the number, a user changing 20 to 5 would have to delete two
   * characters first, the intermediate empty string would be clamped to 1
   * immediately, leaving a 1 after the cursor to delete again.
   */
  const [text, setText] = useState(() => String(value));
  // The shared block's value was changed by the parent: sync the literal
  // text
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setText(String(value));
  }

  const commit = (n: number) => {
    const v = Number.isFinite(n)
      ? Math.min(max, Math.max(1, Math.round(n)))
      : 1;
    setText(String(v));
    onChange(v);
  };

  const ratioOf = (v: number) => (max > 1 ? (v - 1) / (max - 1) : 1);
  /**
   * Value → x-coordinate on the track (the same inset track as the native
   * slider, see THUMB)
   */
  const posOf = (v: number) =>
    `calc(${THUMB / 2}px + (100% - ${THUMB}px) * ${ratioOf(v)})`;
  const ticks = leverageTicks(max);

  /**
   * How much can be opened at this multiple: same formula as the panel's
   * local fallback (limit orders with side and mark price, market execution
   * at the marked-up price); otherwise the openable quantity previewed in
   * the dialog wouldn't match what the panel prints after it closes.
   */
  const maxQtyFor = (s: 'buy' | 'sell') => {
    const raw = maxPerpQuantity({
      availableMargin,
      price,
      leverage: value,
      marketOrder,
      ...(markPrice !== undefined && markPrice > 0
        ? { side: s, markPrice }
        : {}),
    });
    return lotSize > 0 ? floorToStep(raw, lotSize, qtyDp) : raw;
  };
  const maxQty = shared
    ? Math.min(maxQtyFor('buy'), maxQtyFor('sell'))
    : maxQtyFor(side);
  /**
   * Liquidation price doesn't depend on quantity (estimatePerpRisk computes
   * `price × (1 ∓ 1/leverage − maintenance margin rate − fee)`), so before a
   * quantity is entered it's computed with 1 contract — the point of this
   * dialog is precisely "see where this multiple pushes the liquidation
   * price before entering quantity". The margin row does need the real
   * quantity.
   */
  const liq = estimatePerpRisk({
    price,
    quantity: quantity > 0 ? quantity : 1,
    leverage: value,
    side,
  })?.liquidationPrice;
  const margin =
    quantity > 0
      ? estimatePerpRisk({ price, quantity, leverage: value, side })?.margin
      : undefined;

  return (
    <div className='flex flex-col gap-2'>
      <div className='font-semibold text-xs'>{label}</div>

      {/* Number input: can be typed directly (on a large range the slider
          can't land precisely on a given integer) */}
      <div className='flex h-12 items-stretch overflow-hidden rounded-md border border-input bg-background focus-within:border-primary'>
        <label
          htmlFor={sliderId}
          className='flex flex-1 items-center justify-center gap-1'
        >
          <input
            id={sliderId}
            inputMode='numeric'
            value={text}
            onChange={(e) => {
              const next = e.target.value.replace(/[^\d]/g, '');
              setText(next);
              // Only move the slider and estimates when within range: an
              // intermediate empty string, 0, or a number above the cap
              // shouldn't jolt the rows below first
              const n = Number(next);
              if (next !== '' && n >= 1 && n <= max) onChange(n);
            }}
            onBlur={() => commit(Number(text))}
            className='w-20 bg-transparent text-right font-mono text-lg outline-none'
          />
          <span className='text-muted-foreground text-sm'>x</span>
        </label>
        <div className='flex w-12 shrink-0 flex-col border-input border-l'>
          <button
            type='button'
            aria-label={t('perp-increase-1x')}
            disabled={value >= max}
            onClick={() => commit(value + 1)}
            className='flex flex-1 items-center justify-center text-muted-foreground hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30'
          >
            <ChevronUp size={14} />
          </button>
          <button
            type='button'
            aria-label={t('perp-decrease-1x')}
            disabled={value <= 1}
            onClick={() => commit(value - 1)}
            className='flex flex-1 items-center justify-center border-input border-t text-muted-foreground hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30'
          >
            <ChevronDown size={14} />
          </button>
        </div>
      </div>

      {/*
        Slider: custom-drawn track + ticks, with interaction and keyboard
        still left to the native range (touch dragging, arrow keys and screen
        readers come for free). The native one is made transparent by
        range-bare, and its value mapping uses the same inset track as the
        one we draw (see THUMB) — our track's ends are inset by the same
        distance, so the 1x dot sits exactly at the end of the line with no
        extra stub on either side.
      */}
      <div className='flex flex-col gap-1.5'>
        <div className='relative h-5'>
          <div
            className='absolute top-1/2 h-px -translate-y-1/2 bg-input'
            style={{ left: THUMB / 2, right: THUMB / 2 }}
          />
          <div
            className='absolute top-1/2 h-px -translate-y-1/2 bg-foreground'
            style={{
              left: THUMB / 2,
              width: `calc((100% - ${THUMB}px) * ${ratioOf(value)})`,
            }}
          />
          {ticks.map((v) => (
            <span
              key={v}
              className={`absolute top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${
                v <= value ? 'bg-foreground' : 'bg-input'
              } ${hiddenOnSmallScreen(max, v) ? 'max-md:hidden' : ''}`}
              style={{ left: posOf(v) }}
            />
          ))}
          <span
            className='pointer-events-none absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-foreground'
            style={{ left: posOf(value) }}
          />
          <input
            type='range'
            min={1}
            max={max}
            step={1}
            value={value}
            aria-label={label}
            onChange={(e) => commit(Number(e.target.value))}
            /* Visually this track is only 20px tall, but the draggable area
               borrows another 8px above and below (the thumb itself stays
               20px) — a finger landing slightly above/below the track can
               still drag. The borrowed space is the gap to the blocks above
               and below, covering nothing clickable */
            className='range-bare absolute inset-x-0 -inset-y-2 h-auto w-full cursor-pointer'
          />
        </div>
        <div className='relative h-3.5 text-[10px] text-muted-foreground'>
          {ticks.map((v) => (
            <span
              key={v}
              // Crowded low ticks drop out below md (see hiddenOnSmallScreen)
              className={`absolute -translate-x-1/2 font-mono ${
                hiddenOnSmallScreen(max, v) ? 'max-md:hidden' : ''
              }`}
              style={{ left: posOf(v) }}
            >
              {v}x
            </span>
          ))}
        </div>
      </div>

      <div className='flex flex-col gap-1 text-[11px]'>
        <Row
          label={t('perp-max-size-leverage')}
          value={
            maxQty > 0 ? (
              <HoverValue
                text={`${fmtSize(maxQty)} ${base}`}
                hint={
                  price > 0
                    ? t('perp-v0-notional-v1', {
                        v0: fmtUsd(maxQty * price),
                        v1: fmtPrice(price, tickSize),
                      })
                    : t('perp-no-reference-price-available-so-notional')
                }
              />
            ) : (
              '—'
            )
          }
          tone='muted'
          tip={t('perp-available-margin-leverage-price-floored-contract')}
        />
        <Row
          label={t('perp-margin-required')}
          // Same basis as the order panel's "保证金 / 成本" (Margin / Cost):
          // shows the quote currency rather than `$`
          value={margin !== undefined ? fmtCcyAmount(margin, quote) : '—'}
          tone='muted'
          tip={t('perp-estimated-from-size-already-entered-panel')}
        />
        <Row
          label={t('perp-estimated-liquidation-price')}
          value={liq !== undefined ? fmtPrice(liq, tickSize) : '—'}
          tone='warning'
          tip={t('perp-rough-estimate-0-5-maintenance-margin')}
        />
      </div>
    </div>
  );
}

/**
 * A row whose value itself is hoverable/tappable (openable quantity in
 * coin, with the USDT conversion on hover).
 *
 * Dotted underline rather than ⓘ: ⓘ means "what this field means", while
 * this says **the same number on another basis**, so it belongs on the
 * number itself. A tap on touch also opens it (@hoko/ui's Tooltip handles
 * that), so it must be a button, not a span.
 */
function HoverValue({ text, hint }: { text: string; hint: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type='button'
          className='tap-h font-mono underline decoration-muted-foreground decoration-dotted underline-offset-2'
        >
          {text}
        </button>
      </TooltipTrigger>
      <TooltipContent side='top' className='max-w-60'>
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}
