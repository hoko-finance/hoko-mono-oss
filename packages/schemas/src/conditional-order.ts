import { z } from 'zod';
import { decimal, positiveDecimal, timestampMs } from './common';
import {
  exchangeId,
  marketType,
  optionSettle,
  optionUnderlying,
} from './exchange';
import { proPriceOption } from './option-match';
import {
  isValidLimitOffset,
  optionTpslRules,
  templateMode,
  tpslRule,
} from './tpsl-template';

/**
 * Platform-side conditional orders (consumed by engine
 * conditional-orders/monitor).
 *
 * Shapes the exchange can't place natively get their orders placed by
 * platform-side market monitoring: deferred legs of option TP/SL (OKX
 * attachAlgoOrds measured to be silently dropped / Deribit has no attached
 * form / cross-contract trigger sources / staged / trailing), pro-mode entry
 * trigger prices, and timed close.
 *
 * Rules are **snapshotted whole into spec at creation** (absolute trigger
 * price, execution mode, ratio, trailing parameters): later template edits
 * don't affect confirmed orders — what the user saw in the confirm dialog is
 * what engine executes.
 */

export const conditionalKind = z.enum(['tp', 'sl', 'entry', 'timed_close']);
export type ConditionalKind = z.infer<typeof conditionalKind>;

export const conditionalStatus = z.enum([
  'pending', // awaiting activation (tp/sl legs await the entry's first fill)
  'active', // activated, monitoring trigger conditions
  'triggered', // triggered, placing order (idempotent recovery point)
  'done', // executed (placed order accepted)
  'canceled', // canceled (entry voided unfilled / position gone / by user)
  'failed', // execution failed (retries exhausted, alert sent)
  'expired', // contract expired untriggered, closed out automatically
]);
export type ConditionalStatus = z.infer<typeof conditionalStatus>;

/**
 * Trigger price source. The first five are option semantics (verbatim from
 * templateTriggerPriceSource, where `perp` means "use the corresponding perp
 * price as a cross-contract reference for the option"); `last`/`mark`/`index`
 * are the **perp conditional order**'s own-contract price sources —
 * deliberately not reusing `perp` (that value sends monitor down the
 * perpRefOf path of "derive the perp contract from the option symbol", which
 * is ambiguous).
 *
 * `index` is **this perp contract's own index price** (USDT perp = priced in
 * USDT), not the same number as the option side's `spot`/`underlying` (the
 * underlying's **USD** index, via watchIndexPrices): the two differ by a
 * stablecoin premium, and substituting one for the other moves the trigger
 * line onto a different price track. monitor dispatches on marketType first,
 * and perp rows always use the own-contract ticker's indexPrice.
 *
 * `bid`/`ask`/`askbid`/`mid` are **reserved slots** for the book-source family
 * (Link source v2, platform-side orders only): no creation path produces them
 * yet, and monitor treats reading one as no price available (the leg doesn't
 * trigger). Reserving the enum slots now means existing rows need no
 * migration when they open up.
 */
export const conditionalTriggerSource = z.enum([
  /**
   * The option's own fair premium (what users see as "期权标记价" (Option mark
   * price)): monitor takes `markPrice`, falling back to the last trade price
   * only when missing (audit H9). **Semantics unchanged** — see premium_last.
   */
  'premium',
  /**
   * The option's own last trade price ("期权最新价" (Option last price),
   * Discussion #294 section 2). Same axis as `premium` (both anchor on
   * premium), different track: monitor reads only `Ticker.lastTradePrice`,
   * skips the round if unreadable, and **never falls back to mark price**
   * (same "no fallback" basis as the `index` source).
   *
   * "Is this leg's trigger price in the same unit as its anchor" always asks
   * `isPremiumAxisSource`; only "which market data feed to read" branches on
   * the literal.
   */
  'premium_last',
  'underlying',
  'spot',
  'perp',
  'last',
  'mark',
  'index',
  'bid',
  'ask',
  'askbid',
  'mid',
]);
export type ConditionalTriggerSource = z.infer<typeof conditionalTriggerSource>;

/**
 * The three sources engine actually evaluates for perp legs (the book-source
 * family is only a placeholder; reading one yields no price)
 */
const PERP_TRIGGER_SOURCES = ['last', 'mark', 'index'] as const;

/**
 * Is this leg's source a **perp source**. Decided by source family rather
 * than marketType: perp legs on cross-contract sources (option legs using the
 * perp price as reference) are also excluded here.
 *
 * **The only place**. It used to be hardcoded in `planLegAmend` as
 * `source !== 'last' && source !== 'mark'` — missed when the third source was
 * added, so once a leg switched to index price it **could never switch back**
 * (any source change returned `field_not_amendable`), while the frontend
 * dropdown still offered three options.
 */
export function isPerpTriggerSource(
  source: ConditionalTriggerSource | undefined,
): source is 'last' | 'mark' | 'index' {
  return (PERP_TRIGGER_SOURCES as readonly string[]).includes(source ?? '');
}

/**
 * Platform monitor leg's `trigger.source` → the three perp sources. **The only
 * place**; it used to be a `=== 'last' ? 'last' : 'mark'` ternary scattered
 * across four or five files — each one missed when opening up index price
 * meant one more leg where "the panel prints mark price, engine judges by
 * index price".
 *
 * Other values (option semantics and book reserved slots) shouldn't appear on
 * perp legs; mapping them to mark here only serves to **give submissions/acks
 * a valid value**. **Display code must not use this fallback**: printing a
 * source engine can't evaluate as "标记价" (Mark price) is exactly the
 * hardest-to-spot form of the "panel shows protection, actually zero
 * protection" incident — display code should check with
 * `isPerpTriggerSource` first and print "—" when it can't tell.
 */
export function perpLegTriggerSource(
  source: ConditionalTriggerSource | undefined,
): 'last' | 'mark' | 'index' {
  return source === 'last' || source === 'index' ? source : 'mark';
}

/**
 * Price trigger condition. The trigger price is an **absolute price** (same
 * basis as the trigger source: premium / premium_last on the same basis as
 * order price, underlying/spot/perp in USD), converted by the creator from
 * the rule's relative size, with refPrice snapshotted as evidence — engine
 * only judges "did the price cross the line" and no longer understands
 * template semantics.
 */
export const conditionalTrigger = z.object({
  source: conditionalTriggerSource,
  direction: z.enum(['risesTo', 'fallsTo']),
  price: positiveDecimal,
  /**
   * Reference price at creation (explainability: trigger price = refPrice ×
   * (1 ± size%))
   */
  refPrice: decimal.optional(),
  /**
   * Price basis for entry triggers (pro-mode UI's index/mark choice; spot
   * source = index, perp source = perp mark price)
   */
  basis: z.enum(['index', 'mark']).optional(),
  /**
   * The trigger price was given by the user **as an absolute price**
   * (`tpslRule.triggerPrice`, Issue #492), not derived from "anchor × (1 ±
   * size)". Read in two places:
   * - engine's fill-progress re-anchor (`rescaleSpecByFill`) **doesn't scale
   *   this leg's trigger price**: re-anchoring presumes "the trigger price was
   *   derived from the anchor and moves proportionally when the anchor moves";
   *   an 82000 the user typed shouldn't move to 78720 because the average fill
   *   went from 0.05 to 0.048;
   * - api's panel reverse display (`ruleFromLiveSpec`) backfills from
   *   `triggerPrice` rather than converting to a size; otherwise users would
   *   see a two-decimal percentage in "修改" (Edit), and resubmitting would no
   *   longer give the original price.
   * `refPrice` is recorded as usual (the panel prints "参照价" (Reference
   * price), and the 4c table converts the display size by it).
   */
  absolute: z.literal(true).optional(),
});
export type ConditionalTrigger = z.infer<typeof conditionalTrigger>;

/**
 * Trigger of a tp/sl leg. Same fields as `conditionalTrigger`, except `price`
 * is optional (#1487):
 * - fixed legs always carry it — it is the **user's** line (set at creation
 *   or by a user amend / template edit). The breakeven ratchet never writes
 *   it; the line engine actually closes on is `legEffectiveTriggerPrice`;
 * - trailing legs written since #1487 carry no price: their activation price
 *   lives only in `trailing.activationPrice`. The trigger object stays for
 *   `source` / `direction` / `refPrice`. Before #1487 the activation price was
 *   written here too ("write both places", audit M3), and the breakeven
 *   ratchet once read that copy as a stop line (audit H4) — one meaning per
 *   field is the point of the split. Rows from before still carry the copy;
 *   no reader may use it for anything but the legacy fallback in
 *   `legActivationPrice`.
 *
 * Optional rather than a separate trailing shape because the column is jsonb
 * read without parsing: old rows (with the copy) and new rows (without) must
 * share one type, and the optional type makes every reader of a tp/sl
 * `trigger.price` handle the "no price" case at compile time.
 */
export const legTrigger = conditionalTrigger.extend({
  price: positiveDecimal.optional(),
});
export type LegTrigger = z.infer<typeof legTrigger>;

/**
 * Execution mode after trigger. market = an IOC limit that sweeps the book
 * (OKX options have no market main order; the unfilled part is retried by
 * engine against a fresh book — the real fallback for "market execution" in
 * audit M2-8); limit = a limit order placed at offset% concession from the
 * **executable base price** chosen by the executor, possibly not filling,
 * with the user bearing that choice. Since audit H3 the base price isn't the
 * "trigger price" itself: only a premium trigger source's trigger price is in
 * premium terms (the executor's premiumBasePx); legs triggered by index/mark
 * have trigger prices not in premium units at all, so the base is the best
 * bid at execution time (bookTop bids). offset is a **concession** relative
 * to that base, always toward "easier to fill" (selling to close a long goes
 * down, buying to close a short goes up), not a signed value added as is.
 */
export const conditionalExecution = z
  .object({
    type: z.enum(['market', 'limit']),
    limitOffsetPct: decimal.optional(),
    /**
     * **Absolute** form of the limit offset (mutually exclusive with
     * limitOffsetPct; used by the standalone trailing order entry): order
     * price = trigger price ± offset, sign decided by the leg's close
     * direction (selling to close a long concedes downward, buying to close a
     * short concedes upward — the concession is always toward "easier to
     * fill").
     *
     * **Perp legs only** (#1515). The schema can't tell (it's shared by both
     * markets, amend included), so option legs are refused at the amend
     * planner (`planLegAmend`'s `marketType`), and no option creator writes
     * it; the engine's option close prices by percent only.
     */
    limitOffsetAbs: positiveDecimal.optional(),
  })
  // Mutual exclusion and bounds are enforced on the **schema itself**, not
  // only at each creation entry: amend requests reuse this schema
  // (conditionalAmendRequest.execution), and per-entry checks would miss the
  // amend path — which did happen: amend could write pct+abs double offsets
  // (the executor applies both) and out-of-range pct (failing with
  // invalid_limit_price at trigger, protection evaporating at that moment)
  .refine(
    (e) => e.limitOffsetPct === undefined || e.limitOffsetAbs === undefined,
    { message: '限价偏移的百分比与绝对值形态互斥' },
  )
  .refine(
    (e) =>
      e.limitOffsetPct === undefined || isValidLimitOffset(e.limitOffsetPct),
    { message: '限价偏移需大于 -100% 且小于 100%' },
  );
export type ConditionalExecution = z.infer<typeof conditionalExecution>;

/**
 * Trailing TP/SL parameters: activation price (absolute) + callback size;
 * after activation, tracks the extreme price and triggers on retracement.
 * Callback size is one of: `callbackPct` (%, always this form on existing
 * rows) or `callbackAbs` (absolute price distance, the standalone trailing
 * order entry's "offset 1.00 = 1 dollar" semantics).
 */
export const conditionalTrailing = z
  .object({
    activationPrice: positiveDecimal,
    callbackPct: positiveDecimal.optional(),
    callbackAbs: positiveDecimal.optional(),
    /**
     * Hard stop line (absolute price, optional; #225 / audit P-L4): a fixed SL
     * **guarded both before and after activation**, below the current price
     * for longs and above for shorts (the name carries no direction; for
     * shorts it's a "ceiling").
     *
     * Why it exists: before activation engine only honors the floor raised by
     * the breakeven ratchet and guards nothing else — long at 100, activation
     * at 110, price drops straight to 80, and this leg does nothing. Users
     * take it as "a fixed SL first, raised as it rises", which it isn't.
     *
     * Why **not reuse `state.effectiveTriggerPrice`**: that field belongs to
     * the breakeven ratchet — for trailing legs the ratchet doesn't read the
     * current value and writes `anchor × (1 ± fee)` directly, so a user floor
     * above the breakeven price would be **pulled down**; the amend entry also
     * explicitly forbids users from writing it (tpsl-domain/amend.ts). The two
     * lines are stored separately, and engine takes whichever exits earlier
     * (`trailingEffectiveFloor`).
     *
     * The first version is perp-only, and users can only set it manually on
     * standalone trailing legs (null groupId): option legs' trigger sources
     * may be on a different axis from the anchor; legs built from templates
     * get their spec replaced wholesale by template-edit propagation, and a
     * manually set floor would be silently lost. On in-group legs it has only
     * one source — a trailing stop tracking from entry is **derived** by
     * planRulesToSpecs (= anchor × (1 ∓ retracement%), Issue #698),
     * computed from rules rather than set by the user; fill re-anchoring
     * (engine rescaleSpecByFill) and retracement amends (tpsl-domain
     * derivedHardStop) both recompute it.
     */
    hardStopPrice: positiveDecimal.optional(),
  })
  .refine(
    (t) => (t.callbackPct === undefined) !== (t.callbackAbs === undefined),
    {
      message: '回调幅度需在百分比与绝对值中二选一',
    },
  );
export type ConditionalTrailing = z.infer<typeof conditionalTrailing>;

/** Fields shared by tp/sl legs */
const legBase = {
  /**
   * Trigger source / direction, plus the user's fixed trigger price on fixed
   * legs (see `legTrigger`: trailing legs carry no price since #1487)
   */
  trigger: legTrigger.optional(),
  execution: conditionalExecution,
  /**
   * This leg's close ratio % (of the opening filled quantity; staged stages
   * sum to 100, single leg = 100)
   */
  ratioPct: positiveDecimal,
  trailing: conditionalTrailing.optional(),
  /**
   * Anchor price. Option legs = anchor premium (opening order price, matching
   * the confirm dialog; not re-anchored retroactively to the average fill);
   * **perp legs = anchor contract price** (attached = best estimate of fill
   * price, attach-after = lot cost price). The field name is a legacy of
   * options coming first — renaming would need dual-read compatibility on
   * existing jsonb rows and changes across a dozen-plus consumers; not worth
   * it (same as the template ≈ "策略" (strategy) naming decision at the top of
   * tpsl-template.ts).
   */
  anchorPremium: positiveDecimal,
  /** Staged stage index (for display/logging) */
  stageIndex: z.number().int().nonnegative().optional(),
  /**
   * Perp legs: side of the protected position. The executor picks the
   * position and derives the close direction from it (closing a short is a
   * buy), not by inverting the trigger direction — staged/trailing have
   * different direction semantics, and inverting is bound to go wrong.
   * Always omitted on option legs (buyers are always long).
   */
  positionSide: z.enum(['long', 'short']).optional(),
  /**
   * Perp legs: margin mode of the protected position. OKX allows cross +
   * isolated coexisting on the same contract and side, and picking a position
   * by symbol+positionSide alone picks wrong when both modes coexist — since
   * the creator already identified the mode (the margin_mode_required gate),
   * that result must go into spec and the executor filters by it. Omitted
   * (existing rows / option legs) keeps the old "take the first matching
   * position" behavior.
   */
  marginMode: z.enum(['cross', 'isolated']).optional(),
  /**
   * Perp legs: fixed quantity basis (in base). When set, target quantity =
   * baseQty × ratioPct − quantity this leg already closed, **no longer looking
   * at the source order's filled quantity** — position attach (anchored to a
   * lot, quantity from the lot's remainder) and standalone trailing orders
   * (quantity given by the user) have no reliable source-order fill basis.
   * When omitted: source order filled quantity × ratio (attached path, same
   * structure as options).
   */
  baseQty: positiveDecimal.optional(),
  /**
   * **Starting point** for shrinking the target-quantity basis by the ledger
   * (Issue #521): at the moment `baseQty` was frozen, the quantity on the
   * basis lot already written off by "manual close" (definition in
   * @hoko/tpsl-domain's `manualClosedByBasis`). At trigger, basis = baseQty −
   * (current manual close quantity − this value), i.e. only deducting what
   * the user closed **after freezing** — what came before is already out of
   * baseQty.
   *
   * Appears and is inherited together with baseQty (see inheritBaseQty).
   * baseQty without it = an existing row frozen before this field: the
   * starting point is unknown, and the executor doesn't shrink (old
   * behavior). Legs without baseQty (attached, basis = source order fill)
   * always start at 0 and needn't write it.
   */
  baseManualClosed: decimal.optional(),
  /**
   * Platform legs from perp position attach: which lot the basis comes from
   * (`position_lots.id`). These legs have no source order, and the group id
   * is a hash of the lot id that can't be reversed, so this is the only way
   * the executor finds "which lot this leg protects". Omitted = find the lot
   * via the source order (option / attached legs); with neither (standalone
   * trailing orders) = no ledger shrinking.
   */
  baseLotId: z.uuid().optional(),
};

/**
 * Order parameter snapshot of an entry trigger order (executed through the
 * pro-mode order pipeline at trigger)
 */
export const entryOrderSnapshot = z
  .object({
    // Shared enum; don't write literals again: this once pinned
    // ['BTC','ETH'] on its own, and opening a new underlying made snapshot
    // parsing fail only at the moment of trigger (#753)
    underlying: optionUnderlying,
    settle: optionSettle,
    expiryTs: timestampMs,
    symbol: z.string(),
    /**
     * Price mode. **Optional**: with `execution='taker_limit'` the request
     * layer forbids it, so the server has no value to persist — not making it
     * optional would mean stuffing a fake value into the snapshot, which
     * pollutes the execution-priority decision. Old snapshots always carry
     * the field, so compatibility holds.
     */
    priceOption: proPriceOption.optional(),
    customPrice: decimal.optional(),
    quantity: positiveDecimal, // contracts
    /**
     * Execution mode at trigger (defaults to limit, for old snapshots):
     * `taker_limit` = place a **GTC limit at the then best ask**, remainder
     * rests.
     *
     * **Deliberately not called 'market'**: market in the tp/sl legs'
     * conditionalExecution is "IOC sweep, must fill", while entry's market is
     * "opposite-side price GTC, may rest" — two markets with opposite
     * semantics; sharing one enum is bound to cause an implementation
     * incident (entry wrongly done as IOC, or conversely an SL made into a
     * never-filling GTC). The executor branches are physically separate;
     * importing conditionalExecution for reuse is forbidden.
     */
    execution: z.enum(['limit', 'taker_limit']).optional(),
    ttlMinutes: z.number().int().positive().optional(),
    /**
     * Self-trade prevention clearing (STP): the user's choice in the order
     * dialog of "先撤销会与本单成交的卖出委托再下单" (cancel sell orders that
     * would trade with this one first, then place).
     *
     * **Must be frozen into the snapshot**: it is in the idempotency digest
     * (changing it under the same key is a 409), yet for a while it wasn't in
     * the snapshot — when the price hit, engine had no way to know the user
     * chose it and placed the buy directly, and the user's existing sell and
     * the new order were both canceled by the exchange's self-trade
     * protection. The trigger-side implementation is the executor's
     * `clearEntryConflicts` (cancels own crossing sells, skipping placed
     * protection child orders). Old snapshots lack the field; default false =
     * no clearing, same as old behavior.
     */
    cancelConflicts: z.boolean().optional(),
    /**
     * TP/SL template snapshot (after the trigger fills, engine creates tp/sl
     * legs from it and persists it as is onto the placed order row's
     * orders.tpsl). name/mode are only for display and attribution; existing
     * conditional orders persisted before this field lack them, hence
     * optional.
     */
    template: z
      .object({
        id: z.uuid(),
        version: z.number().int(),
        name: z.string().optional(),
        mode: templateMode.optional(),
        takeProfit: tpslRule.optional(),
        stopLoss: tpslRule.optional(),
        breakevenAfterTp: z.boolean(),
        /**
         * Option rule list (#1491 phase ②), mutually exclusive with the two
         * legs. **An engine that predates this field plans no legs for such
         * a snapshot** (it only reads takeProfit / stopLoss): engine must be
         * deployed before the api that writes it.
         */
        optionRules: optionTpslRules.optional(),
      })
      .optional(),
  })
  // Limit execution must carry a price mode (taker_limit takes the best ask
  // on the server, with no price mode)
  .refine((o) => o.execution === 'taker_limit' || o.priceOption !== undefined, {
    message: '限价执行需带价格模式',
    path: ['priceOption'],
  });
export type EntryOrderSnapshot = z.infer<typeof entryOrderSnapshot>;

export const conditionalSpec = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tp'), ...legBase }),
  z.object({
    kind: z.literal('sl'),
    ...legBase,
    /**
     * After the first TP fill, ratchet this SL leg to the breakeven price
     * (anchor premium; only moves in the favorable direction)
     */
    breakevenAfterTp: z.boolean().optional(),
    /**
     * With `breakevenAfterTp`: `'ladder'` keeps moving the stop after TP1 —
     * TPk (k ≥ 2) filled → TP(k−1)'s trigger price (#2232, `ladderTarget`).
     * Absent = `'entry'`, the one move to breakeven. Optional and read
     * unparsed like `role`: an engine that predates it runs the leg as plain
     * breakeven (the safe direction — never a line it didn't promise), so
     * engine still goes out first.
     */
    breakevenMode: z.literal('ladder').optional(),
    /**
     * Breakeven backstop (#1488): not a user rule but the part of the
     * breakeven rule that covers whatever the user's own stops don't. Built
     * only by `breakevenBackstopSpec` (breakeven-backstop.ts), ratio 100,
     * **no `trigger.price`** — so it has no line and can't trigger until the
     * breakeven ratchet writes `state.breakevenFloor` after the first TP
     * fill. Absent = an ordinary (user) leg.
     *
     * Optional and not strict: the spec column is jsonb read without parsing,
     * so a process that predates the field just carries the key along; and
     * an engine that predates it still treats the row correctly (no line →
     * never fires; once ratcheted → a 100% stop at breakeven).
     */
    role: z.literal('breakevenBackstop').optional(),
  }),
  z.object({
    kind: z.literal('entry'),
    trigger: conditionalTrigger,
    order: entryOrderSnapshot,
  }),
  /**
   * Timed close: triggerAt is a table column; when due, closes the owning
   * order's position (market sweep), or cancels to close out if the owning
   * order hasn't filled
   */
  z.object({ kind: z.literal('timed_close') }),
]);
export type ConditionalSpec = z.infer<typeof conditionalSpec>;

/**
 * Spec change trail (`conditional_orders.spec_history`): spec is a
 * **creation-time snapshot**; when changed later (user amend / rebind /
 * template propagation / fill-progress re-anchor) an entry is appended, never
 * overwriting history — complaints and replays need "when, by whom, and why
 * this leg was changed into what it is now".
 */
export const conditionalSpecHistoryEntry = z.object({
  at: timestampMs,
  /**
   * user = user edit/rebind; system = engine re-anchor, template propagation
   * and other automatic rewrites
   */
  actor: z.enum(['user', 'system']),
  reason: z.enum([
    'manual_amend', // user changed trigger price/offset on the panel
    'template_rebound', // template rebound (incl. custom)
    'template_edited', // propagated after a template edit
    'fill_rescale', // re-anchored after average fill price advanced
  ]),
  /**
   * Revision before the change (with monotonically increasing revision, the
   * order can be replayed)
   */
  fromRevision: z.number().int(),
  /**
   * Field paths actually changed this time (e.g. ['trigger.price']): input
   * for field-level provenance
   */
  fields: z.array(z.string()).optional(),
  /** Spec text before the change */
  prevSpec: z.unknown().optional(),
  /** Run id of template propagation (order-level idempotency and audit) */
  runId: z.uuid().optional(),
});
export type ConditionalSpecHistoryEntry = z.infer<
  typeof conditionalSpecHistoryEntry
>;

/**
 * engine-side runtime state (mutable; resumed from here after crash recovery)
 */
export const conditionalState = z.object({
  /** trailing: activation price crossed */
  trailingActivated: z.boolean().optional(),
  /**
   * trailing: extreme price seen since activation (long premium = highest)
   */
  trailingExtreme: decimal.optional(),
  /**
   * Breakeven ratchet applied (the user's trigger price stays in spec, the
   * ratchet's floor in `breakevenFloor`). Engine-owned like the floor
   */
  breakevenApplied: z.boolean().optional(),
  /**
   * Breakeven is **provisional** (Issue #743, only written for options): at
   * ratchet time the current price was unreadable, so whether the real
   * breakeven price was crossed couldn't be judged; it drops to the entry
   * price as a stopgap (no immediate close, and no worse than the original
   * SL), but doesn't count as breakeven finalized — engine's breakevenSweep
   * keeps picking it up and, once a price is read, recomputes by the real
   * breakeven price (only raises, never lowers). Lives and dies with
   * `breakevenApplied`: wherever applied is cleared, clear this too.
   */
  breakevenProvisional: z.boolean().optional(),
  /**
   * A TP of this position's protection **already filled before this leg
   * joined its group** (#1474). Written by api's protection-set editor on
   * every leg it stores into the new position group; read by engine's
   * breakevenSweep as "breakeven is due for this group" even though no TP
   * **in this group** has fills yet.
   *
   * Why it's needed: each protection-set submit moves the live legs into a
   * fresh group (`positionProtectionGroupId` includes the idempotency key),
   * while the TP that already filled stays behind in the old group. engine
   * judges breakeven by "any TP in the group has fills", so a stop the user
   * added after TP1 filled would wait for the *next* TP — and if every old
   * stop was removed, nothing in the new group even remembers that TP1
   * filled. The fact belongs to the position, so it's carried on the legs
   * (all of them, TPs too: the next submit reads it back from whichever legs
   * survive, after the old group is no longer referenced by anything live).
   *
   * Optional: absent on old rows and on legs never touched by a regroup;
   * engine treats absent as false. Not cleared by the ratchet (it's a fact,
   * not a to-do): breakevenApplied is what stops a second lift.
   */
  breakevenTpFilled: z.boolean().optional(),
  /**
   * Ladder rungs that already filled in **earlier groups** of this position
   * (#2232): their trigger prices, as decimal strings. The ladder's
   * counterpart of `breakevenTpFilled` — the same regroup moves the live
   * legs into a fresh group and leaves the filled TPs behind, but the
   * ladder needs to know *which* rungs filled and where they were, not just
   * that one did. Written by api's protection-set editor next to
   * `breakevenTpFilled`, read by engine as rungs alongside the group's own
   * TP legs. A fact, never cleared.
   */
  ladderFilledRungs: z.array(decimal).optional(),
  /**
   * The rung the ladder last moved this stop for (#2232), 1 = TP1 →
   * breakeven. Engine-owned like `breakevenFloor` and travels with it: the
   * ratchet raises only when the rung now due is higher, and fill
   * re-anchoring clears both. Absent = none yet (or an `entry` leg).
   */
  ladderRungApplied: z.number().int().positive().optional(),
  /**
   * Breakeven floor (#1487): the stop line the breakeven ratchet put under
   * this SL leg, `anchor × (1 ± round-trip fee)` (options may clamp to the
   * anchor, see engine `optionBreakevenTrigger`). **Engine-owned**: only the
   * ratchet (engine breakeven.ts) writes it and only engine clears it (fill
   * re-anchoring); user amends and template propagation never touch it —
   * they write `spec.trigger.price`.
   *
   * Engine combines the two on every evaluation instead of the ratchet
   * baking one into the other (`legEffectiveTriggerPrice` /
   * `trailingEffectiveFloor` in trailing-line.ts):
   * - fixed SL: the line that exits earlier of `spec.trigger.price` and this
   *   floor. Consequence: a user who moves a breakeven SL **beyond** the
   *   floor (below it, for a long) keeps the floor — breakeven is a promise
   *   not to turn back into a loss, and only cancelling the leg withdraws it;
   * - trailing leg: combined with the hard stop line into the floor guarded
   *   before activation and under the pullback line after.
   */
  breakevenFloor: decimal.optional(),
  /**
   * Field-level provenance (Phase 3.6): on user amend, the paths of fields
   * **actually changed this time** are appended (e.g. ['trigger.price']).
   * The system's fill-progress re-anchor only overwrites fields **not** in
   * this list — otherwise a trigger price the user edited would be quietly
   * changed back by the system.
   *
   * Why not diff specHistory: that's a **record**, not a **criterion**; it's
   * slow and distorts as records are trimmed. A rebind **resets** this field
   * — switching strategy = old manual adjustments are void.
   */
  manualOverrideFields: z.array(z.string()).optional(),
  /**
   * Average fill price used by the last re-anchor: no amend if unchanged
   * (avoids writing a trail entry on every poll)
   */
  lastRescaledAvgPrice: decimal.optional(),
  /** Execution retry count */
  attempts: z.number().int().optional(),
  /**
   * Generation number carried across triggers (#547 item 5): after retries
   * with unknown outcome are exhausted, the leg returns to active **without a
   * generation change** (#530), and the next trigger first reconciles that
   * order by its original clientOrderId. That order was placed by the
   * **previous trigger** at the basis back then, so once recovered it can't
   * be closed out directly as this trigger's result — the source order may
   * have filled more between the two triggers. Effective when equal to the
   * current `attempts`, naturally void after a generation change.
   */
  carriedAttempt: z.number().int().optional(),
  lastError: z.string().optional(),
});
export type ConditionalState = z.infer<typeof conditionalState>;

/**
 * Acceptance ack for pro mode's "send only when price is hit" (either this or
 * the immediate-order noviceOrderResult; the frontend tells them apart by the
 * scheduled field): no order exists on the exchange yet.
 */
export const proOrderScheduledResult = z.object({
  scheduled: z.literal(true),
  conditionalId: z.uuid(),
  /** Sibling conditional order created when timed close is also set */
  timedCloseId: z.uuid().optional(),
  exchange: exchangeId,
  symbol: z.string(),
  quantity: decimal, // contracts
  trigger: conditionalTrigger,
  closeAt: timestampMs.optional(),
  simulated: z.boolean(),
  templateId: z.uuid().optional(),
});
export type ProOrderScheduledResult = z.infer<typeof proOrderScheduledResult>;

/**
 * Request body of `PATCH /positions/trigger-orders/{conditionalOrderId}`
 * (#1489).
 *
 * `expectedRevision` is **required**: idempotency comes naturally from the
 * revision CAS, so no idempotency key is needed.
 */
export const conditionalAmendRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  /**
   * Switch trigger source. Accepts `last` / `mark` / `index`, i.e. the three
   * engine actually evaluates for perp legs (for other sources — the book
   * family — monitor reads no price, and the leg stays "监控中" (Monitoring)
   * forever without triggering, a far costlier failure than an error, so this
   * enum follows monitor, not the exchange).
   *
   * Option legs don't go this way: their sources are premium / underlying /
   * spot / perp, which are **not prices of the same instrument** (premium
   * 0.05 vs BTC spot 90k), so switching source must switch price too, which
   * is in substance a different leg and still goes through rebind. Hence
   * this field only applies to perp legs; option legs sending it get
   * `field_not_amendable`.
   *
   * Switching source **leaves the trigger price unchanged**: the two lines are
   * of the same magnitude, and the user is changing "which price judges". But
   * before persisting, "triggers as soon as placed" must be rechecked against
   * the **new source**'s current price — judging a leg that already switched
   * source by the old source's price is a wrong criterion in itself.
   */
  triggerSource: z.enum(['last', 'mark', 'index']).optional(),
  /** Fixed trigger price (premium source on the same basis as order price) */
  triggerPrice: positiveDecimal.optional(),
  /**
   * Trigger direction (crossing direction; may need to flip too when
   * changing price on a cross-contract source)
   */
  direction: z.enum(['risesTo', 'fallsTo']).optional(),
  /** Execution mode */
  execution: conditionalExecution.optional(),
  /**
   * Close ratio % (**not amendable on laddered in-group legs**: the
   * cross-row invariant of stages summing to 100 can't be guaranteed by a
   * single-row CAS)
   */
  ratioPct: positiveDecimal.optional(),
  /**
   * Trailing TP/SL parameters (callbackPct/callbackAbs keep the leg's existing
   * form; switching tracks is not allowed)
   */
  trailing: z
    .object({
      activationPrice: positiveDecimal.optional(),
      callbackPct: positiveDecimal.optional(),
      callbackAbs: positiveDecimal.optional(),
      /**
       * Hard stop line (#225, see conditionalTrailing.hardStopPrice): value =
       * set / change, `null` = remove, omitted = unchanged. Unlike the
       * activation price, it **can be changed after activation** — it doesn't
       * take part in extreme tracking, so changing it doesn't make the panel
       * and parameters contradict each other.
       */
      hardStopPrice: positiveDecimal.nullable().optional(),
    })
    .optional(),
  /** timed_close only: change the timed close time */
  triggerAt: timestampMs.optional(),
  /**
   * entry only (#1454): the order the entry trigger places once the price is
   * reached. Any other kind sending it gets `field_not_amendable`.
   *
   * - `priceOption` / `customPrice`: same meaning as at creation (the price
   *   is taken at the moment of firing, except `custom`). Switching to
   *   `custom` needs a positive `customPrice` (sent now or already on the
   *   snapshot); switching away drops the stored `customPrice`. Snapshots
   *   with `execution='taker_limit'` (market execution) have no price to
   *   change — sending either gets `field_not_amendable`.
   * - `quantity`: contracts, same unit as creation; the server checks it
   *   against the chain's minimum size / lot step like creation does.
   *
   * Trigger source, contract and side aren't here on purpose: changing any
   * of them is a different order (cancel and re-place).
   */
  order: z
    .object({
      priceOption: proPriceOption.optional(),
      customPrice: positiveDecimal.optional(),
      quantity: positiveDecimal.optional(),
    })
    .optional(),
});
export type ConditionalAmendRequest = z.infer<typeof conditionalAmendRequest>;

/**
 * GET /options/conditional-orders panel row (visibility and cancel for entry
 * triggers/timed close)
 */
export const conditionalOrderView = z.object({
  id: z.uuid(),
  exchange: exchangeId,
  /**
   * Account row this row belongs to (`exchange_accounts.id`, #830). Now that
   * one exchange can have several bound accounts, cancel / amend / close /
   * attach must be sent with **this row's** account, not the one currently
   * selected on the page.
   */
  accountId: z.uuid(),
  /**
   * Whether this row's account is demo trading (same per-row basis as panel
   * order/position rows, see option-panel.ts). The panel's three tabs share
   * one header, and a single table-wide environment badge can't express
   * "this one is demo, that one is live" under mixed bindings, so environment
   * can only live on the row.
   */
  simulated: z.boolean(),
  symbol: z.string(),
  /**
   * Product type. The conditional orders table always had a `market_type`
   * column; nobody needed it before — the two product lines each filtered
   * their own page. The cross-product "委托" (Orders) tab filters by product
   * type, so rows must identify themselves.
   */
  marketType,
  /**
   * A group of conditional orders produced by one placement
   * (`conditional_orders.group_id`): legs written together and meant to be
   * canceled together. A staged-TP template lands as three rows, 2 TP stages
   * + 1 SL, and the panel merges them into one row by this — shown as three
   * separate rows, users see three unrelated orders.
   *
   * **It is not an order id.** An option tp/sl leg's group starts out as its
   * opening order's id (insertTpslLegs), but a rebind or a template reshape
   * writes the replacement set under a fresh random id, a plan-order leg's
   * group is its ledger row, and a position-level leg's group is a position
   * group (#1492). Which order a leg belongs to is `sourceOrderId` below —
   * never infer it from this.
   *
   * Omitted = this leg belongs to no group (standalone trailing orders,
   * existing rows from before group_id): the display layer treats each as
   * "its own group" and must never lump a batch of omitted rows into one
   * group.
   */
  groupId: z.uuid().optional(),
  /**
   * The opening order this leg protects (`conditional_orders.source_order_id`,
   * #1492) — the only reliable "which order" key (see groupId). Omitted =
   * no owning order: a position-level leg, an entry trigger, or a plan-order
   * leg not claimed yet (see planRequestId).
   */
  sourceOrderId: z.uuid().optional(),
  /**
   * tp/sl legs only (#1492): what the leg protects.
   * - `order`: one opening order's fill (`sourceOrderId`, or a plan order
   *   via `planRequestId` until its fill is claimed);
   * - `position`: the position as a whole (no owning order; its base is the
   *   position size frozen into `baseQty`).
   *
   * Additive: web builds that predate it ignore it. Omitted on entry /
   * timed_close.
   */
  scope: z.enum(['order', 'position']).optional(),
  /**
   * Platform legs attached to a plan order: which **plan order ledger row**
   * they hang on (`conditional_orders.plan_request_id`).
   *
   * These legs are pre-built as `pending` at plan order placement, when the
   * exchange hasn't triggered yet and there's no local `orders` row either —
   * `sourceOrderId` is only filled in once the trigger is claimed back. So the
   * panel's basis for "who owns this leg" is **sourceOrderId first,
   * planRequestId as fallback**, the same rule as engine's activation branch.
   *
   * Omitted = regular attached legs / attach-after legs / standalone trailing
   * orders (they have a source order from the start).
   */
  planRequestId: z.uuid().optional(),
  /**
   * Summary of the plan order above — **the panel's "归属" (Source) column
   * must say which order this protection hangs on**: "BTC-USDT-PERP 跌到
   * 90000 买入时生效" (Effective when BTC-USDT-PERP falls to 90000 and buys).
   * Without it, a pending leg is a row of unexplained "等待触发" (Awaiting
   * trigger) in the list, and users can neither tell what it's waiting for nor
   * decide whether to cancel it.
   *
   * Field names align with `PerpPlanOrder` (same names, same meaning; values
   * taken straight from the ledger's intent snapshot/ack); it's a sub-object
   * because the `trigger` level describes **this leg's own** trigger
   * condition, and the two must be clearly separated on one row. `side` /
   * `triggerDirection` follow PerpPlanOrder's three-state basis: omitted when
   * unreadable, never inventing a direction.
   */
  planOrder: z
    .object({
      triggerPrice: decimal,
      triggerDirection: z.enum(['risesTo', 'fallsTo']).optional(),
      side: z.enum(['buy', 'sell']).optional(),
    })
    .optional(),
  kind: conditionalKind,
  status: conditionalStatus,
  /**
   * Perp tp/sl legs: side of the protected position (spec.positionSide passed
   * through). The panel's "方向" (Side) column writes "平多 / 平空" (Close
   * long / Close short) from it, on the same basis as plan order rows' "开多 /
   * 开空 / 平多 / 平空" — not inferred from kind + trigger.direction
   * (staged/trailing have different direction semantics, and inverting is
   * bound to go wrong; see legBase.positionSide). Omitted on option legs and
   * existing rows.
   */
  positionSide: z.enum(['long', 'short']).optional(),
  /**
   * The view keeps the pre-#1487 shape so web builds cached by the PWA keep
   * reading it: `price` is the line to show — a fixed leg's effective
   * trigger price (`legEffectiveTriggerPrice`), a trailing leg's activation
   * price (`legActivationPrice`, filled in by api even though new trailing
   * specs no longer store it under `trigger`).
   */
  trigger: conditionalTrigger.optional(),
  triggerAt: timestampMs.optional(),
  /**
   * What price to order at after trigger (spec.execution passed through).
   * The panel's "委托价格" (Order price) column prints it.
   *
   * It wasn't carried before, so the panel could only write "读不到"
   * (Unavailable) in that cell — while the fact sat in spec all along:
   * staged/trailing legs are indeed always market, but single-stage legs
   * follow the template's market/limit semantics, and printing "市价"
   * (Market) for all of them is drawing a conclusion on that leg's behalf.
   * Omitted for entry / timed_close and existing rows.
   */
  execution: conditionalExecution.optional(),
  quantity: decimal.optional(), // entry: contracts; tp/sl: ratio %
  /**
   * entry only (#1454): how the order placed on fire is priced — the amend
   * dialog seeds from it. A separate field rather than `execution` above:
   * entry's market execution (`taker_limit`, a GTC at the opposite price that
   * may rest) and a tp/sl leg's market (IOC that must fill) are opposite
   * semantics, and sharing one field invites mixing them up (see
   * entryOrderSnapshot.execution).
   */
  entryOrder: z
    .object({
      priceOption: proPriceOption.optional(),
      customPrice: decimal.optional(),
      execution: z.enum(['limit', 'taker_limit']).optional(),
    })
    .optional(),
  /**
   * When the leg stops being meaningful (option contract expiry). The timed
   * close amend picker caps its range here; absent on rows without one.
   */
  expiresAt: timestampMs.optional(),
  createdAt: timestampMs,
  error: z.string().optional(),
  /**
   * Optimistic lock version: submitted as expectedRevision when the panel
   * amends this leg (the CAS precondition)
   */
  revision: z.number().int().optional(),
  /** Amended (the panel shows an "已修改" (Edited) badge) */
  amendedAt: timestampMs.optional(),
  /**
   * Audit E9: display parameters of trailing TP/SL. A trailing leg's
   * trigger.price is really the **activation price**, which the panel used to
   * display directly as the trigger price. With the activation price and
   * retracement size added, the panel can truthfully distinguish "not
   * activated (waiting for activation price)" from "activated (triggers on X%
   * retracement from the extreme)".
   */
  trailing: conditionalTrailing.optional(),
  /**
   * Audit E9: extreme price tracked by an activated trailing leg (engine
   * runtime state.trailingExtreme)
   */
  trailingExtreme: decimal.optional(),
  /**
   * Fixed quantity basis of a perp leg (in base, see legBase.baseQty). When
   * set, the leg's real protected quantity = baseQty × ratioPct%, and the
   * panel should show the quantity rather than the ratio — standalone
   * trailing orders always write ratioPct='100' with the real quantity in
   * baseQty, and showing only "100%" would misreport partial protection of
   * 0.5 BTC as the whole position.
   */
  baseQty: decimal.optional(),
  /**
   * Quantity basis of attached ratio legs (without `baseQty`; perp and,
   * since #1540, option): source order filled quantity (the engine
   * executor's basis: target quantity = source filled quantity × ratioPct% −
   * quantity this leg already closed).
   * Omitted for legs with `baseQty` and legs whose source order isn't claimed
   * back yet. Seeding the protection-set editor / removing legs on the chart
   * (#1045) needs real coin quantities: seeding by the whole position would
   * turn a 50% leg into a full close.
   */
  sourceFilledQty: decimal.optional(),
  /**
   * Live tp/sl legs (#1679): base qty this leg's child orders already
   * filled. Omitted = nothing closed (or a terminal row: history doesn't
   * size anything).
   */
  closedQty: decimal.optional(),
  /**
   * Live tp/sl legs with a `groupId` (#1679): base qty all tp/sl legs of
   * the group already filled, terminal ones included — the engine's
   * "group closed" (a ratio-100 whole leg closes `base − this`, a staged
   * leg is capped at it, capToGroupRemaining). Without it a staged group's
   * SL read `base × 100%` after TP1 filled, more than the position left.
   * Omitted = nothing closed. Sizing reads it only through web's
   * `platformLegQty`.
   */
  groupClosedQty: decimal.optional(),
  /**
   * Audit W-L2 (2026-09-02): the **effective trigger line** after the
   * breakeven ratchet raised it. Computed by api from the stored row through
   * trailing-line.ts (`legEffectiveTriggerPrice` for fixed legs,
   * `legBreakevenFloor` for trailing legs) — since #1487 the stored state
   * keeps the ratchet's floor in `breakevenFloor`; this view field keeps its
   * name and meaning so web needn't change with the storage split.
   * - Fixed legs: `trigger.price` was already replaced by the effective price;
   *   this is carried only when it **differs from the original trigger
   *   price**, and the panel labels it "保本线" (break-even floor) — otherwise
   *   users see an SL price that doesn't match the strategy parameters and
   *   assume the panel miscalculated;
   * - Trailing legs: `trigger.price` is the activation price and can't be
   *   replaced, so the effective price is given separately here — it's the
   *   only line engine guards before activation, and after activation the
   *   more protective of it and the retracement line is taken (monitor's
   *   breakeven floor). It used to be dropped entirely, and the panel
   *   computed the retracement line from the extreme only, showing an SL
   *   level worse than where it would actually trigger.
   */
  effectiveTriggerPrice: decimal.optional(),
  /**
   * #1511: the breakeven ratchet's floor under a **fixed** SL leg, read-only
   * (`legBreakevenFloor`; engine-owned `state.breakevenFloor`). Carried
   * whenever the ratchet has run, including when the user's own price is
   * tighter and the floor isn't the line in effect: editors need it to warn
   * that a new stop on the worse side of it won't take effect (it would be
   * held at the floor). Trailing legs keep using `effectiveTriggerPrice` for
   * their floor; legacy-shape fixed rows have no readable floor and omit it.
   *
   * Named apart from the state field on purpose: it's a view copy, never a
   * write (tests/tpsl-breakeven-floor-guard.test.ts keeps every
   * `breakevenFloor:` literal out of api).
   */
  breakevenFloorPrice: decimal.optional(),
  /**
   * #1511: the user's own trigger price (`spec.trigger.price`) of a fixed
   * leg that has a `breakevenFloorPrice`. `trigger.price` above is the line
   * in effect, so when the floor governs the user's price would otherwise be
   * invisible — and an amend that "didn't take" (a stop moved below the
   * floor) looks like a bug. The panel shows both numbers from this.
   */
  userTriggerPrice: decimal.optional(),
  /**
   * SL leg has breakeven on (raised to entry price ± fee rate after the first
   * TP stage fills). The protection-set editor (#958) seeds the "保本"
   * (Breakeven) checkbox from it — without it, opening and resubmitting
   * unchanged would turn off the user's breakeven.
   */
  breakevenAfterTp: z.boolean().optional(),
  /**
   * `spec.breakevenMode` passed through (#2232): the editors seed the
   * ladder switch from it, as they seed the breakeven box from
   * `breakevenAfterTp`.
   */
  breakevenMode: z.literal('ladder').optional(),
  /**
   * Live ladder legs (#2232): the rung the stop was last moved for
   * (`state.ladderRungApplied`), so the panel can say "moved for TP2".
   */
  ladderRungApplied: z.number().int().positive().optional(),
  /**
   * Live ladder stops (#2244): every rung of the position as the ratchet
   * reads them (`ladderRungsOf` over the leg's group: its fixed TP legs with
   * "filled" = real fills, plus the rungs carried from earlier groups). The
   * chart previews "after the next TP, the stop moves to X" from these with
   * `ladderNextTarget` — the filled TP legs aren't on the chart any more, so
   * without this the preview would miss a rung that just filled.
   */
  ladderRungs: z
    .array(z.object({ price: decimal, filled: z.boolean() }))
    .optional(),
  /**
   * Live ladder stops (#2244): the price the ladder measures rungs from
   * (`spec.anchorPremium`, the position's entry as of the last submit /
   * fill re-anchor) — the same anchor engine orders the rungs by.
   */
  ladderAnchorPrice: decimal.optional(),
  /**
   * The breakeven backstop leg (#1488, spec.role passed through). It is part
   * of the breakeven rule, not a stop the user set: the protection editor
   * must not seed it as a user leg, and before the first TP fill it has no
   * `trigger` (dormant — "effective after the first take-profit"). Web
   * builds that predate the field show it as a 100% stop-loss.
   */
  role: z.literal('breakevenBackstop').optional(),
  /**
   * Live backstop rows only (#1539 re-review B): `true` = it can never be
   * armed any more (`breakevenBackstopRetired` — dormant, and no TP of its
   * group can still fill); engine's orphan sweep reaps it shortly. Omitted =
   * it still has a job: armed (the stop of the remaining position) or
   * awaiting TP1. The protection editors read it to keep breakeven on while
   * such a backstop guards the position after the user's own stop filled,
   * and the perp editor to keep the set on the platform carrier; the answer
   * is computed server-side by the one rule, never re-derived in web.
   */
  backstopRetired: z.literal(true).optional(),
  /**
   * Live tp/sl rows (#1539 re-review B): `true` = this leg says a TP of its
   * position already filled — the server's own answer (api `tpFilledRows`,
   * the rule behind `positionTpAlreadyFilled`). The protection editors OR it
   * over the position's legs into the breakeven blocker's `tpFilled`, so the
   * box they offer is the one the server accepts; never inferred from an
   * armed backstop or a floor on the web side.
   */
  breakevenTpFilled: z.literal(true).optional(),
});
export type ConditionalOrderView = z.infer<typeof conditionalOrderView>;
