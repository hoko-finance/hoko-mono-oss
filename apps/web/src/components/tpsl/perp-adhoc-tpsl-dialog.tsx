import type {
  ExchangeId,
  PerpTpslRule,
  PerpTriggerPriceType,
  TpslTemplate,
} from '@hoko/schemas';
import { displaySymbol, perpRuleTriggerSources } from '@hoko/schemas';
import { cn, Switch, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { useId, useState } from 'react';
import { DisabledHint } from '@/components/hint';
import {
  MODAL_FOOT,
  MODAL_HEAD,
  MODAL_SCROLL,
  ModalSheet,
} from '@/components/modal-sheet';
import { BackstopPreviewNote } from '@/components/tpsl/breakeven-backstop';
import { PositionTpslEditor } from '@/components/tpsl/position-tpsl-editor';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  type AdhocRulesError,
  type AdhocSeeds,
  adhocBackstopPlanned,
  adhocBreakevenBlocker,
  adhocLadderBlocker,
  adhocNewRuleInit,
  adhocRulesToDrafts,
  adhocSourceGroup,
  draftsToAdhocRules,
  rebaseAdhocDrafts,
} from '@/lib/perp-adhoc-rules';
import { fmtSize, parsePerpSymbol } from '@/lib/perp-format';
import {
  PERP_RULES_LOWER_REASON_TEXT,
  usePerpPriceGrid,
} from '@/lib/perp-orders';
import type { PositionCtx, PositionRuleDraft } from '@/lib/position-tpsl-rules';
import { fmtPrice } from '@/lib/price-format';
import { useCreatePerpAdhocTemplate } from '@/lib/tpsl-templates';

export const ADHOC_ERROR_TEXT: Record<AdhocRulesError, string> = {
  ...PERP_RULES_LOWER_REASON_TEXT,
  no_anchor: t('tpsl-no-price-anchor-yet-wait-moment'),
  incomplete: t('tpsl-incomplete'),
  wrong_side: t('tpsl-trigger-price-wrong-side'),
  mixed_sources: t('tpsl-fixed-tp-fixed-sl-trailing-each-share-one-trigger'),
  bad_ratio: t('tpsl-close-size-must-above-0-no'),
  sl_too_far: t('tpsl-stop-distance-must-under-100'),
  bad_offset: t('tpsl-max-slippage-must-between-0-100'),
  breakeven_no_take_profit: t('perp-breakeven-needs-take-profit'),
  breakeven_tp_closes_all: t('perp-breakeven-tp-closes-all'),
  breakeven_ladder_tp_not_fixed: t('tpsl-ladder-tp-not-fixed'),
  breakeven_ladder_too_few_rungs: t('tpsl-ladder-too-few-rungs'),
};

/**
 * What the panel remembers after "自定义…" (Custom…) is confirmed: the
 * created one-off strategy, and the rule list sent to create it (the source
 * of truth when the dialog reopens; see the lib/perp-adhoc-rules file
 * header). `drafts` only borrows its id / display basis / close-size track;
 * numbers are always reconverted from `rules` at the anchor of that moment.
 *
 * `rules` stores the copy that was sent rather than reading
 * `template.rules`: drafts and rules correspond by index, and when the
 * server reuses an old row with the same rules, the order it returns isn't
 * under this side's control.
 */
export interface PerpAdhocState {
  template: TpslTemplate;
  rules: PerpTpslRule[];
  triggerPriceType: PerpTriggerPriceType;
  /** Per-side types of the fixed rules (#1629) */
  tpTriggerPriceType?: PerpTriggerPriceType | undefined;
  slTriggerPriceType?: PerpTriggerPriceType | undefined;
  drafts: PositionRuleDraft[];
  breakeven: boolean;
  /** With `breakeven`: the ladder (#2232); absent = plain breakeven */
  ladder?: boolean | undefined;
}

/**
 * The perp order panel's "自定义…" (Custom…) (Issue #444): lays out TP/SL
 * rules for **this order**.
 *
 * It looks like the position / order "修改止盈止损" (Modify TP/SL) — the
 * same 4c cards — and every difference comes from "this order isn't placed
 * yet":
 *
 * - **The anchor is the preview price**: same basis as the server
 *   (`perpTpslPreviewAnchor`, #977) — a limit order outside the book uses
 *   its order price, a marketable limit order converges to the mark price,
 *   a market order uses the current price.
 *   On confirm it's converted to a % change and stored (see
 *   lib/perp-adhoc-rules), and the server converts back to a trigger price
 *   with its own anchor when placing — so a market order may differ
 *   slightly from what's seen here, as the footnote states.
 * - **The direction is the preview direction**: open long / open short
 *   share the screen, and when choosing rules it's unknown which will be
 *   clicked. What's stored is a magnitude "positive in the favorable
 *   direction", valid for both directions; switching direction is just
 *   another view — switch it in the dialog and the whole draft set is
 *   mirrored (`rebaseAdhocDrafts`), otherwise untouched rules would stay at
 *   the old price and end up on the wrong side.
 * - **Reopening rebuilds from rules** (Issue #464): stored magnitudes are
 *   converted into drafts using the current anchor and direction; untouched
 *   rules are handed back as is on confirm, not rewritten by the new
 *   anchor.
 * - **Quantity by ratio**: new rules default to the percentage track; ones
 *   entered in coin size are converted on confirm into a ratio of this
 *   order's quantity, so the ratio follows when the user later changes the
 *   quantity.
 * - **One trigger price source for the whole group**: the strategy level
 *   stores only one source; changing any rule's source changes the rest.
 * - **Breakeven is a checkbox outside the cards** (Issue #449): it isn't a
 *   price level and doesn't close, so 4c cards can't express it; in the
 *   rule list it's a `breakeven` rule, the same thing as the strategy
 *   form's "+ 保本" (+ Breakeven).
 *
 * Confirm = create a one-off strategy (`POST /templates/adhoc`; identical
 * rules reuse the same row), and hand the id back to the panel as the
 * selected strategy. If this step fails, stay in the dialog rather than
 * stuffing an unsaved "自定义" (Custom) back in.
 */
export function PerpAdhocTpslDialog({
  exchange,
  symbol,
  tick,
  anchor,
  anchorLabel,
  leverage,
  qty,
  side,
  sideToggle,
  initial,
  onConfirm,
  onClose,
}: {
  exchange: ExchangeId | undefined;
  symbol: string;
  tick: string | undefined;
  /** Preview anchor; 0 = not yet available */
  anchor: number;
  anchorLabel: string;
  leverage: number;
  /** This order's quantity (base coin, step-snapped); 0 = not filled yet */
  qty: number;
  side: 'buy' | 'sell';
  /**
   * The panel's existing open long / open short segmented control (shares
   * the same previewSide with the details Sheet)
   */
  sideToggle: ReactNode;
  /**
   * The one-off strategy last confirmed here: drafts are rebuilt from its
   * rules on reopen
   */
  initial: PerpAdhocState | undefined;
  onConfirm: (state: PerpAdhocState) => void;
  onClose: () => void;
}) {
  const { base, quote } = parsePerpSymbol(symbol);
  const { priceDp } = usePerpPriceGrid(exchange, symbol, tick);
  const create = useCreatePerpAdhocTemplate();
  const ctx: PositionCtx = {
    entry: anchor,
    lev: leverage > 0 ? leverage : 1,
    qty,
    long: side === 'buy',
  };
  /**
   * `base` = the ctx the drafts were converted with; undefined = no anchor
   * yet, not converted. Anchor jitter (a market order's last price) does
   * **not** trigger reconversion: absolute prices the user is entering must
   * not move with it, and untouched rules hand back their seeds as is on
   * confirm anyway, independent of the anchor.
   */
  const [draftState, setDraftState] = useState<{
    rules: PositionRuleDraft[];
    seeds: AdhocSeeds;
    base: PositionCtx | undefined;
  }>(() => ({ rules: [], seeds: {}, base: undefined }));
  const { rules, seeds } = draftState;
  // Adjust during render (React's recommended "derive state from props"
  // pattern, avoiding an extra render via effect)
  if (anchor > 0 && draftState.base === undefined) {
    const seeded = initial
      ? adhocRulesToDrafts(
          initial.rules,
          perpRuleTriggerSources(initial),
          ctx,
          priceDp,
          initial.drafts,
        )
      : { drafts: [], seeds: {} };
    setDraftState({ rules: seeded.drafts, seeds: seeded.seeds, base: ctx });
  } else if (
    anchor > 0 &&
    draftState.base !== undefined &&
    (draftState.base.long !== ctx.long || draftState.base.lev !== ctx.lev)
  ) {
    const next = rebaseAdhocDrafts(
      rules,
      seeds,
      { ...draftState.base, entry: anchor, qty },
      ctx,
      priceDp,
    );
    setDraftState({ rules: next.drafts, seeds: next.seeds, base: ctx });
  }
  const setRules = (next: PositionRuleDraft[]) =>
    setDraftState((s) => ({ ...s, rules: next }));
  /**
   * Ticked, but a later edit broke the conditions (a TP tier was deleted):
   * don't quietly untick — that would give up protection on the user's
   * behalf. Keep it ticked, state the reason on the confirm button, and let
   * the user decide whether to add rules or untick.
   */
  const [breakeven, setBreakeven] = useState(initial?.breakeven ?? false);
  const breakevenBlocker = adhocBreakevenBlocker(rules, ctx);
  // The ladder (#2232): kept on like breakeven when a later edit breaks it,
  // with the reason on the confirm button
  const [ladder, setLadder] = useState(initial?.ladder ?? false);
  const ladderBlocker = adhocLadderBlocker(rules, ctx);

  /**
   * Source linked across the group (`adhocSourceGroup`: fixed TP, fixed SL,
   * trailing; #1629): whichever rule's source changed, its new source is
   * spread to the rules of the same group. Look only at "the one that
   * changed" rather than taking the majority — what the user just picked is
   * their current intent.
   */
  const onChange = (next: PositionRuleDraft[]) => {
    const changed = next.find((r) => {
      const prev = rules.find((p) => p.id === r.id);
      return prev !== undefined && prev.src !== r.src;
    });
    const group = changed ? adhocSourceGroup(changed) : undefined;
    setRules(
      changed
        ? next.map((r) =>
            adhocSourceGroup(r) === group ? { ...r, src: changed.src } : r,
          )
        : next,
    );
  };

  const result = draftsToAdhocRules(rules, ctx, breakeven, seeds, ladder);
  /**
   * ROE is converted to a % change at the **current** leverage and stored
   * (trailing rules' activation value is always ROE). If leverage is later
   * changed on the panel, the stored % change stays and the corresponding
   * ROE changes — the strategy isn't invalidated (that would quietly drop
   * the protection the user just set up); the basis is just stated clearly.
   */
  const roiFrozen = rules.some(
    (r) => r.kind === 'trailing' || r.basis === 'roi',
  );
  const problem =
    rules.length === 0
      ? t('tpsl-add-least-one-take-profit-stop')
      : result.ok
        ? undefined
        : ADHOC_ERROR_TEXT[result.reason];
  const canSubmit = result.ok && !create.isPending;

  const submit = () => {
    if (!result.ok || create.isPending) return;
    create.mutate(
      {
        rules: result.rules,
        triggerPriceType: result.triggerPriceType,
        ...(result.tpTriggerPriceType
          ? { tpTriggerPriceType: result.tpTriggerPriceType }
          : {}),
        ...(result.slTriggerPriceType
          ? { slTriggerPriceType: result.slTriggerPriceType }
          : {}),
      },
      {
        onSuccess: (tpl) =>
          onConfirm({
            template: tpl,
            rules: result.rules,
            triggerPriceType: result.triggerPriceType,
            tpTriggerPriceType: result.tpTriggerPriceType,
            slTriggerPriceType: result.slTriggerPriceType,
            drafts: rules.map((r) => ({ ...r, open: false })),
            breakeven,
            ...(breakeven && ladder ? { ladder: true } : {}),
          }),
      },
    );
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!create.isPending}
      className='md:w-125'
    >
      <div className={MODAL_HEAD}>
        <div className='mb-1 font-bold text-base'>{t('tpsl-custom-tp-sl')}</div>
        <div className='mb-3 text-[12px] text-muted-foreground'>
          {t('tpsl-applies-order-only-not-saved-strategy')}
        </div>
        <div className='mb-3 flex flex-col gap-1.5'>
          <div className='flex items-center justify-between gap-3'>
            <span className='font-semibold text-[13px]'>
              {displaySymbol(symbol)}
              {leverage > 0 ? ` · ${leverage}x` : ''}
            </span>
            <span className='w-28'>{sideToggle}</span>
          </div>
          {(
            [
              [anchorLabel, anchor > 0 ? fmtPrice(anchor, tick) : '—'],
              [
                t('perp-order-size-col'),
                qty > 0 ? `${fmtSize(String(qty))} ${base}` : '—',
              ],
            ] as const
          ).map(([k, v]) => (
            <div key={k} className='flex items-baseline justify-between gap-3'>
              <span className='text-[11.5px] text-muted-foreground'>{k}</span>
              <span className='font-mono text-[11.5px]'>{v}</span>
            </div>
          ))}
        </div>
      </div>
      <div className={MODAL_SCROLL}>
        {anchor > 0 ? (
          <PositionTpslEditor
            rules={rules}
            ctx={ctx}
            base={base}
            quote={quote}
            priceDp={priceDp}
            refPrice={anchor}
            refLabel={anchorLabel}
            // The carrier is decided by the whole group's shape (single-tier
            // native attached / staged or trailing via platform); per-rule
            // labels would mislead here: adding one rule may switch another's
            // carrier
            carrierOf={() => undefined}
            // Same-side total > 100% is first come first served (#695)
            overAllocation='firstCome'
            limitMode='offsetPct'
            // Always on: new rules default to the percentage track, and
            // turning the selector off would print "100" as "100 BTC". With no
            // quantity filled, the coin-size track can't convert to a ratio;
            // bad_ratio blocks that
            allowQtyPct
            // Stored as a perp rule list: SL-side trailing tracks from entry
            // (#698), with no activation condition
            slTrailsFromEntry
            newRuleInit={adhocNewRuleInit(rules)}
            onChange={onChange}
            // The footnote moved after the breakeven checkbox: it describes
            // "how the whole group is stored", and breakeven is in the group
            footnote={false}
          />
        ) : (
          <div className='rounded-md border border-input p-3 text-[11px] text-faint leading-relaxed'>
            {ADHOC_ERROR_TEXT.no_anchor}
          </div>
        )}
        {anchor > 0 ? (
          <div className='mt-4 flex flex-col gap-1'>
            <AdhocBreakevenToggle
              checked={breakeven}
              blocker={breakevenBlocker}
              onChange={setBreakeven}
            />
            {breakeven && !breakevenBlocker ? (
              <AdhocLadderToggle
                checked={ladder}
                blocker={ladderBlocker}
                onChange={setLadder}
              />
            ) : null}
            {/* #1488: stops under 100% get a backstop for the rest */}
            {!breakevenBlocker &&
            adhocBackstopPlanned(rules, ctx, breakeven) ? (
              <BackstopPreviewNote
                className='pl-5.5'
                noStop={!rules.some((r) => r.side === 'sl')}
              />
            ) : null}
            <div className='mt-3 text-[10.5px] text-faint leading-relaxed'>
              {tNodes('tpsl-confirm-triggers-saved-change-from-v0', {
                v0: <b>{anchorLabel}</b>,
                v1: fmtPrice(anchor, tick),
              })}
            </div>
            {roiFrozen ? (
              <div className='text-[10.5px] text-faint leading-relaxed'>
                {t('tpsl-roi-values-including-trailing-activation-converted', {
                  lev: ctx.lev,
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className={MODAL_FOOT}>
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={create.isPending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-cancel')}
          </button>
          <DisabledHint
            text={create.isPending ? undefined : problem}
            className='flex-1'
          >
            <button
              type='button'
              onClick={submit}
              disabled={!canSubmit}
              className='w-full rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
            >
              {create.isPending
                ? t('tpsl-saving')
                : (problem ?? t('tpsl-confirm'))}
            </button>
          </DisabledHint>
        </div>
        {create.isError ? (
          <div className='mt-2 text-[10.5px] text-destructive leading-relaxed'>
            {create.error.message}
          </div>
        ) : null}
      </div>
    </ModalSheet>
  );
}

/**
 * The breakeven ladder switch (#2232) under the breakeven box: each later TP
 * moves the stop to the previous one. Greyed with the reason inline (touch
 * has no hover) when the rules can't climb; a switch already on stays on,
 * and the confirm button carries the reason.
 */
function AdhocLadderToggle({
  checked,
  blocker,
  onChange,
}: {
  checked: boolean;
  blocker: ReturnType<typeof adhocLadderBlocker>;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className='flex flex-col gap-0.5 pl-5.5'>
      <div className='flex items-center gap-2 text-xs'>
        <Switch
          id={id}
          checked={checked}
          disabled={!checked && blocker !== undefined}
          onCheckedChange={onChange}
        />
        <label
          htmlFor={id}
          className={cn(
            blocker && !checked
              ? 'cursor-not-allowed text-faint'
              : 'cursor-pointer',
          )}
        >
          {t('tpsl-ladder-switch')}
        </label>
        <Tooltip>
          <TooltipTrigger asChild>
            <Info
              className='size-3.5 text-faint'
              aria-label={t('tpsl-ladder-tip')}
            />
          </TooltipTrigger>
          <TooltipContent className='max-w-64 leading-relaxed'>
            {t('tpsl-ladder-tip')}
          </TooltipContent>
        </Tooltip>
      </div>
      {blocker ? (
        <span
          className={cn(
            'text-[10.5px] leading-relaxed',
            checked ? 'text-warning' : 'text-faint',
          )}
        >
          {ADHOC_ERROR_TEXT[blocker]}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The "保本" (Breakeven) checkbox (Issue #449): shared by the order panel's
 * "自定义…" (Custom…) and the position's "自定义规则" (Custom rules) (#715).
 * Breakeven isn't a price level and doesn't close, so 4c cards can't
 * express it; hence a checkbox outside the cards.
 *
 * Ticked, but a later edit broke the conditions (a TP tier was deleted):
 * don't quietly untick — that would give up protection on the user's
 * behalf. Keep it ticked, state the reason on the confirm button, and let
 * the user decide whether to add rules or untick.
 */
export function AdhocBreakevenToggle({
  checked,
  blocker,
  disabled = false,
  onChange,
}: {
  checked: boolean;
  blocker: ReturnType<typeof adhocBreakevenBlocker>;
  /**
   * The whole rule group is locked (after a lot was placed via the
   * position's "自定义规则" (Custom rules)): can't be ticked or unticked
   */
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  // The reason it can't be ticked and the breakeven price basis both go into
  // a tooltip on hovering this line (a tap pops it on touch too; see
  // @hoko/ui's tooltip), no longer a persistent gray line. The label itself
  // is the trigger: clicking the text still toggles the checkbox, with no
  // separate ⓘ competing for the click.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <label
          className={cn(
            'flex pointer-coarse:min-h-9 w-fit items-center gap-2 py-0.5 text-xs',
            disabled || (blocker && !checked)
              ? 'cursor-not-allowed text-faint'
              : 'cursor-pointer',
          )}
        >
          <input
            type='checkbox'
            checked={checked}
            // A ticked box can always be unticked; an unticked one can't be
            // ticked when conditions aren't met
            disabled={disabled || (!checked && blocker !== undefined)}
            onChange={(e) => onChange(e.target.checked)}
            className='size-3.5 accent-primary'
          />
          {t('tpsl-after-first-take-profit-fills-move-stop')}
        </label>
      </TooltipTrigger>
      <TooltipContent className='max-w-64 leading-relaxed'>
        <span className='flex flex-col gap-1'>
          {blocker ? <span>{ADHOC_ERROR_TEXT[blocker]}</span> : null}
          {/* Basis shares its source with the engine's perpBreakevenFeePct
              (#697): actual entry-side fee rate + the account's taker fee
              rate, falling back to PERP_BREAKEVEN_FEE_BUFFER_PCT when
              unreadable; changing that side means changing this sentence */}
          <span>{t('tpsl-break-even-price-entry-price-adjusted')}</span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
