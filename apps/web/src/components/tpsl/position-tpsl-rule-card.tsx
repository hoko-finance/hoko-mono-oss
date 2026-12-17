import { absDistanceCeiling, isPremiumAxisSource } from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import { Info, Trash2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ActionHint, Hint } from '@/components/hint';
import { TriggerSourceSelect } from '@/components/trigger-source-select';
import { t } from '@/i18n';
import {
  basisQty,
  callbackValid,
  hardStopCrossed,
  hardStopPriceOf,
  type LimitMode,
  limitAbsBound,
  limitBound,
  limitFollowingTrigger,
  limitOffsetValid,
  type PositionCtx,
  type PositionRuleDraft,
  PRICE_RE,
  pctFromTrigger,
  pnum,
  priceRe,
  type RuleBasis,
  type RuleExec,
  type RuleKind,
  type RuleScale,
  type RuleSource,
  reBasis,
  roundTo,
  rulePnl,
  ruleQty,
  SIGNED_RE,
  sourceOptions,
  switchQtyMode,
  triggerFromPct,
  triggerSideError,
} from '@/lib/position-tpsl-rules';
import { decimalsOf, fmtPrice, fmtPriceExact } from '@/lib/price-format';
import { labelOf, tipOf } from '@/lib/trigger-source-labels';

/**
 * Carrier label: resting on exchange (green) / platform monitored (orange)
 * / plan order (neutral)
 */
export type RuleCarrier = 'exchange' | 'platform' | 'plan';

/**
 * Close size entered in a unit the caller picks (option forms: 张 / coin /
 * %; see `lib/option-close-qty`). **What `rule.qty` stores doesn't change**
 * — a ratio % in relative mode, a coin amount in absolute mode — and
 * everything else on the card (cap, PnL, gate, submit) keeps reading
 * it; this only changes what the input shows and how typing maps back to
 * the stored value. Built by the caller, which knows the lot grid and what
 * it stores; the card stays unit-agnostic.
 */
export type QtyField<U extends string = string> = {
  unit: U;
  units: { value: U; label: string }[];
  /** Unit switches are form-wide (the group header totals use one unit) */
  onUnit: (u: U) => void;
  /** Input pattern for the current unit */
  re: RegExp;
  /** Stored value → the input's text */
  text: (stored: string) => string;
  /** Stored value → "2 张" for summary lines */
  label: (stored: string) => string;
  /**
   * Typed text → snapped stored value, plus a note when the number was
   * changed (capped / rounded / raised). `undefined` = empty or not a
   * number.
   */
  snap: (raw: string) => { value: string; note?: string } | undefined;
  /** Standing note for a stored value (e.g. per-order rounding in bulk) */
  note?: ((stored: string) => string | undefined) | undefined;
};

/**
 * Facts on an **already placed leg**: the things the draft can't express
 * and the card shouldn't guess. The caller reads them from the leg; filling
 * none means "infer from the rule with the same basis" (as for new rules).
 * Per-field semantics in the same-named props below.
 */
export interface RuleFacts {
  anchored?: boolean | undefined;
  triggerDirection?: 'risesTo' | 'fallsTo' | undefined;
  activationPrice?: string | undefined;
}

/**
 * Which fields are locked. When amending an **already placed** leg, only
 * the fields each carrier's amend rules allow are editable (exchange legs:
 * trigger price only; plan-order legs: trigger price/order price/quantity;
 * platform legs: trigger price or callback) — other fields are shown but
 * not editable, since changing them means a different leg.
 */
export interface RuleLocks {
  kind?: boolean;
  src?: boolean;
  basis?: boolean;
  trigger?: boolean;
  qty?: boolean;
  exec?: boolean;
  limit?: boolean;
  cb?: boolean;
  /**
   * The hard stop (#225) has its own lock: when amending, a trailing leg's
   * `trigger` (activation price) is locked while the hard stop is editable
   * (even after activation), so the two can't share `trigger`.
   */
  hardStop?: boolean;
  remove?: boolean;
}

const BASIS_LABEL: Record<RuleBasis, () => string> = {
  roi: () => t('tpsl-return'),
  change: () => t('tpsl-change'),
  pnl: () => t('tpsl-pnl'),
};

/**
 * The basis value cell (ROE / % change / PnL, signed).
 *
 * An empty SL leg starts with a `-`: SLs are almost always on the loss
 * side, and this cell derives direction from the sign (positive =
 * favorable), so a user entering `10` out of TP habit would place the SL at
 * +10% profit. The `-` is only a **display-layer default**; the draft's
 * `pct` stays an empty string — the paths that back-compute from the
 * trigger price or switch basis all write `pct` back to an empty string, so
 * putting `-` into the draft would need patching on every path, and `-`
 * itself isn't a valid number (downstream `pnum` reads it as NaN).
 *
 * Once the user deletes the `-` (input becomes empty), remember "no minus
 * sign in this cell" and don't add it back — an SL on the profit side
 * (locking profit) is legitimate.
 *
 * **Not shown in locked (read-only) cells** (Issue #482): `-` is an input
 * default for someone "about to type a number", and a read-only cell has
 * no next step; shown there it becomes a fake value, inconsistent with the
 * `—` placeholder of other empty cells too.
 */
function SignedPctInput({
  value,
  side,
  locked,
  onChange,
}: {
  value: string;
  side: PositionRuleDraft['side'];
  locked?: boolean;
  onChange: (v: string) => void;
}) {
  const [minusCleared, setMinusCleared] = useState(false);
  const shown =
    side === 'sl' && value === '' && !minusCleared && !locked ? '-' : value;
  return (
    <input
      inputMode='decimal'
      value={shown}
      placeholder='—'
      readOnly={locked}
      onFocus={(e) => {
        // Clicking the blank space left of the number in a right-aligned box
        // puts the caret before the `-`, so the next digit becomes `5-`. Move
        // it to the end; if that fails, onChange below catches it again
        const el = e.currentTarget;
        requestAnimationFrame(() => {
          if (el.value === '-') el.setSelectionRange(1, 1);
        });
      }}
      onChange={(e) => {
        let next = e.target.value;
        const trailing = shown === '-' && /^(\d*(\.\d{0,8})?)-$/.exec(next);
        if (trailing) next = `-${trailing[1]}`;
        if (!SIGNED_RE.test(next)) return;
        setMinusCleared(next === '');
        onChange(next);
      }}
      className='mx-1.5 w-full min-w-0 bg-transparent text-right font-mono text-[13px] outline-none placeholder:text-faint'
    />
  );
}

/**
 * The 40px input in the expanded state (per the design spec
 * `height:40px;border:1px solid;` with the page background color)
 */
function Field({
  label,
  value,
  onChange,
  prefix,
  suffix,
  placeholder,
  invalid,
  locked,
  re = PRICE_RE,
  className,
  lead,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  /**
   * An undeletable symbol right before the number (display only, not part of
   * value)
   */
  prefix?: string;
  suffix?: string;
  placeholder?: string;
  invalid?: boolean;
  locked?: boolean;
  re?: RegExp;
  className?: string;
  /**
   * A control in the label position (relative mode's "按涨跌幅 / 按价格" (By %
   * change / By price) dropdown, Issue #492): when given it **replaces** the
   * text label — label and dropdown side by side would print
   * "触发涨跌幅 按涨跌幅" (Trigger % change By % change), two words saying the
   * same thing. `label` must still be passed: screen readers rely on
   * aria-label to know what the cell is.
   */
  lead?: ReactNode;
}) {
  return (
    <label
      className={cn(
        // Small screens shrink each cell from 40px to 36px: this card fits four
        // or five cells per screen, and saving 4px per cell adds up to enough
        // to fit the whole "委托价" (Order price) row into view
        'flex h-9 min-w-0 items-center gap-1.5 rounded-md border bg-background px-3 sm:h-10',
        invalid
          ? 'border-destructive'
          : 'border-input focus-within:border-primary',
        locked && 'opacity-70',
        className,
      )}
    >
      {lead ?? <span className='shrink-0 text-[11px] text-faint'>{label}</span>}
      {/* The prefix must hug the number: the input is right-aligned, and a
          prefix left of a w-full box would sit across a wide gap. With a
          prefix the input is sized by content (ch), and the prefix is pushed
          right with ml-auto, with -mr-1.5 cancelling the label's gap-1.5 */}
      {prefix ? (
        <span className='-mr-1.5 ml-auto shrink-0 font-mono text-[13px] text-muted-foreground'>
          {prefix}
        </span>
      ) : null}
      <input
        inputMode='decimal'
        value={value}
        placeholder={placeholder ?? '—'}
        readOnly={locked}
        aria-label={lead ? label : undefined}
        // With a monospace font, width in ch by character count keeps the
        // number against the prefix; the `size` attribute leaves an extra cell
        // or two, opening a gap between `−` and the number
        style={
          prefix
            ? {
                width: `${Math.max((value || (placeholder ?? '—')).length, 1) + 0.25}ch`,
              }
            : undefined
        }
        onChange={(e) => {
          if (re.test(e.target.value)) onChange(e.target.value);
        }}
        className={cn(
          'min-w-0 bg-transparent text-right font-mono text-[13px] outline-none placeholder:text-faint',
          prefix ? 'max-w-full' : 'w-full',
        )}
      />
      {suffix ? (
        <span className='shrink-0 text-[10.5px] text-faint'>{suffix}</span>
      ) : null}
    </label>
  );
}

/** A group of small chips (fixed/trailing, market/limit) */
function Chips<T extends string>({
  value,
  options,
  onChange,
  locked,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  locked?: boolean;
}) {
  return (
    <div className='flex gap-1'>
      {options.map((o) => (
        <button
          key={o.value}
          type='button'
          disabled={locked && o.value !== value}
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded px-2 py-1 text-[11px] leading-none',
            o.value === value
              ? 'bg-primary/15 text-primary'
              : 'bg-secondary text-muted-foreground hover:text-foreground',
            'disabled:opacity-40',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Look of the dashed-underline select (the design spec's price source /
 * basis dropdowns), same as the template form's InlineSelect. Pulled out
 * as a constant because the source cell became `TriggerSourceSelect` (with
 * ⓘ, #295), and both must look identical — three dropdowns in one row,
 * with only one bordered differently, would stand out.
 */
const INLINE_SELECT_CLS =
  'inline-flex h-6 w-auto min-h-0 gap-0.5 rounded-none border-0 border-b border-dashed border-faint/60 bg-transparent px-0.5 py-0 text-[11.5px] text-muted-foreground shadow-none hover:border-primary focus-visible:border-primary focus-visible:ring-0 disabled:opacity-60 pointer-coarse:min-h-0 [&_svg]:size-3';

/**
 * Entry-mode dropdown for the relative-mode trigger cell (Issue #492): by %
 * change / by price. Sits in `Field`'s label position (`lead`), styled like
 * the source dropdown in the same row (`INLINE_SELECT_CLS`). The two
 * options' text is the cell's label: whatever is selected names the cell.
 */
function RelTriggerModeSelect({
  byPrice,
  locked,
  onChange,
}: {
  byPrice: boolean;
  locked?: boolean | undefined;
  onChange: (byPrice: boolean) => void;
}) {
  return (
    <InlineSelect
      value={byPrice ? 'price' : 'pct'}
      locked={locked}
      options={[
        { value: 'pct', label: t('tpsl-by-distance-mode') },
        { value: 'price', label: t('tpsl-price') },
      ]}
      onChange={(v) => {
        const next = v === 'price';
        if (next !== byPrice) onChange(next);
      }}
      className='-ml-0.5 shrink-0'
    />
  );
}

/**
 * Dashed-underline select (the design spec's price source / basis
 * dropdowns), same look as the template form's InlineSelect
 */
function InlineSelect<T extends string>({
  value,
  options,
  onChange,
  locked,
  className,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  locked?: boolean;
  className?: string;
}) {
  return (
    <Select
      value={value}
      onValueChange={(v) => onChange(v as T)}
      disabled={locked}
    >
      <SelectTrigger className={cn(INLINE_SELECT_CLS, className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align='start'>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} className='text-[12px]'>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * 4c rule card: collapsed into a one-line summary, parameters only when
 * expanded. **Fully controlled** — state lives in the caller; this only
 * reports "which field changed" plus the cross-computed results to
 * `onChange`.
 *
 * Cross-computation rules (design spec §5):
 * - change trigger price → recompute basis value; change basis value →
 *   recompute trigger price; switch basis → keep the trigger price, only
 *   recompute the displayed value;
 * - an empty string isn't 0: clearing either side clears the other, never
 *   producing a 0.
 */
export function PositionTpslRuleCard({
  rule,
  index,
  ctx,
  base,
  quote,
  priceDp,
  exactSummaryPrice = false,
  fmtPnl,
  refPrice,
  refLabel,
  carrier,
  locks = {},
  kinds = ['fixed', 'trailing'],
  sources = ['last', 'mark', 'index'],
  execs = ['market', 'limit'],
  limitMode = 'price',
  scale = 'absolute',
  allowQtyPct = false,
  allowHardStop = false,
  slTrailsFromEntry = false,
  anchored = true,
  triggerDirection,
  activationPrice,
  limitExecNote,
  note,
  hidePnl,
  qtyField,
  pnlCtx,
  onChange,
  onToggle,
  onRemove,
}: {
  rule: PositionRuleDraft;
  /** Sequence number by firing order (from 1) */
  index: number;
  ctx: PositionCtx;
  /** Coin unit (BTC) */
  base: string;
  /** Quote unit (USDT) */
  quote: string;
  priceDp: number;
  /**
   * The collapsed summary prints the trigger **as stored** (up to 8
   * decimals, no trailing zeros, `fmtPriceExact`) instead of padding /
   * truncating to `priceDp`. Option callers set it: premiums are typed finer
   * than the 4-decimal premium tick, and a leg stored at 0.01235 summarised
   * as "≥ 0.0123" reads as a different trigger (2026-11-13). Perps keep the
   * tick-padded form (their triggers sit on the tick grid).
   */
  exactSummaryPrice?: boolean;
  /**
   * How to print the "预期收益" (Expected PnL) amount. The default is a
   * fixed 2 decimals, meant for USDT-quoted perps; coin-margined options are
   * in BTC / ETH, with per-contract PnL often at the 0.000x magnitude, and 2
   * decimals would print 0.00, conveying nothing (2026-10-15 user feedback).
   * Option callers pass an 8-decimal truncation on the same basis as
   * position rows.
   */
  fmtPnl?: ((n: number) => string) | undefined;
  /**
   * Current price: for judging "fires immediately once placed"; not judged
   * when absent
   */
  refPrice?: number | undefined;
  /**
   * What the reference price is called (default "现价" (Current price); on
   * in-flight orders "委托价" (Order price))
   */
  refLabel?: string | undefined;
  carrier?: RuleCarrier | undefined;
  locks?: RuleLocks;
  kinds?: RuleKind[];
  /**
   * Which sources this form exposes. **Each leg has its own source**: option
   * protection legs may legitimately trigger on option mark price / option
   * last price / underlying index price / underlying last price, and the
   * draft's `src` is that leg's fact (not a placeholder). Names always come
   * from the single table via `labelOf` (Issue #299); the component accepts
   * no "display name override" — that override once printed a leg judged by
   * last price under the mark price's name.
   */
  sources?: RuleSource[];
  execs?: RuleExec[];
  /**
   * What the limit-execution cell holds: `price` = absolute order price
   * (exchange legs / plan-order legs), `offsetPct` / `offsetAbs` =
   * concession (platform-monitored legs — they only have a reference price
   * at firing). Units and validation differ for all three: prices have a 5%
   * tolerance band, a concession magnitude is bounded by |v| < 100, and an
   * absolute concession on a long is bounded by the leg's reference price
   * (see `limitAbsBound`).
   */
  limitMode?: LimitMode;
  /**
   * Whether this form takes absolute prices or relative magnitudes (default
   * `absolute`; semantics in `RuleScale`). In `relative` mode the "触发价"
   * (Trigger price) cell isn't shown at all, only % change; the "平仓数量"
   * (Close quantity) cell is a ratio %, based on each opening order's own
   * fill size, so the upper bound is always 100 rather than `ctx.qty`.
   */
  scale?: RuleScale;
  /**
   * Whether the close-size cell shows the "按数量 / 按百分比" (By quantity /
   * By percent) track selector (off by default).
   *
   * **Enabled per entry point**, not globally: the percentage track just
   * converts the ratio to a coin size before submit (`ruleQty`), so only
   * entry points that **convert before submit** may enable it — one that
   * doesn't would send "50" as 50 coins. Relative mode is unaffected: that
   * cell is a ratio anyway.
   */
  allowQtyPct?: boolean;
  /**
   * Whether trailing rules show the "硬止损收益率" (Hard-stop ROE) cell
   * (#225, off by default).
   *
   * **Enabled per entry point**: the server writes hard-stop lines only from
   * standalone tracking orders (template-built legs get their spec replaced
   * wholesale by template edit propagation, and option legs' trigger source
   * may be on a different axis from the anchor), so only entry points
   * submitting standalone tracking orders enable it — the web-side entry
   * point (PerpTrailOrderForm) was removed with #716, and the perp SL-side
   * hard-stop line is now derived by #698; only the amend dialog still
   * enables it, for legs **already carrying** a hard-stop line. Shown only
   * in absolute mode on the same basis (`anchored`): the cell converts ROE
   * from the entry price, which legs on a different basis can't do.
   */
  allowHardStop?: boolean;
  /**
   * SL-side trailing rules **track from entry, based on the entry price**,
   * with no activation condition (Issue #698, off by default).
   *
   * **Enabled per entry point**: only entry points submitting a perp rule
   * list (planned server-side via planRulesToSpecs) have these
   * semantics — the order panel's "自定义…" (Custom…), and since #715 the
   * position's "修改止盈止损 › 自定义规则" (Modify TP/SL › Custom rules),
   * which also saves as a one-off strategy. Not enabled for the option side
   * or editing placed legs (they don't go through this planning). Once
   * enabled, the activation cell becomes a locked "开仓价" (Entry price)
   * cell.
   */
  slTrailsFromEntry?: boolean;
  /**
   * Is this rule's trigger price on **the same basis** as `ctx` (default
   * true)?
   *
   * The card's % change/ROE/PnL, expected PnL, and the "fires immediately
   * once placed" direction check are all converted from `ctx.entry` — valid
   * only for legs whose "trigger price shares the entry price's basis".
   * Option protection legs can trigger on the **underlying price**: such a
   * leg's trigger price is 77,000 (index) while `ctx.entry` is 0.192
   * (premium), so every converted number is wrong (observed printing
   * "涨跌幅 +40,104,066%" (% change +40,104,066%), and being judged "方向不对"
   * (Wrong direction), disabling the whole submit).
   *
   * When false none of these derived values are shown: only the leg's own
   * trigger price and quantity, truthfully. **Don't use it as "read-only"**
   * — trigger price, ratio and execution mode remain editable on
   * different-basis legs; what changes is the absolute value in the leg's
   * own unit, unrelated to the anchor.
   */
  anchored?: boolean;
  /**
   * Trigger direction (`risesTo` = ≥). Defaults to inference from "TP/SL +
   * long/short", which holds for **same-basis** legs; it can't be inferred
   * for different-basis legs — a bought put's SL by underlying price is
   * "underlying ≥ x", and inference would write ≤, printing the direction
   * reversed. Pass the leg's fact when available rather than letting the
   * card guess.
   */
  triggerDirection?: 'risesTo' | 'fallsTo' | undefined;
  /**
   * A trailing leg's activation price (a fact on the leg, not editable in
   * this form). Used in two places: as the upper-bound reference for an
   * absolute concession, and for **displaying the activation price of
   * different-basis legs** — their "activation ROE" can't be computed (see
   * `anchored`), so this absolute price is all that can be stated
   * truthfully.
   */
  activationPrice?: string | undefined;
  /**
   * Note on the cost of limit execution: only when `rule.exec === 'limit'`,
   * as an ⓘ icon on the execution-mode cell, shown on click/hover (same as
   * `Hint`). **The caller decides by carrier whether to pass it** — the
   * sentence names "30 分钟未成交自动撤销" (Auto-canceled if unfilled in 30
   * minutes), a TTL only platform-monitored legs (conditional orders placed
   * by the engine) actually have; after firing, exchange-native legs and
   * plan orders have their limit order handled by the exchange, with no
   * such mechanism, so passing it would teach the user something that
   * doesn't exist (tpsl-template-detail.tsx already makes the same check
   * for options).
   */
  limitExecNote?: ReactNode;
  /**
   * An extra line at the end of the expanded state (each entry point's
   * supplementary note)
   */
  note?: ReactNode;
  /**
   * Skip expected PnL (Discussion #260): for option cross-contract source
   * legs the trigger price is the underlying's USD price while the holding
   * is premium, so `rulePnl`'s "(trigger price − anchor) × quantity" is the
   * underlying's PnL, not this option's — printed, it'd be a number in the
   * wrong unit entirely.
   */
  hidePnl?: boolean | undefined;
  /**
   * Enter the close size as 张 / coin / % (see `QtyField`). Absent = the
   * original cell (ratio % in relative mode, coin size in absolute mode).
   */
  qtyField?: QtyField | undefined;
  /**
   * Context for **expected PnL only**, when it differs from `ctx`. The
   * option position-wide attach has no single anchor (each opening order
   * has its own average fill), so `ctx.entry` is 0 and trigger prices
   * aren't printed — correctly. But the PnL summed over the orders is
   * exact for a % move: Σ anchorᵢ × qtyᵢ × move = (fill-weighted average
   * anchor) × Σ qtyᵢ × move. The caller passes that weighted context here
   * so PnL can show without the card pretending there's one trigger price.
   */
  pnlCtx?: PositionCtx | undefined;
  onChange: (patch: Partial<PositionRuleDraft>) => void;
  onToggle: () => void;
  onRemove?: (() => void) | undefined;
}) {
  /**
   * The qtyField input's text while it's being typed in (null = not
   * editing: show the stored value converted). Kept local so a half-typed
   * "0.0" isn't snapped away under the cursor; the snap is written back on
   * blur, with its note.
   */
  const [qtyDraft, setQtyDraft] = useState<string | null>(null);
  const [qtyNote, setQtyNote] = useState<string | undefined>();
  const isTp = rule.side === 'tp';
  const isTrail = rule.kind === 'trailing';
  const fromEntry = slTrailsFromEntry && isTrail && !isTp;
  const isRel = scale === 'relative';
  /** Whether the hard-stop cell shows (#225): see `allowHardStop` */
  const showHardStop = allowHardStop && isTrail && !isRel && anchored;
  const hardStopPx = showHardStop ? hardStopPriceOf(ctx, rule, priceDp) : '';
  const hardStopBad = showHardStop && hardStopCrossed(ctx, rule, refPrice);
  const trig = pnum(rule.trigger);
  /**
   * Is the close size a ratio: always in relative mode (based on each
   * order's own fill size); in absolute mode it depends on the track this
   * rule chose (`qtyPct`).
   */
  const qtyIsPct = isRel || rule.qtyPct === true;
  /**
   * Upper bound of the close size: always 100 for a ratio, the position size
   * for coin size
   */
  const qtyCap = qtyIsPct ? 100 : ctx.qty;
  /**
   * The track selector shows only in absolute mode with a position size to
   * convert against: without a base, nothing entered after switching can be
   * converted to a coin size, and submit could only send 0 or the raw value,
   * both wrong.
   */
  const qtyModes = allowQtyPct && !isRel && ctx.qty > 0;
  /**
   * How many coins this rule actually closes (percentage track already
   * converted)
   */
  const qtyBase = ruleQty(ctx, rule);
  /**
   * Over the upper bound (coin size above position / ratio over 100) — the
   * red outline and the hint below share this criterion
   */
  const qtyOver = pnum(rule.qty) > qtyCap + 1e-9;
  /**
   * What must be recomputed when the close size changes (including track
   * switches): the displayed value of the "盈亏" (PnL) basis is converted
   * from the close size (see `basisQty`), while the trigger price is a fact
   * and stays (same basis as `reBasis`). On a track switch the new track
   * must go into `basisQty` too, or the cell would convert PnL treating "50"
   * as 50 coins.
   */
  const qtyPatch = (next: {
    qty: string;
    qtyPct?: boolean;
  }): Partial<PositionRuleDraft> => ({
    ...next,
    ...(rule.basis === 'pnl' && rule.kind === 'fixed'
      ? {
          pct: pctFromTrigger(
            ctx,
            'pnl',
            rule.trigger,
            basisQty(ctx, {
              qty: next.qty,
              qtyPct: next.qtyPct ?? rule.qtyPct,
            }),
          ),
        }
      : {}),
  });
  /**
   * Expected PnL in relative mode: the draft has no trigger price and `qty`
   * is a ratio, so both are converted on the fly (when that's impossible —
   * no anchor, or the ratio base `ctx.qty` unknown — it naturally falls back
   * to undefined, explained truthfully by the faint copy below, never an
   * invented number).
   *
   * Converting the trigger price **must carry the TP/SL sign**: this mode's
   * `pct` is an unsigned magnitude (the input uses `PRICE_RE`,
   * `ruleComplete` checks `> 0`), with direction set by "TP on the
   * favorable side, SL on the adverse side", while `triggerFromPct`'s
   * direction looks only at `ctx.long` — without the sign the SL is also
   * converted toward the favorable side, and the card prints a **green
   * +30%** on a "下跌 30% 平仓" (Close on 30% drop) SL (the summary line is
   * still right, so the two numbers contradict on the spot). Same semantics
   * as `crossTriggerPrice`'s `legSign` on the same path: `ctx.long` already
   * encodes the favorable direction (always true on the premium axis,
   * `!isPut` for cross-contract legs), so only the side flips the sign here.
   * Trailing rules don't flip: their activation is always in the
   * **favorable** direction (same as the `relDir` section below), SL side
   * included — although `rulePnl` returns undefined for trailing anyway,
   * this is written by semantics so the next person doesn't think a side
   * was missed.
   */
  const relSignedPct =
    !isTp && !isTrail && rule.pct !== '' ? `-${rule.pct}` : rule.pct;
  /**
   * Relative mode "按价格" (By price) (Issue #492): that cell takes an
   * absolute price; see `PositionRuleDraft.byPrice`
   */
  const relByPrice = isRel && !isTrail && rule.byPrice === true;
  /** Context for expected PnL only (see `pnlCtx`) */
  const pctx = pnlCtx ?? ctx;
  const relPnlRule = isRel
    ? {
        ...rule,
        // For rules entered by price the trigger price is the entered number;
        // no need to convert back from a magnitude
        trigger: relByPrice
          ? rule.trigger
          : triggerFromPct(pctx, 'change', relSignedPct, priceDp),
        qty: String((pctx.qty * pnum(rule.qty)) / 100),
      }
    : rule;
  /**
   * The magnitude displayed beside the "按价格" (By price) cell: converted by
   * this rule's own anchor (`ctx.entry`), unsigned (direction from TP/SL,
   * same convention as magnitude mode); empty when there's no anchor. It's
   * **display only** — what's submitted is the price; see `draftToPerpRule`.
   */
  const relPctOf = (trigger: string): string => {
    const n = pnum(trigger);
    if (!(ctx.entry > 0) || !(n > 0)) return '';
    return String(roundTo((Math.abs(n - ctx.entry) / ctx.entry) * 100, 2));
  };
  // Different-basis legs get no anchor conversion at all (see `anchored`):
  // computable isn't the same as correct; even with an anchor, option
  // cross-contract source legs (hidePnl) would yield the underlying's PnL,
  // not the option's
  const pnl =
    anchored && !hidePnl ? rulePnl(pctx, relPnlRule, limitMode) : undefined;
  /**
   * Concession tracks (relative prices, both tracks together) — as opposed
   * to the "absolute order price" track
   */
  const isOffset = limitMode !== 'price';
  /**
   * Concession as an absolute quote-currency gap (standalone tracking
   * orders), not a percentage
   */
  const isAbs = limitMode === 'offsetAbs';
  /**
   * Concession track with limit actually selected — expected PnL uses a
   * different basis; see the estimate note below
   */
  const isLimitOffset = isOffset && rule.exec === 'limit';
  /**
   * The order price's 5% tolerance band applies only to absolute prices; the
   * two concession tracks each use their own upper bound
   */
  const bound = isOffset ? undefined : limitBound(ctx, rule);
  /**
   * An absolute limit order price moves with the trigger, keeping its
   * distance (#2041; the offset tracks are relative to the trigger already)
   */
  const followLimit = (trigger: string) =>
    isOffset ? undefined : limitFollowingTrigger(rule, trigger, priceDp);
  /**
   * Bound of an absolute concession (unused by the percentage track, ignored
   * if passed). Only a long's concession has a ceiling (closing sells at
   * reference − offset); `absCeiling` 0 = none, for the error copy
   */
  const absBound = limitAbsBound(rule, ctx.long, activationPrice);
  const absCeiling = absDistanceCeiling(absBound) ?? 0;
  /**
   * Decimal cap of the limit cell: absolute prices (`price` or `offsetAbs`
   * track) tighten to the tick, while a percentage concession
   * (`offsetPct`) isn't tick-bound and keeps the original 8-decimal cap.
   * Without this tightening, the input accepts decimals finer than the tick
   * — the extra digits raise no error and are just quietly erased by
   * `snapPx` on submit, so what the user entered doesn't match what's
   * placed.
   */
  const limitInputRe = !isOffset || isAbs ? priceRe(priceDp) : PRICE_RE;
  // Judged only in the limit state: after switching back to market this cell
  // is hidden, and blocking submit on it would block on an invisible field
  const offsetBad =
    isOffset && rule.exec === 'limit' && !limitOffsetValid(rule, absBound);
  /**
   * "Fires immediately once placed" is judged only in absolute mode:
   * relative-mode magnitudes are always positive with direction fixed by
   * TP/SL and contract direction (TP on the favorable side, SL on the
   * adverse side, same as planRulesToSpecs), so by construction they
   * can't land on the side that fires immediately. What can actually go
   * wrong is a magnitude so large the trigger price computes to ≤ 0; that
   * sentence is given by the caller in the note line (only it knows
   * cross-contract legs' reference prices).
   */
  const sideErr =
    // Relative mode entered by price must be judged too: that cell is an
    // absolute price, and on the wrong side it "fires immediately once placed"
    anchored && (!isRel || relByPrice)
      ? triggerSideError(ctx, rule, refPrice)
      : undefined;
  const srcName = labelOf({ source: rule.src });
  /**
   * A withdrawn, no-longer-selectable source that this leg still uses must
   * still appear in the dropdown (criterion and reasoning in
   * `sourceOptions`) — the summary line's `srcName` printing a name while
   * the dropdown sits empty would be a contradiction.
   */
  const srcOptions = sourceOptions(sources, rule.src);
  /**
   * Direction wording in relative mode. On the premium axis (option mark
   * price / option last price) the buyer is always "up = gain", so state
   * the concrete direction rather than an abstract one; cross-contract
   * sources depend on call/put (call up, put down), and the three perp
   * sources on long/short — the card lacks the contract direction as a fact
   * in both cases, so it only says favorable/adverse. Trailing activation is
   * always in the **favorable** direction (same semantics for TP and SL),
   * not flipped by side.
   */
  const premiumAxis = isPremiumAxisSource(rule.src);
  const relDir = isTrail
    ? premiumAxis
      ? t('tpsl-rises')
      : t('tpsl-moves-favorably')
    : premiumAxis
      ? isTp
        ? t('tpsl-rises')
        : t('tpsl-falls')
      : isTp
        ? t('tpsl-moves-favorably')
        : t('tpsl-moves-adversely');
  /**
   * The close size on the summary line: the percentage track prints the
   * **converted coin size**. The summary says "what this rule will do", and
   * what's placed is a coin size; printing 50% would have the same card
   * show a ratio when collapsed while the expanded expected PnL uses coin
   * size, a mismatch. The expanded "≈ x BTC" is the same number.
   */
  const summaryQty = rule.qtyPct
    ? Number.isFinite(qtyBase)
      ? String(roundTo(qtyBase, 8))
      : '—'
    : rule.qty || '—';
  /**
   * The limit cell's ⓘ (always shown when limit is selected, Issue #449).
   * Three things in one place, since all stem from "limit was selected":
   *
   * - on the concession track, first say what this cell is — the label only
   *   says "限价" (Limit) with % or quote-currency units, which otherwise
   *   reads like "委托价 0%" (Order price 0%). One-off strategies /
   *   platform-monitored legs can only store a concession relative to the
   *   trigger price (the trigger price is only known at the moment of
   *   firing), so this isn't the order price;
   * - the basis cell is converted from the trigger price, excluding the
   *   order price (formerly attached to the ROE tail);
   * - the execution cost the caller supplies per carrier (`limitExecNote`).
   */
  const limitNoteParts: ReactNode[] = [
    isOffset
      ? isAbs
        ? t('tpsl-max-slippage-limit-offset-abs', { quote })
        : t('tpsl-max-slippage-limit-offset-pct')
      : null,
    // Different-basis legs have no basis cell (see `anchored`), so this
    // sentence would refer to nothing
    anchored ? t('tpsl-roe-change-pnl-next-trigger') : null,
    limitExecNote ?? null,
  ].filter((x) => x !== null);
  // With none of the three (absolute order price + different-basis leg + no
  // cost note from the caller) no ⓘ is shown — opening an empty bubble is
  // worse than no icon
  const limitNote = limitNoteParts.length ? (
    <span className='flex flex-col gap-1'>
      {limitNoteParts.map((x, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed three parts, stable order
        <span key={i}>{x}</span>
      ))}
    </span>
  ) : undefined;
  const fmtN = (n: number, d: number) =>
    Number.isFinite(n)
      ? n.toLocaleString('en-US', {
          minimumFractionDigits: d,
          maximumFractionDigits: d,
        })
      : '—';

  /**
   * Relative-mode summary: the subject is this leg's own source, the
   * predicate is direction word + magnitude, the object is the ratio.
   * Written separately from absolute mode rather than stuffing "price /
   * magnitude" into one placeholder — the two modes have different sentence
   * parts (absolute has the comparator ≥/≤, relative has a direction word),
   * and forcing them together would inevitably garble the English.
   */
  /**
   * The close size on relative-mode summary lines: in the caller's unit
   * when it gives one ("2 张"), else the ratio with its % sign. The %
   * used to be baked into the sentences, which is why they now take the
   * unit along with the number.
   */
  const relQtyLabel = qtyField
    ? qtyField.label(rule.qty)
    : rule.qty
      ? `${rule.qty}%`
      : '—';
  /**
   * Absolute-mode summaries print "{qty} {base}"; with a qtyField the label
   * already carries its unit ("2 张"), so `base` goes empty
   */
  const absQtyArgs = qtyField
    ? { qty: qtyField.label(rule.qty), base: '' }
    : { qty: summaryQty, base };
  const fromEntrySummary = t('tpsl-trail-from-entry-retrace-cb-close', {
    cb: rule.cb ? `${rule.cb}${rule.cbAbs ? ` ${quote}` : '%'}` : '—',
    // Relative mode's qty is a ratio, not a coin amount: printing it with
    // `base` read "平 100 BTC" for a 100% leg on 0.05 BTC held
    ...(isRel ? { qty: relQtyLabel, base: '' } : absQtyArgs),
  });
  const relSummary = fromEntry
    ? fromEntrySummary
    : isTrail
      ? rule.pct === ''
        ? isTp
          ? t('tpsl-trailing-take-profit-enter-activation-distance')
          : t('tpsl-trailing-stop-loss-enter-activation-distance')
        : t('tpsl-src-dir-act-then-track-close', {
            src: srcName,
            dir: relDir,
            act: rule.pct,
            cb: rule.cb || '—',
            qty: relQtyLabel,
          })
      : relByPrice
        ? rule.trigger === ''
          ? isTp
            ? t('tpsl-fixed-tp-trigger-price-only')
            : t('tpsl-fixed-sl-trigger-price-only')
          : t('tpsl-rule-line-close-pct', {
              src: srcName,
              // Same inference as absolute mode: `ctx.long` already encodes the
              // favorable direction (always true on the premium axis, call for
              // cross-contract legs)
              op: isTp === ctx.long ? '≥' : '≤',
              /**
               * Decimals follow **what the user typed**, not `priceDp`: that
               * is the premium anchor's magnitude (4 decimals and up), while
               * cross-contract legs take USD prices like 82000, which would
               * print as "82,000.0000". In the same cell a premium leg typed as
               * 0.035 still prints 0.035.
               */
              price: exactSummaryPrice
                ? fmtPriceExact(rule.trigger)
                : fmtPrice(
                    rule.trigger,
                    String(10 ** -Math.min(priceDp, decimalsOf(rule.trigger))),
                  ),
              exec:
                rule.exec === 'limit' ? t('order-limit') : t('order-market'),
              qty: relQtyLabel,
            })
        : rule.pct === ''
          ? isTp
            ? t('tpsl-fixed-take-profit-enter-distance')
            : t('tpsl-fixed-stop-loss-enter-distance')
          : t('tpsl-src-dir-pct-exec-close-qty', {
              src: srcName,
              dir: relDir,
              pct: rule.pct,
              exec:
                rule.exec === 'limit' ? t('order-limit') : t('order-market'),
              qty: relQtyLabel,
            });
  const absSummary = fromEntry
    ? fromEntrySummary
    : isTrail
      ? rule.pct === ''
        ? isTp
          ? t('tpsl-trailing-take-profit-enter-activation-roe')
          : t('tpsl-trailing-stop-loss-enter-activation-roe')
        : anchored
          ? `${t('tpsl-track-after-act-roe-close-qty', {
              act: rule.pct,
              cb: rule.cb ? `${rule.cb}${rule.cbAbs ? ` ${quote}` : '%'}` : '—',
              ...absQtyArgs,
            })}${
              // The hard stop is this leg's most important line (the only
              // line guarding before activation), so it must be visible
              // collapsed too
              hardStopPx
                ? t('tpsl-hard-stop-price', {
                    price: fmtPrice(hardStopPx, String(10 ** -priceDp)),
                  })
                : ''
            }`
          : // A different-basis leg's activation ROE can't be computed (see
            // `anchored`); state only the leg's activation price
            t('tpsl-close-qty-base-cb-pullback-activates', {
              cb: rule.cb ? `${rule.cb}${rule.cbAbs ? ` ${quote}` : '%'}` : '—',
              ...absQtyArgs,
              src: srcName,
              act: activationPrice ?? '—',
            })
      : rule.trigger === ''
        ? isTp
          ? t('tpsl-fixed-take-profit-enter-trigger-price')
          : t('tpsl-fixed-stop-loss-enter-trigger-price')
        : t('tpsl-src-op-price-exec-close-qty', {
            src: srcName,
            // Use the leg's direction fact when available: inference holds only
            // for same-basis legs (see `triggerDirection`)
            op: triggerDirection
              ? triggerDirection === 'risesTo'
                ? '≥'
                : '≤'
              : isTp === ctx.long
                ? '≥'
                : '≤',
            price: exactSummaryPrice
              ? fmtPriceExact(rule.trigger)
              : fmtPrice(rule.trigger, String(10 ** -priceDp)),
            exec: rule.exec === 'limit' ? t('order-limit') : t('order-market'),
            ...absQtyArgs,
          });
  const summary = isRel ? relSummary : absSummary;
  const summaryFaint = isRel
    ? relByPrice
      ? rule.trigger === ''
      : rule.pct === ''
    : isTrail
      ? anchored && rule.pct === ''
      : rule.trigger === '';

  /**
   * Carrier badge. What "交易所在挂 / 平台监控" (Resting on exchange /
   * Platform monitored) each mean goes in the badge's hover note, not a
   * persistent footnote under the list (2026-10-16 user feedback: that
   * sentence is about a particular leg, and the farther from the leg, the
   * harder to match). Plan-order legs have nothing to add and remain just a
   * badge.
   */
  const carrierTip =
    carrier === 'exchange'
      ? t('tpsl-carrier-exchange-tip')
      : carrier === 'platform'
        ? t('tpsl-carrier-platform-tip')
        : undefined;
  const carrierBadge = carrier ? (
    <span
      className={cn(
        'shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px]',
        carrier === 'exchange'
          ? 'bg-up-muted text-up'
          : carrier === 'platform'
            ? 'bg-warning/15 text-warning'
            : 'bg-secondary text-muted-foreground',
        carrierTip && 'cursor-help',
      )}
    >
      {carrier === 'exchange'
        ? t('tpsl-exchange')
        : carrier === 'platform'
          ? t('perp-hoko-monitored')
          : t('order-trigger-order')}
    </span>
  ) : null;
  const carrierTag =
    carrierBadge && carrierTip ? (
      <Tooltip>
        <TooltipTrigger asChild>{carrierBadge}</TooltipTrigger>
        <TooltipContent className='max-w-64 leading-relaxed'>
          {carrierTip}
        </TooltipContent>
      </Tooltip>
    ) : (
      carrierBadge
    );

  return (
    <div className='overflow-hidden rounded-lg border border-border bg-secondary'>
      <div className='flex items-center gap-2 px-3 py-2.5'>
        <span className='w-3.5 shrink-0 font-mono text-[11px] text-faint'>
          {index}
        </span>
        <button
          type='button'
          onClick={onToggle}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] leading-snug',
            summaryFaint ? 'text-faint' : 'text-foreground',
          )}
        >
          <span className='shrink-0 text-[10px] text-faint'>
            {rule.open ? '▾' : '▸'}
          </span>
          <span className='min-w-0'>{summary}</span>
        </button>
        {carrierTag}
        {onRemove ? (
          <ActionHint text={t('tpsl-delete')}>
            <button
              type='button'
              aria-label={t('tpsl-delete')}
              disabled={locks.remove}
              onClick={onRemove}
              className='tap-area flex size-6 shrink-0 items-center justify-center rounded text-faint hover:bg-destructive/10 hover:text-destructive disabled:opacity-40'
            >
              <Trash2 className='size-3.5' />
            </button>
          </ActionHint>
        ) : null}
      </div>

      {rule.open ? (
        <div className='flex flex-col gap-2.5 border-border border-t p-3'>
          <div className='flex items-center justify-between gap-2.5'>
            <Chips
              value={rule.kind}
              locked={locks.kind || kinds.length < 2}
              options={kinds.map((k) => ({
                value: k,
                label:
                  k === 'fixed' ? t('tpsl-fixed-mode') : t('tpsl-trailing'),
              }))}
              onChange={(kind) =>
                onChange({
                  kind,
                  /**
                   * In relative mode both shapes' `pct` is a magnitude on the
                   * same axis (trigger magnitude for fixed, activation
                   * magnitude for trailing), so it can stay as is — that mode
                   * has no trigger price, and recomputing from it would only
                   * clear what the user entered.
                   *
                   * Absolute mode switching to trailing: the activation value
                   * is always ROE; switching back to fixed: `pct` is now the
                   * activation ROE, not the trigger price's basis value, and
                   * must be recomputed from the current trigger price, or the
                   * card would put "激活 60%" (Activate 60%) next to trigger
                   * price 8800 (second review round #7)
                   */
                  ...(isRel
                    ? {}
                    : kind === 'trailing'
                      ? {
                          basis: 'roi',
                          pct: pctFromTrigger(ctx, 'roi', rule.trigger),
                        }
                      : {
                          pct: pctFromTrigger(
                            ctx,
                            rule.basis,
                            rule.trigger,
                            basisQty(ctx, rule),
                          ),
                        }),
                })
              }
            />
            {/* The source cell carries an ⓘ (#295): two of the four option
                sources use a "corresponding perp" basis, not evident from the
                name. Name and description come from the same `labelOf` /
                `tipOf` dispatch; the three perp sources have no description,
                so no ⓘ */}
            <TriggerSourceSelect
              value={rule.src}
              disabled={locks.src}
              options={srcOptions.map((s) => ({
                value: s,
                label: labelOf({ source: s }),
                tip: tipOf({ source: s }),
              }))}
              onChange={(src) => onChange({ src })}
              ariaLabel={t('tpsl-trigger-price-source')}
              triggerClassName={INLINE_SELECT_CLS}
              contentAlign='start'
              itemClassName='text-[12px]'
            />
          </div>

          {isTrail ? (
            <div className='grid grid-cols-[1.2fr_1fr] gap-2'>
              {fromEntry ? (
                /* An SL tracking from entry (#698) has no activation
                   condition: this cell only states where tracking starts */
                <Field
                  label={t('tpsl-trails-from')}
                  value={t('positions-entry-price-short')}
                  locked
                  onChange={() => undefined}
                />
              ) : isRel ? (
                /* Relative-mode activation is a **% change**: option buyers
                   have no leverage, so ROE and % change are the same number,
                   named after what the user enters (magnitude always
                   positive, direction fixed as "favorable", so this cell
                   takes no minus sign) */
                <Field
                  label={t('tpsl-activation-distance')}
                  value={rule.pct}
                  placeholder='60'
                  suffix='%'
                  locked={locks.trigger}
                  onChange={(pct) => onChange({ pct })}
                />
              ) : anchored ? (
                <Field
                  label={t('tpsl-activation-roe')}
                  value={rule.pct}
                  placeholder='60'
                  suffix='%'
                  re={SIGNED_RE}
                  locked={locks.trigger}
                  onChange={(pct) => onChange({ pct })}
                />
              ) : (
                /* Different-basis leg: ROE can't be converted, so print the
                   leg's activation price truthfully (not editable; as with
                   same-basis legs, changing the activation condition means a
                   different leg) */
                <Field
                  label={t('tpsl-activation-price')}
                  value={activationPrice ?? ''}
                  locked
                  onChange={() => undefined}
                />
              )}
              {/* The absolute price-gap track's callback unit is quote
                  currency; the `< 100` check holds only for percentages (a
                  300 USDT pullback is valid; see callbackValid) */}
              <Field
                label={t('tpsl-callback-pullback')}
                value={rule.cb}
                placeholder={rule.cbAbs ? '300' : '5'}
                suffix={rule.cbAbs ? quote : '%'}
                locked={locks.cb}
                invalid={rule.cb !== '' && !callbackValid(rule)}
                onChange={(cb) => onChange({ cb })}
              />
              {showHardStop ? (
                <>
                  <Field
                    label={t('tpsl-hard-stop-roe')}
                    value={rule.hardStopPct ?? ''}
                    placeholder='-20'
                    suffix='%'
                    re={SIGNED_RE}
                    locked={locks.hardStop}
                    invalid={hardStopBad}
                    onChange={(hardStopPct) => onChange({ hardStopPct })}
                  />
                  {/*
                    Audit P-L4: a trailing stop guards nothing before
                    activation, and this cell is the fixed SL that "guards
                    here first". The note must be given in place: it looks
                    like just another optional parameter, yet it's the only
                    protection before activation.
                  */}
                  <div
                    className={cn(
                      'self-center text-[11px] leading-snug',
                      hardStopBad ? 'text-destructive' : 'text-faint',
                    )}
                  >
                    {hardStopBad
                      ? t('tpsl-already-past-current-price-placing-would')
                      : hardStopPx
                        ? t('tpsl-price-active-before-after-activation', {
                            price: fmtPrice(hardStopPx, String(10 ** -priceDp)),
                          })
                        : t('tpsl-optional-stop-also-holds-before-activation')}
                  </div>
                </>
              ) : null}
            </div>
          ) : isRel ? (
            /*
             * Two ways to fill the relative-mode cell (Issue #492), switched
             * by the dropdown in the label position:
             * - by % change: magnitude %. The trigger price can only be
             *   anchored by the server on each order's average fill price
             *   (see `RuleScale`); this form doesn't have that number;
             * - by price: an absolute price on the axis of this rule's
             *   trigger source (premium for premium legs, USD for underlying
             *   index legs), submitted as is (`tpslRule.triggerPrice`).
             * On switching, convert when possible (with an anchor: magnitude
             * ↔ price), otherwise clear the other side rather than leave a
             * stale value that doesn't match the current entry mode.
             */
            relByPrice ? (
              <Field
                label={t('positions-trigger-price')}
                lead={
                  <RelTriggerModeSelect
                    byPrice
                    locked={locks.trigger}
                    onChange={() =>
                      onChange({
                        byPrice: false,
                        pct: relPctOf(rule.trigger),
                        trigger: '',
                      })
                    }
                  />
                }
                value={rule.trigger}
                invalid={Boolean(sideErr)}
                locked={locks.trigger}
                re={priceRe(priceDp)}
                onChange={(trigger) =>
                  onChange({
                    trigger,
                    pct: relPctOf(trigger),
                    ...followLimit(trigger),
                  })
                }
              />
            ) : (
              <Field
                label={t('tpsl-trigger-distance')}
                lead={
                  <RelTriggerModeSelect
                    byPrice={false}
                    locked={locks.trigger}
                    onChange={() =>
                      onChange({
                        byPrice: true,
                        trigger: triggerFromPct(
                          ctx,
                          'change',
                          relSignedPct,
                          priceDp,
                        ),
                      })
                    }
                  />
                }
                value={rule.pct}
                /* Magnitude is always positive with direction set by TP/SL
                   (see `RuleScale`), so the `−` before an SL only makes it
                   read like the perp cell (signed ROE, SL defaults to `-`);
                   it can't be deleted and doesn't go into pct — entering
                   `-30` on this form counts as "没填完" (Incomplete) */
                prefix={rule.side === 'sl' ? '−' : undefined}
                placeholder='30'
                suffix='%'
                locked={locks.trigger}
                onChange={(pct) => onChange({ pct })}
              />
            )
          ) : (
            /* Different-basis legs have only the trigger price cell: basis
               values (% change/ROE/PnL) all convert from `ctx.entry`, and
               none of them hold for such legs (see `anchored`) */
            /*
              With limit, the right column used to have an extra ⓘ, needing a
              1fr/1.15fr split to avoid clipping "45.45"; that ⓘ was merged
              into the limit cell (Issue #449), so both execution modes share
              one column layout again.
            */
            <div
              className={cn(
                'grid gap-2',
                anchored ? 'grid-cols-[1.2fr_1fr]' : 'grid-cols-1',
              )}
            >
              <Field
                label={t('positions-trigger-price')}
                value={rule.trigger}
                invalid={Boolean(sideErr)}
                locked={locks.trigger}
                re={priceRe(priceDp)}
                onChange={(trigger) =>
                  onChange({
                    trigger,
                    pct: pctFromTrigger(
                      ctx,
                      rule.basis,
                      trigger,
                      basisQty(ctx, rule),
                    ),
                    ...followLimit(trigger),
                  })
                }
              />
              {anchored ? (
                <div
                  className={cn(
                    'flex h-9 min-w-0 items-center rounded-md border border-input bg-background focus-within:border-primary sm:h-10',
                    locks.trigger && 'opacity-70',
                  )}
                >
                  <InlineSelect
                    value={rule.basis}
                    locked={locks.basis}
                    options={(['roi', 'change', 'pnl'] as const).map((b) => ({
                      value: b,
                      label: BASIS_LABEL[b](),
                    }))}
                    onChange={(basis) => onChange(reBasis(ctx, rule, basis))}
                    className='ml-0.5 border-input border-r border-b-0 border-solid bg-transparent px-1 py-0 text-[11px] text-muted-foreground'
                  />
                  <SignedPctInput
                    value={rule.pct}
                    side={rule.side}
                    locked={locks.trigger}
                    onChange={(pct) => {
                      const trigger = triggerFromPct(
                        ctx,
                        rule.basis,
                        pct,
                        priceDp,
                        basisQty(ctx, rule),
                      );
                      onChange({ pct, trigger, ...followLimit(trigger) });
                    }}
                  />
                  {/*
                    There used to be an ⓘ here saying "this cell converts from
                    the trigger price, excluding the order price" (shown only
                    with limit). Its cause is **limit**, not the basis choice,
                    and on the ROE tail it read like a note about ROE (Issue
                    #449) — it's merged into the limit cell's ⓘ (see
                    `limitNote`).
                  */}
                  <span className='shrink-0 pr-2.5 text-[10.5px] text-faint'>
                    {rule.basis === 'pnl' ? quote : '%'}
                  </span>
                </div>
              ) : null}
            </div>
          )}

          {/*
            Column widths follow **how long the concession unit is**: `%` is
            one character, quote currency is 4 (USDT). With a 1.2fr/1fr split
            for both, the abs-track input gets squeezed to 5px by label and
            unit — observed unclickable ("click does nothing": measure first).
            So the abs track gives this row's weight to the right column; the
            percentage track stays as is, leaving the verified layout alone.
          */}
          <div
            className={cn(
              'grid gap-2',
              isAbs ? 'grid-cols-[0.85fr_1.15fr]' : 'grid-cols-[1.2fr_1fr]',
            )}
          >
            {/*
              The track selector is embedded in the same box as a prefix (same
              approach as the market/limit on the right): a separate chip group
              would overflow this row, and on small screens the two cells
              together would be wider than the whole card. Entry points without
              this feature keep the original labeled input, not a pixel moved.
            */}
            {qtyField ? (
              <div
                className={cn(
                  'flex h-9 min-w-0 items-center rounded-md border bg-background sm:h-10',
                  qtyOver
                    ? 'border-destructive'
                    : 'border-input focus-within:border-primary',
                  locks.qty && 'opacity-70',
                )}
              >
                <InlineSelect
                  value={qtyField.unit}
                  locked={locks.qty}
                  options={qtyField.units}
                  onChange={(u) => {
                    setQtyDraft(null);
                    setQtyNote(undefined);
                    qtyField.onUnit(u);
                  }}
                  className='ml-0.5 shrink-0 border-input border-r border-b-0 border-solid bg-transparent px-1 py-0 text-[11px] text-muted-foreground'
                />
                <input
                  inputMode={
                    qtyField.unit === 'contracts' ? 'numeric' : 'decimal'
                  }
                  aria-label={t('option-close-size')}
                  value={qtyDraft ?? qtyField.text(rule.qty)}
                  placeholder='—'
                  readOnly={locks.qty}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!qtyField.re.test(v)) return;
                    setQtyDraft(v);
                    setQtyNote(undefined);
                    // The ratio follows every keystroke (snapped), so a submit
                    // without blurring first still sends what's on screen
                    const snapped = qtyField.snap(v);
                    onChange(qtyPatch({ qty: snapped ? snapped.value : '' }));
                  }}
                  onBlur={() => {
                    if (qtyDraft === null) return;
                    const snapped = qtyField.snap(qtyDraft);
                    setQtyDraft(null);
                    setQtyNote(snapped?.note);
                  }}
                  // No unit after the number: the dropdown on the left already
                  // names it, and in English at phone width "contract(s)"
                  // twice left the input 12px wide
                  className='mr-2.5 ml-1.5 w-full min-w-0 bg-transparent text-right font-mono text-[13px] outline-none placeholder:text-faint'
                />
              </div>
            ) : qtyModes ? (
              <div
                className={cn(
                  'flex h-9 min-w-0 items-center rounded-md border bg-background sm:h-10',
                  qtyOver
                    ? 'border-destructive'
                    : 'border-input focus-within:border-primary',
                  locks.qty && 'opacity-70',
                )}
              >
                <InlineSelect
                  value={rule.qtyPct ? 'pct' : 'qty'}
                  locked={locks.qty}
                  options={[
                    { value: 'qty', label: t('tpsl-size') },
                    { value: 'pct', label: t('tpsl-percent') },
                  ]}
                  onChange={(m) =>
                    onChange(qtyPatch(switchQtyMode(ctx, rule, m === 'pct')))
                  }
                  className='ml-0.5 shrink-0 border-input border-r border-b-0 border-solid bg-transparent px-1 py-0 text-[11px] text-muted-foreground'
                />
                <input
                  inputMode='decimal'
                  aria-label={
                    rule.qtyPct
                      ? t('positions-share-close')
                      : t('option-close-size')
                  }
                  value={rule.qty}
                  placeholder='—'
                  readOnly={locks.qty}
                  onChange={(e) => {
                    if (!PRICE_RE.test(e.target.value)) return;
                    onChange(qtyPatch({ qty: e.target.value }));
                  }}
                  className='mx-1.5 w-full min-w-0 bg-transparent text-right font-mono text-[13px] outline-none placeholder:text-faint'
                />
                <span className='shrink-0 pr-2.5 text-[10.5px] text-faint'>
                  {rule.qtyPct ? '%' : base}
                </span>
              </div>
            ) : (
              <Field
                // Check qtyIsPct rather than just isRel: an absolute-mode draft
                // may already be on the percentage track with the selector not
                // shown (order panel "自定义…" (Custom…) with no quantity), which
                // would print "100 BTC" while storing 100% (Issue #449)
                label={
                  qtyIsPct ? t('positions-share-close') : t('option-close-size')
                }
                value={rule.qty}
                suffix={qtyIsPct ? '%' : base}
                locked={locks.qty}
                invalid={qtyOver}
                onChange={(qty) => onChange(qtyPatch({ qty }))}
              />
            )}
            {/*
              Market/limit used to be a separate chip group beside the
              "委托价" (Order price) text box, each taking its own space —
              together wider than this whole cell on small screens. Now a
              select embedded in the same box as a prefix: with market there's
              no order price to fill, so no empty input should take up space.
            */}
            <div
              className={cn(
                'flex h-9 min-w-0 items-center rounded-md border bg-background sm:h-10',
                rule.exec === 'limit' && (bound?.bad || offsetBad)
                  ? 'border-destructive'
                  : 'border-input focus-within:border-primary',
                (locks.exec || locks.limit) && 'opacity-70',
              )}
            >
              <InlineSelect
                value={rule.exec}
                locked={locks.exec || execs.length < 2}
                options={execs.map((e) => ({
                  value: e,
                  label: e === 'market' ? t('order-market') : t('order-limit'),
                }))}
                onChange={(exec) => onChange({ exec })}
                className='ml-0.5 border-input border-r border-b-0 border-solid bg-transparent px-1 py-0 text-[11px] text-muted-foreground'
              />
              <input
                inputMode='decimal'
                // Market has no order price to fill: clear the displayed
                // value, so a number typed during an earlier limit switch
                // doesn't sit in a disabled box looking like it's still in
                // effect
                value={rule.exec === 'market' ? '' : rule.limit}
                placeholder={
                  rule.exec === 'market'
                    ? t('tpsl-executes-market')
                    : isOffset
                      ? t('tpsl-max-slippage')
                      : // Empty order price = at the trigger price
                        // (`limitOrderPrice`, #1628)
                        t('tpsl-limit-at-trigger-price')
                }
                readOnly={rule.exec === 'market' || locks.limit}
                onChange={(e) => {
                  if (limitInputRe.test(e.target.value)) {
                    // The user set the limit: the next trigger move keeps
                    // this new distance (`limitFollowingTrigger`)
                    onChange({ limit: e.target.value, limitLink: undefined });
                  }
                }}
                className='mx-1.5 w-full min-w-0 bg-transparent text-right font-mono text-[13px] outline-none placeholder:text-faint'
              />
              {rule.exec === 'limit' && isOffset ? (
                <span className='shrink-0 pr-2.5 text-[10.5px] text-faint'>
                  {isAbs ? quote : '%'}
                </span>
              ) : null}
              {rule.exec === 'limit' && limitNote ? (
                <Hint
                  text={limitNote}
                  side='top'
                  className='mr-2 shrink-0 text-faint'
                >
                  <Info className='size-3.5' />
                </Hint>
              ) : null}
            </div>
          </div>

          {sideErr ? (
            <div className='text-[10.5px] text-destructive leading-relaxed'>
              {t('tpsl-leg-must-dir-ref-v1-would', {
                leg:
                  sideErr === 'tp'
                    ? t('perp-take-profit')
                    : t('perp-stop-loss'),
                dir:
                  (sideErr === 'tp') === ctx.long
                    ? t('tpsl-above')
                    : t('tpsl-below'),
                ref: refLabel ?? t('tpsl-current-price'),
                v1: fmtPrice(String(refPrice), String(10 ** -priceDp)),
              })}
            </div>
          ) : null}
          {offsetBad ? (
            <div className='text-[10.5px] text-destructive leading-relaxed'>
              {/* The two tracks' upper bounds differ, so the copy can't be
                  shared: pointing "回撤 300 USDT" (Pullback 300 USDT) at
                  "需小于 100%" (Must be under 100%) would teach the user to fix
                  the wrong thing */}
              {!isAbs
                ? t('tpsl-max-slippage-must-under-100')
                : absCeiling > 0
                  ? t('tpsl-max-slippage-must-between-0-v0-v1', {
                      v0: fmtN(absCeiling, priceDp),
                      v1: quote,
                    })
                  : t('tpsl-max-slippage-must-greater-than-0')}
            </div>
          ) : null}
          {bound?.wrongSide ? (
            <div className='text-[10.5px] text-destructive leading-relaxed'>
              {ctx.long
                ? t('tpsl-limit-must-lte-trigger-v0-may', { v0: rule.trigger })
                : t('tpsl-limit-must-gte-trigger-v0-may', { v0: rule.trigger })}
            </div>
          ) : bound?.bad ? (
            <div className='text-[10.5px] text-destructive leading-relaxed'>
              {ctx.long
                ? t('tpsl-limit-price-must-gte-v0-most', {
                    v0: fmtN(bound.bound, priceDp),
                  })
                : t('tpsl-limit-price-must-lte-v0-most', {
                    v0: fmtN(bound.bound, priceDp),
                  })}
            </div>
          ) : null}
          {qtyOver ? (
            <div className='text-[10.5px] text-warning leading-relaxed'>
              {qtyIsPct
                ? t('tpsl-share-close-cannot-exceed-100')
                : t('tpsl-exceeds-position-size')}
            </div>
          ) : null}
          {/* Why the typed close size changed on blur (capped / rounded /
              raised to the minimum), then any standing note from the caller */}
          {qtyField && qtyNote ? (
            <div className='text-[10.5px] text-warning leading-relaxed'>
              {qtyNote}
            </div>
          ) : null}
          {qtyField?.note?.(rule.qty) ? (
            <div className='text-[10.5px] text-faint leading-relaxed'>
              {qtyField.note(rule.qty)}
            </div>
          ) : null}
          {/*
            The percentage track is a coin size converted from the position
            snapshot **at this moment**, and that's what reaches the exchange
            (see `PositionRuleDraft.qtyPct`). Unless stated, "50%" looks like
            "close half of the position at the time of firing" — a different
            thing.
          */}
          {rule.qtyPct && qtyBase > 0 ? (
            <div className='text-[10.5px] text-faint leading-relaxed'>
              {/* Position size isn't repeated: the group header's "已分配 x / y
                  BTC" (Allocated x / y BTC) already shows it */}
              {t('tpsl-v0-base-converted-from-current-position', {
                v0: roundTo(qtyBase, 8),
                base,
              })}
            </div>
          ) : null}
          {!isTrail && rule.basis === 'pnl' && !(pnum(rule.qty) > 0) ? (
            <div className='text-[10.5px] text-faint leading-relaxed'>
              {t('tpsl-pnl-converted-against-whole-position', {
                v0: ctx.qty,
                base,
              })}
            </div>
          ) : null}

          <div
            className={cn(
              'text-[10.5px] leading-relaxed',
              !pnl
                ? 'text-faint'
                : pnl.pnl > 0
                  ? 'text-up'
                  : pnl.pnl < 0
                    ? 'text-down'
                    : 'text-muted-foreground',
            )}
          >
            {pnl
              ? t('tpsl-expected-pnl-pnl-quote-roi', {
                  pnl: fmtPnl ? fmtPnl(pnl.pnl) : fmtN(pnl.pnl, 2),
                  quote,
                  roi: fmtN(pnl.roi, 2),
                })
              : !anchored || hidePnl
                ? /*
                   * "No estimate" must state its reason, or it looks broken
                   * (see `anchored`). `hidePnl` also uses this sentence rather
                   * than hiding the whole line: for option cross-contract
                   * source legs both flags hold at once (`anchored=false` only
                   * happens on non-premium legs, and callers pass `hidePnl`
                   * for all non-premium legs); checking only `!anchored`,
                   * this sentence would never render, and anchored
                   * cross-contract legs would fall to "expected PnL appears
                   * here once quantity and price are filled" — a promise that
                   * never comes true.
                   */
                  t('tpsl-leg-triggers-src-different-basis-from', {
                    src: srcName,
                  })
                : isTrail
                  ? t('tpsl-trailing-rules-fill-best-price-when')
                  : /*
                     * Relative mode without an anchor (position bulk attach:
                     * N opening orders each with their own average fill price)
                     * makes no "fill it in and it appears" promise — it could
                     * never come true.
                     */
                    isRel && !(pctx.entry > 0)
                    ? t('tpsl-each-opening-order-has-own-average')
                    : isRel
                      ? t('tpsl-expected-pnl-appears-once-distance')
                      : t('tpsl-expected-pnl-appears-once-size')}
          </div>
          {/*
            Expected PnL on the concession track is an **estimate** and must
            say so: here the exit price is converted from the trigger price,
            while the executor's real base is the book price at the moment of
            firing (falling back to the trigger price only when premiumBasePx
            is missing). The two can differ considerably under thin liquidity
            or gaps, and users deciding whether to place based on this number
            need to know it isn't a promise. The absolute order price track
            doesn't need it — that price is exactly what gets placed, no
            estimate involved.
          */}
          {pnl && isLimitOffset ? (
            <div className='text-[10px] text-faint leading-relaxed'>
              {t('tpsl-estimated-from-trigger-price-actual-max-slippage')}
            </div>
          ) : null}
          {/* A total over several orders, each triggering at its own price
              (see `pnlCtx`): say so, or it reads as one leg at one price */}
          {pnl && pnlCtx ? (
            <div className='text-[10px] text-faint leading-relaxed'>
              {t('tpsl-pnl-summed-over-entry-orders')}
            </div>
          ) : null}
          {note}
          {Number.isFinite(trig) && carrier === 'exchange' ? (
            <Hint
              className='self-start text-[10px] text-faint'
              text={t('tpsl-leg-tagged-exchange-one-exchange-actually')}
            >
              {t('tpsl-native-amend')}
            </Hint>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
