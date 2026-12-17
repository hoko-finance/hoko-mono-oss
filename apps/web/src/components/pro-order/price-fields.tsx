import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { FieldLabel } from './field-label';
import {
  PRICE_INPUT_RE,
  PRICE_MODE_LABEL,
  PRICE_MODES,
  type PriceMode,
} from './use-pro-order-form';

/**
 * Order price field: limit / advanced limit use a price-mode dropdown + an
 * editable input; the market form has no "price" decision point, so the
 * whole cell degrades to a read-only reference card.
 *
 * On the market path, rendering the ask price as a prefixed read-only input
 * lets a piece of reference info pose as a field: the box changes color on
 * hover and sits at equal width beside the real "委托数量" (Order quantity)
 * input, so it gets too much weight while the user can't type into it. So
 * only the number stays here — it's still the base of the whole estimate
 * block below ("≈$/张" (≈$ per contract), total premium, leverage, TP/SL
 * anchors); hiding it would leave "总权利金 $X" (Total premium $X) without
 * a source; below lg the order book scrolls out of view above, so the form
 * must keep a fill-price expectation too.
 *
 * Also moves "卖一档可用量" (Available at best ask) from the second
 * confirmation dialog into the card: what really decides a market order's
 * outcome is whether depth suffices (excess = partial fill + remainder
 * resting), which matters more to see before submitting than the ask price
 * itself.
 *
 * Both forms live in one component rather than separately because the limit
 * branch's "input + prefix" structure is shared across three tabs; written
 * separately, some styling change would inevitably update only half. The
 * switch itself is computed by `useProOrderForm` (the market tab and "计划委托
 * + 市价执行" (Plan order + market execution) both forbid sending
 * priceOption; the server answers that with an **explicit 422**, not a
 * silent ignore).
 *
 * Note the reference-card branch is **now reached only by the market tab**:
 * plan-order market execution doesn't render this component at all (the
 * page-side planMarket check) — that path's fill price is the ask at the
 * moment of firing, possibly days later, and the current ask in the form
 * would only be read as "I'll buy at this price". `usesPriceOption` still
 * covers both forms, because it expresses **don't send priceOption**,
 * independent of rendering.
 *
 * Style class names are passed in by the page (same convention as
 * `plan-trigger-fields.tsx`): the outer frame is drawn by the container and
 * the embedded dropdown has no border of its own, otherwise hover/focus would
 * draw a second ring inside the box.
 */
export function PriceFields({
  usesPriceOption,
  settleCcy,
  priceMode,
  onPriceModeChange,
  priceStr,
  onCustomPriceChange,
  placeholder,
  perLotUsdText,
  ivText,
  marketTtlMinutes,
  askDepth,
  takenAtTrigger,
  selectClassName,
}: {
  /**
   * false = market form (market tab or plan-order market execution): no
   * price field. Only the market tab actually renders the reference card —
   * plan market doesn't mount this component at all (see above).
   */
  usesPriceOption: boolean;
  settleCcy: string;
  priceMode: PriceMode;
  onPriceModeChange: (mode: PriceMode) => void;
  /**
   * Display price computed from the market; in custom mode it's the user's
   * raw input
   */
  priceStr: string;
  /**
   * Called in only two places, both in custom mode: user typing (the
   * component already filters by `PRICE_INPUT_RE`), and seeding with the
   * current follow price when switching to "自定义" (Custom). **Seeding isn't
   * filtered** — the follow price is a raw market value (mark price has a
   * long floating-point tail), and gating it by the input format would leave
   * the box empty.
   */
  onCustomPriceChange: (v: string) => void;
  placeholder: string;
  /** Formatted (with $ or a placeholder): USD per contract */
  perLotUsdText: string;
  ivText: string;
  /**
   * Resting window (minutes) for the market form. When empty the server fills
   * in a default, so this must show the **effective value** rather than the
   * user input — "余量将以 X 价挂 N 分钟" (Remainder rests at price X for N
   * minutes) mustn't leave the user guessing.
   */
  marketTtlMinutes?: number;
  /**
   * Best-ask depth (passed only by the market tab: plan-order market
   * execution only takes liquidity at the moment of firing, so current depth
   * says nothing). `short` = order size exceeds that level's available size;
   * it will partially fill + the remainder rests.
   */
  askDepth?: { availableLots: string; orderLots: string; short: boolean };
  /**
   * Will the price in this field be re-taken **at the moment of firing**
   * (`priceTakenAtTrigger`)? When true, a "触发时重新取价" (Price re-taken at
   * trigger) line sits below the field, with the full story in ⓘ — the
   * number ticking with the market in the box isn't a promise on a plan
   * order, and this field looks exactly like regular limit, so it's
   * invisible unless said. The four places on the confirm dialog side share
   * this source (see confirm-pricing).
   */
  takenAtTrigger?: boolean;
  selectClassName: string;
}) {
  // — Market form: read-only reference card, no field box —
  if (!usesPriceOption)
    return (
      <div className='rounded-lg border border-input bg-muted/40 px-3 py-2 text-[11px] leading-relaxed'>
        <div className='flex flex-wrap items-baseline gap-x-3 gap-y-1'>
          <span className='text-muted-foreground'>{t('order-best-ask')}</span>
          <span className='font-mono font-semibold text-sm'>
            {priceStr || '—'} {settleCcy}
          </span>
          <span className='font-mono text-faint'>
            {tNodes('order-perlotusdtext-contract', { perLotUsdText })}
          </span>
          <span className='font-mono text-faint'>IV {ivText}</span>
        </div>
        {askDepth && (
          <div className='mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1'>
            <span className='text-muted-foreground'>
              {t('order-size-best-ask')}
            </span>
            <span className='font-mono text-faint'>
              {tNodes('order-v0-contract-v1-ordered', {
                v0: askDepth.availableLots,
                v1: askDepth.orderLots,
              })}
            </span>
            {askDepth.short && (
              <span className='text-warning'>
                {t('order-partially-fill-remainder-rests')}
              </span>
            )}
          </div>
        )}
        <div className='mt-1 text-faint'>
          {tNodes('order-placed-best-market-price-available-ask', {
            v0:
              marketTtlMinutes !== undefined &&
              t('order-canceled-automatically-if-has-not-filled', {
                marketTtlMinutes,
              }),
          })}
        </div>
      </div>
    );

  return (
    <div>
      <FieldLabel
        required
        tip={
          <>
            {/* The plan-order sentence goes first: it overturns exactly what
            the next sentence "跟随行情自动更新" (Auto-updates with market)
            would make users read (that the number in the box is my fill
            price) */}
            {takenAtTrigger && (
              <p className='mb-1.5'>
                {t('order-trigger-orders-limit-price-taken-from')}
              </p>
            )}
            <p>{t('order-best-ask-best-bid-mark-price')}</p>
          </>
        }
      >
        {t('order-order-price-settleccy', { settleCcy })}
      </FieldLabel>
      <div className='flex items-center gap-2 rounded-md border border-input bg-card px-2 py-1.5 focus-within:border-primary hover:border-primary'>
        <Select
          value={priceMode}
          onValueChange={(v) => {
            const mode = v as PriceMode;
            // When switching to custom, start from the current follow price to
            // avoid an empty box
            if (mode === 'custom') onCustomPriceChange(priceStr || '');
            onPriceModeChange(mode);
          }}
        >
          <SelectTrigger
            className={`${selectClassName} font-semibold text-primary`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PRICE_MODES.map((m) => (
              <SelectItem key={m} value={m}>
                {t(PRICE_MODE_LABEL[m])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <input
          type='text'
          inputMode='decimal'
          value={priceStr}
          readOnly={priceMode !== 'custom'}
          placeholder={placeholder}
          onChange={(e) => {
            if (PRICE_INPUT_RE.test(e.target.value))
              onCustomPriceChange(e.target.value);
          }}
          className='w-full bg-transparent text-right font-mono font-semibold text-sm outline-none placeholder:font-normal placeholder:font-sans placeholder:text-faint placeholder:text-xs'
        />
      </div>
      <div className='mt-1.5 flex items-center justify-between gap-3 font-mono text-[11px] text-faint'>
        <span>{tNodes('order-perlotusdtext-contract', { perLotUsdText })}</span>
        <span>IV {ivText}</span>
      </div>
      {/* The visible half: ⓘ needs a hover / tap to show, while this line
      overturns the expectation users naturally form from the number in the
      box — leaving it only in ⓘ is as good as not saying it */}
      {takenAtTrigger && (
        <div className='mt-1 text-[11px] text-faint'>
          {t('order-repriced-from-market-when-fires')}
        </div>
      )}
    </div>
  );
}
