import {
  type ExchangeId,
  isPremiumAxisSource,
  OPTION_LIMIT_OFFSET_PREFILL,
  type OptionUnderlying,
  PERP_RULES_MAX_STAGES,
  type TpslRulesUpsert,
} from '@hoko/schemas';
import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PositionTpslEditor } from '@/components/tpsl/position-tpsl-editor';
import { useOptionCloseQtyField } from '@/hooks/use-option-close-qty-field';
import { useLiveOptionMark } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { backstopPlanned, stopUncoveredText } from '@/lib/breakeven-backstop';
import { BREAKEVEN_BLOCKER_TEXT } from '@/lib/breakeven-blocker-text';
import { snapCloseQty } from '@/lib/option-close-qty';
import {
  crossTriggerPrice,
  draftsBreakevenBlocker,
  draftsFromUpsert,
  draftsToRuleList,
  optionNewRuleInit,
  premiumSideRef,
  unnameableSource,
} from '@/lib/option-custom-rules';
import { decStr, fmtPnlNum, parseOptionSymbol } from '@/lib/option-format';
import { useOptionRefPrices } from '@/lib/option-ref-prices';
import { OPTION_RULES_LOWER_REASON_TEXT } from '@/lib/option-rule-gate';
import {
  callbackValid,
  type PositionCtx,
  type PositionRuleDraft,
  pnum,
  type RuleSource,
  ruleComplete,
  triggerSideError,
} from '@/lib/position-tpsl-rules';
import { sideCover, sideUncovered } from '@/lib/tpsl-rule-cover';
import { LIMIT_EXEC_TTL_NOTE } from '@/lib/tpsl-templates';
import {
  optionSourceLabel,
  tpslTriggerSources,
} from '@/lib/trigger-source-labels';

/**
 * Option "自定义" (Custom) TP/SL form, used at order entry
 * (`OptionAdhocTpslDialog`, the order panel's "自定义…" (Custom…)). It was
 * also the custom tier of the per-order attach and rebind dialogs until
 * #1492 stage 7 retired them (option TP/SL after the fill is edited per
 * position).
 *
 * It looks like the perp side's "自定义规则" (Custom rules) — the same 4c
 * cards (`PositionTpslEditor`); previously this form was the old
 * two-sentence one (Issue #325). Units use the card's
 * `scale='relative'`: enter **magnitude % + ratio %**; the trigger price can
 * only be anchored by the server on each opening order's own average fill
 * price.
 *
 * Trigger price source is one of four (Discussion #260 / #294), **chosen
 * per rule** (Issue #267; see `lib/option-custom-rules`): the premium axis
 * (anchored on the order's average fill price), underlying index price /
 * underlying last price (anchored on that source's price at submit,
 * fetched by the server's `fetchRefPrices`). For cross-contract sources
 * the "favorable direction" depends on call/put; this form takes only the
 * magnitude, not the direction — but prints the converted **absolute
 * trigger price under that rule** (Issue #270 item 2; see
 * `crossTriggerPrice`).
 *
 * Shape follows **the same criteria as the template form** (Issue #326):
 * several fixed on one side = staged, at most one trailing per side, no
 * mixing of the two, all computed by `optionRulesGate` (the schema's
 * verdict itself), not rewritten here. Breakeven is a rule in the payload
 * rather than a third kind of card, so it's a toggle — its three
 * preconditions map one-to-one to the schema's checks and are stated in
 * place, rather than waiting for a 422 on submit.
 *
 * Custom rules **don't insert a template row**: after a successful
 * attach/rebind the order's attribution columns are cleared, and the
 * current state lives in `orders.tpsl.currentTemplate='custom'` +
 * `currentRules`.
 */
export function OptionCustomRulesForm({
  initial,
  onChange,
  exchange,
  symbol,
  anchor,
  bulk,
}: {
  initial?: TpslRulesUpsert;
  onChange: (rules: TpslRulesUpsert | undefined) => void;
  /**
   * Reference prices for cross-contract legs are fetched per exchange (GET
   * /options/ref-prices, same path as the server's leg anchoring)
   */
  exchange: ExchangeId;
  /**
   * Contract code: both the underlying (for reference prices) and call/put
   * (for the favorable direction) are parsed from it
   */
  symbol: string;
  /**
   * This order's premium anchor and fill size. **Only single-order entry
   * points can provide it** (attaching to one order, rebinding one order's
   * strategy); in the position bulk-attach entry point N opening orders each
   * have their own average fill price, so no single anchor exists — the
   * card then doesn't print the premium leg's trigger price and expected
   * PnL, stating the reason truthfully rather than substituting the
   * position average (that would place the line at the wrong level; see 4c
   * review #2).
   */
  anchor?:
    | {
        entry: string;
        qty: string;
        /**
         * Has fills: legs go active on storing, so absolute premium triggers
         * are judged against the live mark (premiumSideRef)
         */
        filled?: boolean | undefined;
      }
    | undefined;
  /**
   * Position-wide attach only: the opening orders the rules will be placed
   * on (filled size in base + that order's premium anchor). There's still
   * no single anchor — trigger prices stay unprinted — but the fills give
   * the close-size units a base to convert against, and fills × anchors
   * give an exact expected-PnL total for % moves (see the card's `pnlCtx`).
   */
  bulk?: { orders: { qty: string; entry?: string | undefined }[] } | undefined;
}) {
  // Lazy init: the prefill is read only once at mount (later changes to
  // `initial` aren't refilled — the user may already have edited the form)
  const [seed] = useState(() => draftsFromUpsert(initial));
  const [rules, setRules] = useState<PositionRuleDraft[]>(seed.rules);
  const [breakeven, setBreakeven] = useState(seed.breakevenAfterTp);

  const s = parseOptionSymbol(symbol);
  /**
   * Reference prices for cross-contract legs: fetched only when **some rule
   * actually uses a non-premium source** (10s polling; unavailable keys are
   * absent). Premium legs don't need it — their anchor is this order's
   * average fill price, which doesn't change over time.
   */
  const usesCross = rules.some((r) => !isPremiumAxisSource(r.src));
  const refPricesQ = useOptionRefPrices(
    exchange,
    s.asset as OptionUnderlying,
    usesCross,
  );
  const liveRefOf = (src: RuleSource): number | undefined =>
    src === 'underlying'
      ? refPricesQ.data?.underlying
      : src === 'perp'
        ? refPricesQ.data?.perp
        : src === 'perp_mark'
          ? refPricesQ.data?.perp_mark
          : undefined;

  const anchorEntry = anchor ? Number(anchor.entry) : 0;
  const anchorQty = anchor ? Number(anchor.qty) : 0;

  /**
   * Close size in 张 / coin / % (see `useOptionCloseQtyField`). This form
   * stores a ratio %: the server anchors each leg per opening order.
   */
  const orderQtys = useMemo(
    () =>
      bulk
        ? bulk.orders.map((o) => Number(o.qty))
        : anchorQty > 0
          ? [anchorQty]
          : [],
    [bulk, anchorQty],
  );
  const closeQty = useOptionCloseQtyField({
    exchange,
    symbol,
    orders: orderQtys,
    store: 'pct',
  });
  const basis = closeQty.basis;

  /**
   * Expected PnL for the position-wide attach: the fill-weighted average
   * anchor over all the orders (only when every order has one). For a % move
   * Σ anchorᵢ·qtyᵢ·move equals avg·Σqtyᵢ·move exactly; see the card's
   * `pnlCtx`.
   */
  const bulkPnlCtx = useMemo((): PositionCtx | undefined => {
    if (!bulk?.orders.length) return undefined;
    let qty = 0;
    let notional = 0;
    for (const o of bulk.orders) {
      const q = Number(o.qty);
      const e = Number(o.entry);
      if (!(q > 0) || !(e > 0)) return undefined;
      qty += q;
      notional += q * e;
    }
    return qty > 0
      ? { entry: notional / qty, lev: 1, qty, long: true }
      : undefined;
  }, [bulk]);
  /**
   * Per-rule ctx: premium legs anchor on this order's average fill price
   * (the buyer is always long); cross-contract legs anchor on that source's
   * live reference price, with the favorable direction following the
   * contract (call up, put down, hence `long = !isPut`). Entry points
   * without an anchor give 0 for both — the card's conversion then falls
   * back to "don't print" by itself.
   */
  const ctxOf = (r: PositionRuleDraft): PositionCtx =>
    isPremiumAxisSource(r.src)
      ? { entry: anchorEntry, lev: 1, qty: anchorQty, long: true }
      : {
          entry: liveRefOf(r.src) ?? 0,
          lev: 1,
          qty: anchorQty,
          long: !s.isPut,
        };
  /**
   * Reference price for judging "fires immediately once placed" (only used
   * by rules entered "按价格" (By price), Issue #492): for premium legs it's
   * this order's average fill price (absent in the position bulk entry
   * point → not judged; the server judges per order); for cross-contract
   * legs it's that source's live reference price. Not needed in magnitude
   * mode: magnitudes are always positive, with direction fixed by TP/SL.
   */
  const hasFills = anchor?.filled === true;
  const liveMark = useLiveOptionMark(exchange, symbol, hasFills);
  const refPriceOf = (r: PositionRuleDraft): number | undefined =>
    isPremiumAxisSource(r.src)
      ? premiumSideRef(r.src, anchorEntry, hasFills, liveMark)
      : liveRefOf(r.src);

  /**
   * Premium decimals: by the anchor's magnitude (option ticks are tiered;
   * there's no single tick here)
   */
  const priceDp = anchor
    ? Math.max(4, (anchor.entry.split('.')[1] ?? '').length)
    : 4;

  /**
   * Whether submit is possible right now, and if not, why. Three stages;
   * missing any one would let through a combination the server 422s (or
   * conversely gray out a valid one):
   *
   * 1. **Complete?**: completeness is judged in relative mode (magnitude,
   *    not trigger price), and the concession by `offsetPct` (option
   *    protection is all platform-monitored legs, where that cell is a
   *    concession magnitude) — either basis diverging from the card's cell
   *    means false blocks.
   * 2. **Can it be placed?**: several on one side → staged, one trailing per
   *    side, no mixing… all computed by `optionRulesGate` (the schema's
   *    criterion itself), not rewritten here.
   * 3. **Does breakeven hold?**: the repo's single definition
   *    (`draftsBreakevenBlocker` → schemas' `perpRulesBreakevenBlocker`,
   *    #1480): an SL, and TPs totalling < 100% or ≥ 2 of them. It used to be
   *    re-derived here as "TP lowers to `staged`", which agrees but was a
   *    second copy with its own wording.
   */
  const evaluate = (
    rs: PositionRuleDraft[],
    be: boolean,
  ): { rules?: TpslRulesUpsert; problem?: string } => {
    if (!rs.length) return {};
    // SL-side trailing tracks from entry (#734): the card has no activation
    // cell, so don't judge "incomplete" from an empty activation value
    const complete = (r: PositionRuleDraft) =>
      r.kind === 'trailing' && r.side === 'sl'
        ? pnum(r.qty) > 0 && callbackValid(r)
        : ruleComplete(r, 'offsetPct', 'relative');
    if (!rs.every(complete)) {
      return { problem: t('tpsl-incomplete') };
    }
    /**
     * Rules entered by price must have their direction checked (Issue #492):
     * a TP price must be on the favorable side, an SL price on the adverse
     * side; reversed, the server skips the whole leg as
     * `trigger_price_crossed` — that's "the ack after confirm says it wasn't
     * placed", so say it upfront where possible. Undecidable cases (premium
     * leg without anchor, cross-contract reference price unavailable) pass,
     * left to the server to judge per order.
     */
    if (
      rs.some(
        (r) =>
          r.byPrice &&
          r.kind === 'fixed' &&
          triggerSideError(ctxOf(r), r, refPriceOf(r)) !== undefined,
      )
    ) {
      return { problem: t('tpsl-trigger-price-wrong-side') };
    }
    // Rules whose source can't be expressed reject the whole submit rather
    // than falling back to a default source (that'd be a silent source
    // switch; see unnameableSource)
    if (rs.some(unnameableSource)) {
      return {
        problem: t('tpsl-rule-uses-trigger-price-source-page'),
      };
    }
    const submitted = draftsToRuleList(rs, be);
    if (!submitted) return {};
    if (!submitted.ok) {
      return {
        problem: sideNote(
          submitted.side,
          OPTION_RULES_LOWER_REASON_TEXT[submitted.reason],
        ),
      };
    }
    /**
     * "Some position must remain after the first TP" lives in the schema's
     * option-list check (a 422 only on submit); the gate doesn't check it.
     * Judged by the shared definition, after the gate passed (see
     * `draftsBreakevenBlocker`).
     */
    const blocker = be ? draftsBreakevenBlocker(rs) : null;
    if (blocker) return { problem: BREAKEVEN_BLOCKER_TEXT[blocker] };
    return { rules: submitted.rules };
  };

  const evaluated = evaluate(rules, breakeven);
  /**
   * **Newly added** rules default to taking the side's remaining ratio:
   * under the list model the ratio is no longer always 100, and most often
   * it's "add just one, closing the rest"; leaving it empty makes the user
   * compute 100 − allocated, and a miscalculation is a server rejection.
   *
   * The criterion is **whether this rule appeared just now** (by id), not
   * "whether the ratio is empty": the latter would refill the number the
   * moment the user clears the cell to retype, making that cell uneditable.
   */
  const withDefaultRatio = (next: PositionRuleDraft[]) => {
    const known = new Set(rules.map((r) => r.id));
    return next.map((r, i) => {
      if (known.has(r.id) || r.qty !== '') return r;
      const used = next
        .filter((x, j) => x.side === r.side && j !== i)
        .reduce((a, x) => a + (Number(x.qty) || 0), 0);
      const left = Math.max(0, 100 - used);
      if (!(left > 0)) return r;
      // On the lot grid when there is one, so a fresh card never shows a
      // ratio the engine would round anyway (1 contract held: the remainder
      // is all or nothing)
      const snapped = basis
        ? snapCloseQty(basis, 'pct', String(left))
        : undefined;
      return { ...r, qty: snapped ? snapped.pct : decStr(left, 2) };
    });
  };
  const emit = (next: PositionRuleDraft[], be = breakeven) => {
    const filled = withDefaultRatio(next);
    setRules(filled);
    setBreakeven(be);
    onChange(evaluate(filled, be).rules);
  };

  /**
   * With a prefill, **call back once on mount**: the caller uses
   * `onChange`'s output to decide whether the submit button is enabled;
   * without the call the form visibly holds the current parameters yet the
   * button is gray, and the user must change a character and change it back
   * to make it clickable.
   */
  const emitted = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: prefill emitted once on mount
  useEffect(() => {
    if (emitted.current || !initial) return;
    emitted.current = true;
    onChange(evaluated.rules);
  }, []);

  /**
   * Why the breakeven toggle can't be clicked right now (undefined =
   * clickable). The preconditions map to the schema's option-list check: the
   * shared one (`draftsBreakevenBlocker`, same sentence as the strategy
   * form) plus the option-only "SL on the premium axis"; stating them in
   * place beats making the user click and then read red text.
   */
  const breakevenBlocked = ((): string | undefined => {
    const blocker = draftsBreakevenBlocker(rules);
    if (blocker) return BREAKEVEN_BLOCKER_TEXT[blocker];
    const sl = rules.filter((r) => r.side === 'sl');
    if (!sl.every((r) => isPremiumAxisSource(r.src))) {
      return OPTION_RULES_LOWER_REASON_TEXT.breakeven_requires_premium;
    }
    return undefined;
  })();

  /*
   * The near-expiry premium decay warning (premiumDecayWarning) no longer
   * appears in this form: a whole persistent paragraph under the rule cards
   * was too heavy; at order time the pro version instead pops it once by
   * contract expiry right after "选完行权价" (strike selected) (options-pro's
   * decayAlert); live legs are flagged by the near-expiry badge on
   * position/order rows (premiumDecayInForceNotice).
   */
  const usesLimit = rules.some((r) => r.exec === 'limit');

  /**
   * The situation of a side whose total is < 100%. The ratio is **fillable
   * for the first time** (previously locked to closing the whole position),
   * and the schema's verdict takes under-full sides (#255) — an SL at 40% is
   * **allowed**, leaving the remaining 60% without an SL line. The group
   * header's progress bar only says "40 / 100 %" without saying what it
   * means, so the template form's two sentences are reused as is (computed
   * by the same `lib/tpsl-rule-cover`; the SL one is a risk disclosure in
   * the warning color; see Discussion #255).
   */
  const coverRules = rules.map((r) => ({
    side: r.side,
    kind: r.kind,
    ratio: r.qty,
  }));
  const uncoveredOf = (side: 'tp' | 'sl') => ({
    left: sideUncovered(coverRules, side),
    cover: sideCover(coverRules, side),
  });
  const tpLeft = uncoveredOf('tp');
  const slLeft = uncoveredOf('sl');

  /**
   * The line under a cross-contract rule: reference price + the absolute
   * trigger price converted from it (Issue #270 item 2). If the reference
   * price is unavailable, say "参照价暂不可用" (Reference price unavailable)
   * truthfully, **never invent a number**; a converted value ≤ 0 gets its
   * own sentence — the server would skip that leg and the protection
   * wouldn't be placed, so the user must see it right away.
   *
   * Not shown for premium rules: their card computes the trigger price from
   * the anchor itself (when there is one), and without an anchor even the
   * expected PnL line already states the reason; saying it again would be
   * repetition.
   */
  const crossNote = (r: PositionRuleDraft) => {
    // Axis check (not price-track check): premium_last's anchor is also this
    // order's average fill price; checking `=== 'premium'` would print a
    // "参照价暂不可用" (Reference price unavailable) line for it
    if (isPremiumAxisSource(r.src)) {
      /**
       * Entered by premium **price** without an anchor (position bulk
       * attach): this cell's direction can't be judged here — each opening
       * order has its own average fill price, the server judges per order,
       * and an order crossing the line won't be placed. Must say so,
       * otherwise "部分腿未生效" (Some legs not in effect) in the ack comes
       * out of nowhere.
       */
      if (r.byPrice && r.kind === 'fixed' && !(anchorEntry > 0)) {
        return (
          <div className='text-[10.5px] text-faint'>
            {t('tpsl-when-entered-premium-price-each-opening')}
          </div>
        );
      }
      return null;
    }
    const ref = liveRefOf(r.src);
    if (ref === undefined) {
      return (
        <div className='text-[10.5px] text-faint'>
          {t('tpsl-reference-price-unavailable')}
        </div>
      );
    }
    const label = optionSourceLabel(r.src);
    /**
     * SL trailing tracks from entry (#734): there's no activation price to
     * print, so print the hard-stop line it starts from — same formula as
     * the planner (reference price × (1 − favorable-direction sign ×
     * pullback%), i.e. converted by the pullback magnitude on the SL side).
     */
    if (r.kind === 'trailing' && r.side === 'sl') {
      const line = crossTriggerPrice({
        ref,
        pct: r.cb,
        kind: 'sl',
        isPut: s.isPut,
      });
      return (
        <div className='text-[10.5px] text-faint'>
          {line === undefined || line === 0
            ? t('tpsl-label-reference-price', { label, price: decStr(ref, 2) })
            : t('tpsl-label-reference-price-initial-stop-line', {
                label,
                price: decStr(ref, 2),
                line: decStr(line, 2),
              })}
        </div>
      );
    }
    // For rules entered by price the trigger price is the entered number;
    // only print the reference price for comparison
    if (r.byPrice && r.kind === 'fixed') {
      return (
        <div className='text-[10.5px] text-faint'>
          {t('tpsl-label-reference-price', { label, price: decStr(ref, 2) })}
        </div>
      );
    }
    const trigger = crossTriggerPrice({
      ref,
      pct: r.pct,
      kind: r.side,
      isPut: s.isPut,
    });
    if (trigger === 0) {
      return (
        <div className='text-[10.5px] text-warning'>
          {t('tpsl-distance-works-out-trigger-price-0')}
        </div>
      );
    }
    return (
      <div className='text-[10.5px] text-faint'>
        {trigger === undefined
          ? t('tpsl-label-reference-price', { label, price: decStr(ref, 2) })
          : t('tpsl-label-reference-price-trigger-trigger', {
              label,
              price: decStr(ref, 2),
              trigger: decStr(trigger, 2),
            })}
      </div>
    );
  };

  return (
    <div className='flex flex-col gap-3'>
      <PositionTpslEditor
        rules={rules}
        ctx={{ entry: anchorEntry, lev: 1, qty: anchorQty, long: true }}
        base={s.asset}
        quote={s.unit}
        priceDp={priceDp}
        exactSummaryPrice
        fmtPnl={fmtPnlNum}
        scale='relative'
        ctxOf={ctxOf}
        refPriceOf={refPriceOf}
        // The reference in the "fires immediately once placed" red text: this
        // order's average fill price for premium legs, that source's live
        // reference price for cross-contract legs — neither is this option's
        // "现价" (Current price) (the card's default copy)
        refLabel={t('tpsl-reference-price')}
        // A cross-contract source leg's "预期收益" (Expected PnL) would be the
        // underlying's PnL, not this option's (#260)
        hidePnlOf={(r) => !isPremiumAxisSource(r.src)}
        // Option protection all lands as platform-side conditional orders (the
        // exchanges have no option conditional orders), so no per-rule carrier
        // check
        carrierOf={() => 'platform'}
        /**
         * Basis locked (options have only % change: the buyer has no
         * leverage, so ROE and % change are the same number); trailing rules
         * can only fill at market after firing, so that cell is locked too.
         */
        locksOf={(r) => ({
          basis: true,
          ...(r.kind === 'trailing' ? { exec: true } : {}),
        })}
        kinds={['fixed', 'trailing']}
        addKinds={['fixed', 'trailing']}
        // Several fixed rules on one side = staged; the tier cap is the same
        // number as the schema's stages
        maxPerSide={PERP_RULES_MAX_STAGES}
        // SL-side trailing tracks from entry (#734, same as perp #698): the
        // card replaces the activation cell with a locked "开仓价" (Entry
        // price)
        slTrailsFromEntry
        // Same-side total > 100% is first come first served (#729, same as perp
        // #695): the default "超出的部分不会成交" (The excess won't fill) would
        // say the opposite here
        overAllocation='firstCome'
        // A platform-monitored leg's limit cell is a **concession magnitude
        // %**, not an order price
        limitMode='offsetPct'
        sources={tpslTriggerSources()}
        /**
         * Ratio left empty, filled by `withDefaultRatio` with the side's
         * remainder.
         *
         * Execution: the option side × kind default (#1631, product call in
         * Discussion #1625 — `OPTION_NEW_RULE_DEFAULTS`): fixed TP limit with
         * 2% max slippage, fixed SL market. This form used to start every
         * rule on limit with no slippage (carried over from the old form),
         * while the protection-set editor and strategies started on market;
         * a limit stop at 0% in a fast drop is a stop that may never fill.
         * Switching a rule to limit prefills 2% (`limitPrefill`).
         */
        newRuleInit={optionNewRuleInit(rules)}
        limitPrefill={OPTION_LIMIT_OFFSET_PREFILL}
        onChange={(next) =>
          emit(
            // Trailing rules can only fill at market after firing: switching
            // to trailing resets the execution mode to market
            next.map((r) =>
              r.kind === 'trailing' && r.exec !== 'market'
                ? { ...r, exec: 'market' }
                : r,
            ),
          )
        }
        noteOf={crossNote}
        /*
         * Option TP/SL is all triggered by Hoko monitoring (no option
         * conditional orders on the exchange side); premium-triggered rules
         * anchor on the order's average fill price, underlying-triggered
         * ones on the live price at submit. That mechanism note stays off
         * the page (product decision); the per-side rule constraints sit
         * behind the ? after each side's rule count.
         */
        sideHelp={SIDE_HELP}
        qtyField={closeQty.field}
        qtyAlloc={closeQty.alloc}
        pnlCtx={bulkPnlCtx}
      />
      {tpLeft.left > 0 ? (
        <div className='text-[11px] text-faint leading-relaxed'>
          {t('tpsl-left-has-no-take-profit-stays', {
            left: tpLeft.left,
          })}
        </div>
      ) : null}
      {slLeft.left > 0 ? (
        <div className='text-[11px] text-warning leading-relaxed'>
          {/* With breakeven on this doubles as the backstop preview (#1488):
              the gap only lasts until the first TP fills. A blocked breakeven
              won't be stored, so it promises no backstop */}
          {stopUncoveredText({
            cover: slLeft.cover,
            left: slLeft.left,
            backstop: backstopPlanned({
              breakeven: breakeven && !breakevenBlocked,
              hasTakeProfit: tpLeft.cover > 0,
              stopCoverPct: slLeft.cover,
            }),
          })}
        </div>
      ) : breakeven &&
        !breakevenBlocked &&
        slLeft.cover === 0 &&
        backstopPlanned({
          breakeven: true,
          hasTakeProfit: tpLeft.cover > 0,
          stopCoverPct: 0,
        }) ? (
        // #1645: no stop rule, the backstop is the whole stop
        <div className='text-[11px] text-warning leading-relaxed'>
          {stopUncoveredText({ cover: 0, left: 100, backstop: true })}
        </div>
      ) : null}
      <BreakevenToggle
        checked={breakeven}
        blocked={breakevenBlocked}
        onChange={(v) => emit(rules, v)}
      />
      {evaluated.problem ? (
        <div className='text-[11px] text-warning leading-relaxed'>
          {evaluated.problem}
        </div>
      ) : null}
      {usesLimit ? (
        <div className='text-[11px] text-faint leading-relaxed'>
          {LIMIT_EXEC_TTL_NOTE}
        </div>
      ) : null}
    </div>
  );
}

/** Per-side rule constraints, behind the ? after each side's rule count */
const SIDE_HELP = {
  tp: t('tpsl-tp-side-rules-help'),
  sl: t('tpsl-sl-side-rules-help'),
};

/**
 * "Which side + what's wrong". The side is always added here; **the reason
 * copy itself must not include a side** — `mixed_kinds` in
 * `OPTION_RULES_LOWER_REASON_TEXT` reused the perp sentence with a
 * hard-coded "止损侧" (SL side), and with the prefix it once produced the
 * self-contradictory "止盈：止损侧……混排" (TP: SL side … mixing) (that
 * sentence has been rewritten with option semantics in
 * `lib/option-rule-gate`).
 */
function sideNote(side: 'tp' | 'sl', why: string): string {
  return t('tpsl-side-why', {
    side: side === 'tp' ? t('perp-take-profit') : t('perp-stop-loss'),
    why,
  });
}

/**
 * Breakeven toggle. In the option payload it's just a boolean bit
 * (`breakevenAfterTp`), not a third kind of rule card — as a card the list
 * would hold something that doesn't close and has no trigger condition,
 * which doesn't fit the "one rule closes so much of the position" model.
 */
function BreakevenToggle({
  checked,
  blocked,
  onChange,
}: {
  checked: boolean;
  blocked: string | undefined;
  onChange: (v: boolean) => void;
}) {
  const off = Boolean(blocked) && !checked;
  const label = (
    <label
      className={cn(
        'flex w-fit items-start gap-2 text-[12px]',
        off ? 'cursor-not-allowed text-faint' : 'cursor-pointer',
      )}
    >
      <input
        type='checkbox'
        checked={checked}
        // A ticked box can always be unticked; an unticked one can't be ticked
        // when conditions aren't met
        disabled={off}
        onChange={(e) => onChange(e.target.checked)}
        className='mt-0.5'
      />
      <span className='min-w-0'>
        {t('tpsl-move-stop-loss-entry-price-once')}
      </span>
      {/* The reason is also given to screen readers: a disabled checkbox
          can't take focus, so keyboard/screen-reader users can't open the
          tooltip */}
      {blocked ? <span className='sr-only'>{blocked}</span> : null}
    </label>
  );
  return (
    <div className='rounded-lg border border-border bg-secondary px-3 py-2.5'>
      {/*
        The reason it can't be ticked goes into a tooltip on hovering this
        line (a tap pops it on touch too; see @hoko/ui's tooltip), no longer a
        persistent gray line — same approach as the perp "自定义" (Custom)
        side (#454). The label itself is the trigger, with no separate ⓘ
        competing for the click; when it can be ticked there's nothing to
        say, so no tooltip.
      */}
      {blocked ? (
        <Tooltip>
          <TooltipTrigger asChild>{label}</TooltipTrigger>
          <TooltipContent className='max-w-64 leading-relaxed'>
            {blocked}
          </TooltipContent>
        </Tooltip>
      ) : (
        label
      )}
    </div>
  );
}
