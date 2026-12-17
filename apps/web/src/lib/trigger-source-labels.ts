import {
  type EntryTriggerSource,
  entryTriggerSource,
  type OptionTriggerPriceSource,
  templateTriggerPriceSource,
} from '@hoko/schemas';
// Relative path rather than `@/i18n`: the repo-root tests/ import this table
// directly, and `bun test` can't resolve vite's paths alias (same as
// lib/conditional-rows.ts)
import { t } from '../i18n';
import { IS_PAPER_MODE } from './paper-mode';

/**
 * Names and descriptions of option trigger price sources, **in this one place
 * only** (Discussion #294 / Issue #298).
 *
 * The same concept used to go by three sets of names across three entry
 * points, with mapping tables scattered over seven files, and in two places
 * the name didn't match the reality:
 *
 * - The "标记价" (mark price) in the plan-order dropdown was actually the mark
 *   price of **the corresponding perpetual contract** (back then api's
 *   `ENTRY_SOURCE_MAP` mapped it to `{ source: 'perp', basis: 'mark' }`);
 *   users on the options panel read it as the option's own fair premium,
 *   while what moved was the underlying price track.
 * - The `premium` source, called "权利金价格" (premium price) in TP/SL and
 *   "期权最新价" (option last price) in plan orders, is in the engine actually
 *   **mark price first, last trade only as a fallback** (settled by audit H9:
 *   on illiquid strikes last may be a trade from hours ago, and the stop line
 *   would never be reached; see premiumPrice in
 *   apps/engine/src/conditional-orders/monitor.ts). The creation-side
 *   reference price, position valuation and the panel's "标记价" (mark price)
 *   tier all use it too. So `premium` is called **option mark price** here —
 *   the label is corrected to the real behavior, with semantics and existing
 *   data untouched (the trigger source lives in the conditional_orders.spec
 *   jsonb, no migration needed).
 *
 * ## Four items; both entry points share one table, just in different order
 *
 * Plan orders: underlying index price, underlying last price, option mark
 * price, option last price (default underlying index price);
 * TP/SL: option last price, option mark price, underlying index price,
 * underlying last price (premium axis first, default option mark price —
 * consistent with the engine's actual behavior today).
 *
 * ## The three retired values must still be **displayed**, just no longer
 * **selectable**
 *
 * - `spot` (TP/SL templates): the same number as `underlying` (underlying USD
 *   index, measured on both exchanges); listing both side by side makes users
 *   think switching source moves the trigger line, so it's displayed directly
 *   as "标的指数价" (underlying index price).
 * - `mark` (plan orders) and `perp_mark` (TP/SL): both are the corresponding
 *   perp's mark price. The user's call to retire them: once "期权标记价"
 *   (option mark price) exists, two "标记价" (mark price) side by side only
 *   confuse, and it differs from the underlying index price only by the
 *   basis. Existing legs / templates keep working, and lists and prefills
 *   still print "标的标记价" (underlying mark price).
 *
 *   The plan-order `mark` was later removed from the **request layer** too
 *   (#308): after leaving the dropdown it could only come in via hand-crafted
 *   requests. The TP/SL `perp_mark` was **not** removed — existing templates
 *   must be able to open, display and trigger, and it's still a valid value
 *   of `templateTriggerPriceSource`. Don't conflate the two.
 *
 * ## `premium_last` (option last price) is added to the schema by #297
 *
 * The table has this row first, and the dropdowns decide whether to show it
 * **by whether the schema already includes that enum value**
 * (`planTriggerSources()` / `tpslTriggerSources()`): hidden before #297 merges,
 * and no change needed here after. Don't hard-code four items — hard-coding
 * means "selectable in the dropdown, 422 from the server".
 */
export type OptionSourceId = 'underlying' | 'perp' | 'premium' | 'premium_last';

export interface TriggerSourceEntry {
  id: OptionSourceId;
  label: string;
  tip: string;
}

/**
 * Copy table. Running `t()` once at module evaluation is enough: switching
 * language does a full page reload (see i18n/index.ts), so the in-process
 * language never changes.
 */
export const OPTION_TRIGGER_SOURCES: Record<
  OptionSourceId,
  TriggerSourceEntry
> = {
  underlying: {
    id: 'underlying',
    label: t('tpsl-underlying-index-price'),
    tip: t('tpsl-underlyings-usd-index-price-weighted-across'),
  },
  perp: {
    id: 'perp',
    label: t('tpsl-underlying-last-price'),
    tip: t('tpsl-matching-perpetuals-last-traded-price-spot'),
  },
  premium: {
    id: 'premium',
    label: t('tpsl-option-mark-price'),
    tip: t('tpsl-exchanges-model-derived-fair-premium-contract'),
  },
  premium_last: {
    id: 'premium_last',
    label: t('tpsl-option-last-price'),
    tip: t('tpsl-option-contracts-own-last-traded-price'),
  },
};

/**
 * Plan-order entry order (underlying axis first, default `index` = underlying
 * index price)
 */
const PLAN_ORDER: readonly OptionSourceId[] = [
  'underlying',
  'perp',
  'premium',
  'premium_last',
];
/**
 * TP/SL entry order (premium axis first, default `premium` = option mark
 * price)
 */
const TPSL_ORDER: readonly OptionSourceId[] = [
  'premium_last',
  'premium',
  'underlying',
  'perp',
];

/**
 * Table id → plan-order request value (`entryTriggerSource`). The request
 * layer has historically used the short names index / last (api maps them to
 * the snapshot layer's source when storing); the request protocol isn't
 * changed here, only translated. The retired `mark` was removed from the
 * request layer (#308), so this table and that enum now map one to one.
 */
const ENTRY_VALUE_OF: Record<OptionSourceId, string> = {
  underlying: 'index',
  perp: 'last',
  premium: 'premium',
  premium_last: 'premium_last',
};

/**
 * What paper offers (epic #1997, decided with the user): the option's own
 * mark and last only, for TP/SL and plan-order entries alike. The
 * underlying-index and perp sources stay out until paper trading has been
 * run against them; a leg that came in some other way still displays (the
 * labels below cover every value). Keyed off the trading mode, not the host
 * (epic #2346): a live host switched to paper sends these orders to the
 * same paper api, which accepts the same set.
 */
const PAPER_OPTION_SOURCES: ReadonlySet<OptionSourceId> = new Set([
  'premium',
  'premium_last',
]);

function isEntryValue(v: string): v is EntryTriggerSource {
  return (entryTriggerSource.options as readonly string[]).includes(v);
}

/**
 * Whether the schema accepts this TP/SL trigger source. Dropdown visibility
 * depends on it (`tpslTriggerSources`), and so does folding a card's source
 * back into a request value —
 * `premium_last` isn't in the enum before #297 merges, and a hard-coded table
 * would produce "selectable in the UI / 422 on submit", or the reverse, "a
 * value on the leg that can't be sent back".
 */
export function isTpslTriggerSource(v: string): v is OptionTriggerPriceSource {
  return (templateTriggerPriceSource.options as readonly string[]).includes(v);
}

/**
 * Plan-order dropdown items: in PLAN_ORDER, showing only request values the
 * schema accepts. The returned `id` is already the request value (`index` /
 * `last` / `premium` / …), stored directly by the form.
 */
export function planTriggerSources(paper: boolean = IS_PAPER_MODE): {
  id: EntryTriggerSource;
  label: string;
  tip: string;
}[] {
  const out: { id: EntryTriggerSource; label: string; tip: string }[] = [];
  for (const key of PLAN_ORDER) {
    if (paper && !PAPER_OPTION_SOURCES.has(key)) continue;
    const id = ENTRY_VALUE_OF[key];
    if (!isEntryValue(id)) continue;
    const { label, tip } = OPTION_TRIGGER_SOURCES[key];
    out.push({ id, label, tip });
  }
  return out;
}

/**
 * The pro order form's plan-order trigger source before the user picks one:
 * the underlying index first, except in paper mode, which offers the
 * option's own mark / last only (`PAPER_OPTION_SOURCES`). Next to
 * `planTriggerSources` so the default is always one of the items shown.
 */
export function defaultPlanTriggerSource(
  paper: boolean = IS_PAPER_MODE,
): EntryTriggerSource {
  return paper ? 'premium' : 'index';
}

/**
 * Options for each TP/SL entry point (custom form / new leg in the modify
 * dialog / both template forms): in TPSL_ORDER, showing only values the
 * schema accepts. The type intersection lets it feed `RuleSource[]` directly
 * (which has no `spot`, and this table never yields `spot`).
 */
export function tpslTriggerSources(
  paper: boolean = IS_PAPER_MODE,
): (OptionTriggerPriceSource & OptionSourceId)[] {
  const out: (OptionTriggerPriceSource & OptionSourceId)[] = [];
  for (const id of TPSL_ORDER) {
    if (paper && !PAPER_OPTION_SOURCES.has(id)) continue;
    if (isTpslTriggerSource(id)) out.push(id);
  }
  return out;
}

/**
 * Retired but still displayed legacy values. `spot` is the same number as the
 * underlying index price and uses the same name; `perp_mark` is the
 * corresponding perp's mark price. Display only, ever — never add them back
 * to any dropdown.
 *
 * Both are source codes **on TP/SL legs / templates**. The synonymous plan
 * order `mark` isn't here: its request-layer enum value was removed (#308),
 * and existing plan orders are stored as `(perp, basis:'mark')`, displayed by
 * folding through `optionSourceOfTrigger` into `perp_mark` and then looking
 * up this table.
 */
const LEGACY_LABEL: Record<'spot' | 'perp_mark', () => string> = {
  spot: () => OPTION_TRIGGER_SOURCES.underlying.label,
  perp_mark: () => t('tpsl-underlying-mark-price-perp-mark'),
};

/**
 * Descriptions of those two retired values. Name and description must move
 * together — an existing leg's ⓘ is the only place the user can read "what
 * this leg actually triggers on", and "标的标记价" (underlying mark price) is
 * exactly the item most easily read as the option's own mark price (the
 * reason it was retired; see the file header).
 */
const LEGACY_TIP: Record<'spot' | 'perp_mark', () => string> = {
  spot: () => OPTION_TRIGGER_SOURCES.underlying.tip,
  perp_mark: () => t('tpsl-mark-price-corresponding-perpetual-contract-not'),
};

/**
 * When a form **prefills**, fold legacy `spot` into `underlying`: the two are
 * the same number, and `spot` isn't in the dropdown — without folding, either
 * the Select faces a value not in its list and prints blank, or it's appended
 * to the list, showing two "标的指数价" (underlying index price) side by side.
 * After folding, saving writes back `underlying`, and the triggering price
 * track doesn't change one bit (the ruling in Discussion #260), so it doesn't
 * count as a source switch.
 *
 * `perp_mark` is **not folded**: it's a different price track (the
 * corresponding perp's mark price, one basis away from the index price), and
 * folding it into any item is a silent source switch; each form appends it
 * under its old name for display (`sourceOptionsFor`). All three forms
 * (custom / v3 template / old template) go through this one place.
 */
export function foldLegacyOptionSource<T extends string>(
  src: T,
): Exclude<T, 'spot'> | 'underlying' {
  return src === 'spot' ? 'underlying' : (src as Exclude<T, 'spot'>);
}

/**
 * Engine-level trigger condition `(source, basis)` → **the source id on forms
 * and cards** (option side).
 *
 * The amend dialog uses it when seeding a managed leg into a draft, and
 * `labelOf` uses it when printing names — so **the same leg printing the same
 * source name in three places — the managed row in "当前委托" (Open orders),
 * the amend dialog prefill, and the expired row in order history** — is
 * guaranteed by construction, not by each place's diligence.
 *
 * Each entry point writing its own switch can't hold, and the failure is hard
 * to see: once `premium_last` falls into `default: 'premium'`, a leg judged
 * by the option's own trade price prints "期权最新价" (option last price) in
 * the list and "期权标记价" (option mark price) in the amend dialog; one
 * confirm click and the rebind really moves it onto the mark price track —
 * both tracks share the axis and anchor, the back-computed percentages are
 * identical, and nothing looks wrong in the UI (a silent source switch like
 * #267).
 *
 * **`basis` only qualifies the `perp` source** (`perp + 'mark'` = underlying
 * mark price). `spot` / `underlying` are the underlying index themselves;
 * early versions gave them `basis:'index'` (see the comment on
 * `conditionalTrigger.basis` and commit 5da9778), which is redundancy, not
 * another track — treating basis as authoritative unconditionally would print
 * such legacy rows with the perp leg's short name "指数价" (index price),
 * mismatching the "标的指数价" (underlying index price) of other underlying
 * legs in the same table.
 *
 * Unknown source codes return `undefined`: don't invent a source, and don't
 * decide a default for the caller.
 */
export function optionSourceOfTrigger(
  trigger?:
    | { source: string; basis?: 'index' | 'mark' | undefined }
    | undefined,
): OptionSourceId | 'perp_mark' | undefined {
  if (!trigger) return undefined;
  const { source, basis } = trigger;
  if (source === 'underlying' || source === 'spot') return 'underlying';
  if (source === 'perp') return basis === 'mark' ? 'perp_mark' : 'perp';
  if (source === 'premium' || source === 'premium_last') return source;
  return undefined;
}

/**
 * `triggerPriceSource` on a TP/SL rule (including legacy spot / perp_mark) →
 * display name. Unknown values pass through as is — don't invent a name that
 * covers up a leg the engine can't compute a value for.
 */
export function optionSourceLabel(src: string): string {
  if (src in OPTION_TRIGGER_SOURCES)
    return OPTION_TRIGGER_SOURCES[src as OptionSourceId].label;
  if (src === 'spot' || src === 'perp_mark') return LEGACY_LABEL[src]();
  return src;
}

/**
 * Source on a TP/SL rule → **description** (the copy of the ⓘ to the right of
 * the dropdown, Issue #295).
 *
 * Same table and same legacy-value handling as `optionSourceLabel`: name and
 * description are two faces of one source; maintaining them in two places
 * ends with "the UI prints the new name while ⓘ still explains the old
 * basis" — and two of these four items (underlying index price / underlying
 * last price) can only be told apart, as to which price track moves, by this
 * description.
 *
 * Unknown values return `undefined` (the caller shows no ⓘ): don't invent a
 * description that covers up a leg the engine can't compute a value for.
 */
export function optionSourceTip(src: string): string | undefined {
  if (src in OPTION_TRIGGER_SOURCES)
    return OPTION_TRIGGER_SOURCES[src as OptionSourceId].tip;
  if (src === 'spot' || src === 'perp_mark') return LEGACY_TIP[src]();
  return undefined;
}

/**
 * Plan-order **request value** → display name. Only for the pre-order
 * acceptance dialog / estimate rows (printing what the user has selected in
 * the form right now), not for existing orders.
 *
 * The retired `mark` gets **no branch** here (removed along with #308): it
 * never appears in existing data in request-value form — plan orders are
 * stored as `(source:'perp', basis:'mark')`, and the list / amend prefill /
 * order-history expired rows all go through `labelOf`, where "标的标记价"
 * (underlying mark price) prints as usual.
 */
export function entrySourceLabel(src: string): string {
  for (const key of PLAN_ORDER) {
    if (ENTRY_VALUE_OF[key] === src) return OPTION_TRIGGER_SOURCES[key].label;
  }
  return src;
}

/**
 * Short names for the perp leg's own three sources and the order-book
 * placeholder. The perp three match the wording of the perp panel's
 * `sourceLabel` ("最新价 / 标记价 / 指数价" (last / mark / index price),
 * without "标的" (underlying) — it is this contract).
 */
type PerpLegSource =
  | 'last'
  | 'mark'
  | 'index'
  | 'bid'
  | 'ask'
  | 'askbid'
  | 'mid';
const PERP_LEG_LABEL: Record<PerpLegSource, () => string> = {
  last: () => t('perp-last-price'),
  mark: () => t('order-mark-price'),
  index: () => t('perp-index-price'),
  bid: () => t('order-best-bid-price'),
  ask: () => t('order-best-ask-price'),
  askbid: () => t('tpsl-opposite-price'),
  mid: () => t('tpsl-mid-price'),
};
function isPerpLegSource(v: string): v is PerpLegSource {
  return v in PERP_LEG_LABEL;
}

/**
 * Engine-level trigger condition `(source, basis)` → display name, covering
 * both the option and perp source sets: the order-history column is
 * cross-product, and perp legs' `last` / `mark` without a mapping would show
 * raw English codes in the UI (a row "触发 mark ≤ 72000" (trigger mark ≤
 * 72000) was actually seen).
 *
 * `basis` means different things in the two product types, so dispatch by
 * source family first, then consider basis: a perp leg's basis is **this
 * contract's** price basis (one of last/mark/index); an option leg's
 * `(source, basis)` is a pair, `perp + 'mark'` = underlying mark price
 * (looking only at source would print a mark-judged leg as "标的最新价"
 * (underlying last price)), while the `basis:'index'` carried by
 * `spot`/`underlying` is redundant. The option-side mapping is shared with
 * the amend dialog prefill via `optionSourceOfTrigger`, so names agree by
 * construction.
 */
export function labelOf(trigger: {
  source: string;
  basis?: 'index' | 'mark' | undefined;
}): string {
  // The perp leg's own source family: `basis` here is **this contract's**
  // price basis, not the option side's "(source, basis) pair"; each takes
  // its own branch
  if (isPerpLegSource(trigger.source)) {
    if (trigger.basis === 'mark') return PERP_LEG_LABEL.mark();
    if (trigger.basis === 'index') return PERP_LEG_LABEL.index();
    return PERP_LEG_LABEL[trigger.source]();
  }
  // Option side: same mapping as the amend dialog prefill, so the names in
  // both places are equal by construction (Issue #299)
  const id = optionSourceOfTrigger(trigger);
  // Unknown source codes pass through as is — don't invent a name that covers
  // up a leg the engine can't compute a value for
  return id ? optionSourceLabel(id) : optionSourceLabel(trigger.source);
}

/**
 * Description version of `labelOf`: the same dispatch, for the ⓘ to the right
 * of the source dropdown (Issue #295).
 *
 * **Must share the single `optionSourceOfTrigger` dispatch with `labelOf`**,
 * otherwise one leg could "print name A while ⓘ explains B" — worse than no
 * description, since users would rely on the ⓘ to understand which track the
 * line hangs on.
 *
 * The perp leg's own three sources (this contract's last / mark / index
 * price) return `undefined`: they're common-sense short names on the perp
 * panel with no "name doesn't match reality" problem, so no ⓘ is needed
 * (option cards and perp cards are the same component; without this
 * dispatch the option basis would be explained on perp legs).
 */
export function tipOf(trigger: {
  source: string;
  basis?: 'index' | 'mark' | undefined;
}): string | undefined {
  if (isPerpLegSource(trigger.source)) return undefined;
  const id = optionSourceOfTrigger(trigger);
  return optionSourceTip(id ?? trigger.source);
}
