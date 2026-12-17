import type { ExchangeId, PerpMarginAdjustType, Position } from '@hoko/schemas';
import { displaySymbol } from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { useId, useState } from 'react';
import { toast } from 'react-toastify';
import { ModalSheet } from '@/components/modal-sheet';
import { Row } from '@/components/stat-row';
import { t } from '@/i18n';
import { decStr, fmtCcyAmount, parsePerpSymbol } from '@/lib/perp-format';
import {
  liquidationAfterMarginChange,
  maxReducibleMargin,
} from '@/lib/perp-margin';
import { useAdjustPerpMargin, usePerpAccount } from '@/lib/perp-orders';
import { fmtPrice } from '@/lib/price-format';

/**
 * Slider ticks: four equal segments between 0% and 100%, matching the feel
 * of the exchanges' Apps
 */
const TICKS = [0, 25, 50, 75, 100] as const;

/**
 * Diameter of the native range thumb (must be the same number as range-bare
 * in index.css). Reason in perp-leverage-dialog: our drawn track and ticks
 * must sit on the native, inset track.
 */
const THUMB = 20;

/**
 * Decimals for margin amount: 4, same as that column in the positions table
 * (that's the actual usage in the margin currency)
 */
const AMOUNT_DP = 4;

function truncTo(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.floor(n * f + 1e-9) / f;
}

/**
 * Add / reduce margin on an isolated position.
 *
 * **Only meaningful for isolated positions** (the entry only appears on
 * isolated rows, see PositionRow): cross positions share margin across the
 * whole account, and the exchange has no such operation.
 *
 * Of the two caps, one is fact and one is an estimate, and the dialog
 * treats them differently:
 * - "最多可增加" (Max addable) = account available balance (availableMargin
 *   from /perps/account), given by the exchange;
 * - "最多可减少" (Max reducible) = the platform's estimate of "margin +
 *   unrealized loss − initial margin requirement" (see maxReducibleMargin);
 *   the exchange's true value under tiered risk control may be lower — so it
 *   doesn't block submit, only warns first when exceeded; if the exchange
 *   rejects (MARGIN_ADJUST_EXCEEDED), that copy guides the user to lower it.
 *   Treating the estimate as a hard cap would, when it underestimates,
 *   block users from operations they could actually do.
 *
 * "调整后强平价" (Liquidation price after adjustment) anchors on the
 * exchange's current liquidation price and computes only the shift (see
 * liquidationAfterMarginChange), so the "当前" (Current) row matches the
 * positions table exactly.
 *
 * **Confirm writes to the exchange immediately** (POST /perps/margin); on
 * success it closes and refreshes positions/account; on failure it stays
 * put with input kept for editing — same shape as the leverage dialog.
 */
export function PerpMarginDialog({
  position: p,
  exchange,
  tick,
  onClose,
}: {
  /**
   * Carries its owning account (#830): the margin adjustment is sent for
   * this row's account
   */
  position: Position & { accountId: string };
  exchange: ExchangeId;
  /**
   * The contract's minimum price increment; liquidation price decimals
   * follow it
   */
  tick: string | undefined;
  onClose: () => void;
}) {
  const { quote } = parsePerpSymbol(p.ref.symbol);
  const adjust = useAdjustPerpMargin();
  const account = usePerpAccount(exchange);
  const [mode, setMode] = useState<PerpMarginAdjustType>('add');
  /**
   * The input stores the literal text rather than a number: a half-typed
   * "1." or "0.0" shouldn't be normalized immediately; the number is
   * derived from it only when needed.
   */
  const [text, setText] = useState('');
  const sliderId = useId();

  /**
   * "最多可增加" (Max addable) = the **smaller** of settlement-currency
   * balance and account available margin; undefined only when neither can be
   * read (shows "—" rather than 0 — 0 would read as "not a cent in the
   * account").
   *
   * Why not just `availableMargin`: on Bitget UTA it's **account-level**
   * `effEquity − imr` (see the bitget adapter's getBalances), with BTC/ETH/
   * SOL equity all converted in. Measured on one account: availableMargin =
   * 21,540 while the USDT balance was only 15,829 — what's added to an
   * isolated position is USDT, so the cap is the latter, which is also what
   * the exchange App shows. Reporting only the former has users fill in a
   * number that can't be added.
   *
   * Why not just `walletBalance` either: that's only the settlement-currency
   * balance, ignoring how much margin headroom the account has left (OKX
   * doesn't even send this field). Taking the min stays in bounds on both
   * sides and matches the order panel's "可用" (Available) row — the same
   * number shouldn't say different things in two places.
   */
  const maxAdd = (() => {
    const nums = [account.data?.walletBalance, account.data?.availableMargin]
      .filter((v) => v !== undefined)
      .map(Number)
      .filter((n) => Number.isFinite(n));
    return nums.length > 0 ? Math.max(0, Math.min(...nums)) : undefined;
  })();
  const maxReduce = maxReducibleMargin(p);
  const max = mode === 'add' ? maxAdd : maxReduce;

  const amountRaw = Number(text);
  const amount = text !== '' && Number.isFinite(amountRaw) ? amountRaw : 0;
  const pct =
    max !== undefined && max > 0
      ? Math.min(100, Math.max(0, (amount / max) * 100))
      : 0;
  const setAmount = (n: number) =>
    setText(decStr(truncTo(n, AMOUNT_DP), AMOUNT_DP));
  const setPct = (v: number) => {
    if (max === undefined) return;
    setAmount((max * Math.min(100, Math.max(0, v))) / 100);
  };

  // Exceeding the cap only warns, doesn't block (one cap is a balance fact,
  // the other an estimate; the exchange has the final say on both)
  const overMax = max !== undefined && amount > max + 1e-9;
  const invalid = !(amount > 0) || adjust.isPending;

  const delta = mode === 'add' ? amount : -amount;
  const liqAfter =
    amount > 0
      ? liquidationAfterMarginChange({
          side: p.side,
          liquidationPrice: p.liquidationPrice,
          quantity: p.quantity,
          delta,
        })
      : undefined;
  /**
   * Suffix liquidation prices with the settlement currency: these two rows
   * are prices, not ratios, and without a unit they read as bare numbers
   */
  const withCcy = (v: string) => (
    <>
      {v}
      <span className='ml-1 text-faint'>{quote}</span>
    </>
  );
  const liqNow = p.liquidationPrice
    ? withCcy(fmtPrice(p.liquidationPrice, tick))
    : '—';
  /**
   * When margin is added to cover the entire notional, the liquidation price
   * is pushed below 0 — that isn't "liquidation price is 0", it means this
   * position can no longer be liquidated (which is exactly what
   * `liquidationAfterMarginChange` clamping to 0 expresses). Printing 0
   * would read as "about to blow up any moment", stating the opposite of the
   * fact.
   *
   * On small positions this isn't an edge case: a 0.0005 BTC position has
   * only ~39 USDT notional, a few dozen USDT crosses it, while "最多可增加"
   * (Max addable) is in the tens of thousands — one drag of the slider gives
   * 0.
   */
  const liqAfterNode =
    amount > 0
      ? liqAfter === undefined
        ? '—'
        : liqAfter > 0
          ? withCcy(fmtPrice(liqAfter, tick))
          : t('perp-no-liquidation')
      : liqNow;

  const submit = () => {
    if (invalid) return;
    adjust.mutate(
      {
        exchange,
        accountId: p.accountId,
        symbol: p.ref.symbol,
        positionSide: p.side,
        type: mode,
        amount: decStr(amount, 8),
      },
      {
        onSuccess: () => {
          toast.success(
            mode === 'add' ? t('perp-margin-added') : t('perp-margin-reduced'),
          );
          onClose();
        },
        // On write failure stay here: input is kept, change a number and
        // retry
        onError: (e: Error) => toast.error(e.message),
      },
    );
  };

  const ratio = pct / 100;
  /**
   * Value → x-coordinate on the track (the same inset track as the native
   * slider, see THUMB)
   */
  const posOf = (r: number) =>
    `calc(${THUMB / 2}px + (100% - ${THUMB}px) * ${r})`;

  return (
    <ModalSheet
      onClose={onClose}
      closable={!adjust.isPending}
      className='md:w-105'
    >
      {/* On small screens it's a bottom Sheet: the last row of buttons must
          clear the iOS Home indicator */}
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        {/* Title: contract · isolated · side · leverage, same order as the
            screenshot; side colored by buy/sell */}
        <div className='flex flex-wrap items-center gap-1 font-semibold text-sm'>
          <span className='font-mono'>{displaySymbol(p.ref.symbol)}</span>
          <span className='text-muted-foreground'>·</span>
          <span>{t('positions-isolated')}</span>
          <span className='text-muted-foreground'>·</span>
          <span className={p.side === 'long' ? 'text-up' : 'text-down'}>
            {p.side === 'long' ? t('order-buy') : t('order-sell')}
            {p.leverage ? ` · ${p.leverage}x` : ''}
          </span>
        </div>

        {/* Tabs: underline style (not segmented buttons), matching the
            screenshot */}
        <div className='flex gap-6 border-input border-b text-[13px]'>
          {(['add', 'reduce'] as const).map((m) => (
            <button
              key={m}
              type='button'
              onClick={() => {
                if (m === mode) return;
                setMode(m);
                // The two tabs have different caps; carrying the old number
                // over would most likely be "exceeded" immediately
                setText('');
              }}
              className={cn(
                '-mb-px border-b-2 pb-2 transition-colors',
                m === mode
                  ? 'border-foreground font-semibold text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {m === 'add' ? t('perp-add-margin') : t('perp-reduce-margin')}
            </button>
          ))}
        </div>

        {/* A label wrapping the input associates them implicitly: clicking
            the word "数量" (Quantity) focuses the input, not the slider */}
        <label className='flex h-12 items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-xs focus-within:border-primary'>
          <span className='shrink-0 text-muted-foreground'>
            {t('order-quantity')}
          </span>
          <span className='flex min-w-0 flex-1 items-center justify-end gap-2 font-mono'>
            <input
              inputMode='decimal'
              value={text}
              placeholder='0'
              onChange={(e) => {
                // Only digits and one decimal point pass: a pasted "1,000" or
                // "1e3" isn't a quantity here
                const next = e.target.value.replace(/[^\d.]/g, '');
                const firstDot = next.indexOf('.');
                setText(
                  firstDot === -1
                    ? next
                    : `${next.slice(0, firstDot + 1)}${next
                        .slice(firstDot + 1)
                        .replace(/\./g, '')}`,
                );
              }}
              className='min-w-0 flex-1 bg-transparent text-right outline-none'
            />
            <span className='shrink-0 text-faint'>{quote}</span>
            <button
              type='button'
              disabled={max === undefined || !(max > 0)}
              onClick={() => max !== undefined && setAmount(max)}
              className='shrink-0 font-sans text-primary hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40'
            >
              {t('misc-all')}
            </button>
          </span>
        </label>

        {/*
          Slider: custom-drawn track + ticks, with interaction and keyboard
          still left to the native range (drawn the same way as the leverage
          dialog; see the comments there). Disabled entirely when the cap
          can't be read — the percentage has no denominator.
        */}
        <div className='flex flex-col gap-1.5'>
          <div
            className={cn(
              'relative h-5',
              max === undefined || !(max > 0) ? 'opacity-40' : '',
            )}
          >
            <div
              className='absolute top-1/2 h-px -translate-y-1/2 bg-input'
              style={{ left: THUMB / 2, right: THUMB / 2 }}
            />
            <div
              className='absolute top-1/2 h-px -translate-y-1/2 bg-foreground'
              style={{
                left: THUMB / 2,
                width: `calc((100% - ${THUMB}px) * ${ratio})`,
              }}
            />
            {TICKS.map((v) => (
              <span
                key={v}
                className={cn(
                  'absolute top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full',
                  v <= pct ? 'bg-foreground' : 'bg-input',
                )}
                style={{ left: posOf(v / 100) }}
              />
            ))}
            <span
              className='pointer-events-none absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border-2 border-background bg-foreground'
              style={{ left: posOf(ratio) }}
            />
            <input
              id={sliderId}
              type='range'
              min={0}
              max={100}
              step={1}
              value={Math.round(pct)}
              disabled={max === undefined || !(max > 0)}
              aria-label={t('perp-pick-amount-share-maximum')}
              onChange={(e) => setPct(Number(e.target.value))}
              className='range-bare absolute inset-x-0 -inset-y-2 h-auto w-full cursor-pointer disabled:cursor-not-allowed'
            />
          </div>
          <div className='relative h-3.5 text-[10px] text-muted-foreground'>
            {TICKS.map((v) => (
              <span
                key={v}
                className='absolute -translate-x-1/2 font-mono'
                style={{ left: posOf(v / 100) }}
              >
                {v}%
              </span>
            ))}
          </div>
        </div>

        <div className='flex flex-col gap-1 text-[11px]'>
          <Row
            label={
              mode === 'add' ? t('perp-max-addable') : t('perp-max-reducible')
            }
            value={
              max !== undefined ? fmtCcyAmount(max, quote, AMOUNT_DP) : '—'
            }
            tone={overMax ? 'down' : 'muted'}
            tip={
              mode === 'add'
                ? t('perp-lower-settlement-currency-balance-accounts-available')
                : t('perp-estimate-position-margin-unrealized-loss-initial')
            }
          />
          <Row
            label={t('perp-current-liq-price')}
            value={liqNow}
            tone='muted'
          />
          <Row
            label={
              mode === 'add'
                ? t('perp-liq-price-after-adding')
                : t('perp-liq-price-after-reducing')
            }
            value={liqAfterNode}
            tone='warning'
            tip={t('perp-estimate-shifts-current-liquidation-price-1')}
          />
        </div>

        {overMax ? (
          <div className='text-[11px] text-destructive leading-snug'>
            {mode === 'add'
              ? t('perp-exceeds-accounts-available-balance')
              : t('perp-exceeds-estimated-max-reducible-amount-exchange')}
          </div>
        ) : null}

        <button
          type='button'
          onClick={submit}
          disabled={invalid}
          className='disabled:disabled-skin rounded-md bg-primary py-2.5 font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
        >
          {adjust.isPending ? t('auth-submitting') : t('tpsl-confirm')}
        </button>
      </div>
    </ModalSheet>
  );
}
