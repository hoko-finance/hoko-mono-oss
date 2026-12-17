import type {
  ConditionalSpec,
  OptionAdhocTemplateCreate,
  OptionPanelTpslSummary,
  OptionRefSource,
  PerpAdhocTemplateCreate,
  PerpRulesLowerReason,
  PerpRulesSizing,
  PerpTriggerPriceType,
  RulesStrategyShape,
  TpslTemplate,
  TpslTemplateUpsert,
} from '@hoko/schemas';
import {
  CONDITIONAL_LIMIT_TTL_MINUTES,
  isBreakevenBackstop,
  isPremiumAxisSource,
  optionAxisFavorableUp,
  PERP_SINGLE_LEG_TRIGGER_SOURCE,
  perpLegUp,
  perpRulesCover,
  perpRulesNeedLeverage,
  perpRulesNeedNotional,
  perpRulesShape,
  perpRuleTriggerSources,
  planStoredOptionStrategy,
  planStoredPerpStrategy,
} from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import {
  backstopPlanned,
  ruleListBackstopPlanned,
  stopUncoveredText,
} from '@/lib/breakeven-backstop';
import { perpSubLotStagesOf } from '@/lib/perp-sub-lot';
import {
  optionLegPnl,
  perpLegPnl,
  type TpslLegSpec,
} from '@/lib/tpsl-preview-pnl';
import {
  describeTemplate,
  optionTemplateShape,
  type PlacedSideShape,
  sideFacets,
  sizeOf,
  stageExecution,
  stageLimitMark,
} from '@/lib/tpsl-summary';
import { optionSourceLabel } from '@/lib/trigger-source-labels';

/** TP/SL strategy list (GET /templates), default strategy pinned first */
export function useTpslTemplates() {
  return useQuery({
    queryKey: ['tpsl-templates'],
    queryFn: async ({ signal }) => {
      const res = await api.templates.$get(undefined, queryInit(signal));
      if (!res.ok) throw new Error(t('tpsl-failed-load-tp-sl-strategies'));
      return res.json();
    },
  });
}

/**
 * Shared by writes: refresh the list after both success and failure, so the
 * user sees the real state on partial success
 */
function useInvalidateTemplates() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['tpsl-templates'] });
  };
}

/**
 * Audit A4: the server's risk rules are stricter than the frontend form (e.g.
 * "PnL-ratio TP + trailing stop"), so a 400 must surface the specific reason
 * the server gave — translating everything into "请稍后重试" (please retry
 * later) leaves users stuck in a loop where no number of retries saves it and
 * they never see why.
 */
// Only `json()`, not the whole `Response`: Bun 1.4.4's types add a Bun-only
// `textStream()` to the global Response (they reach this compile through
// @hoko/api), and Hono's ClientResponse doesn't have it, so passing `res`
// from `api.templates.$post` stopped typechecking
async function validationMessage(res: Pick<Response, 'json'>): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown };
    if (typeof body.message === 'string' && body.message) return body.message;
  } catch {
    // The response body isn't the expected JSON: fall back to generic copy
  }
  return t('tpsl-validation-failed-check-strategy-settings');
}

/** Create a strategy (POST /templates, version = 1) */
export function useCreateTpslTemplate() {
  const invalidate = useInvalidateTemplates();
  return useMutation({
    mutationKey: ['tpsl_template_create'],
    mutationFn: async (input: TpslTemplateUpsert) => {
      const res = await api.templates.$post({ json: input });
      if (res.status === 409)
        throw new Error(t('tpsl-strategy-limit-reached-50'));
      if (res.status === 400) throw new Error(await validationMessage(res));
      if (!res.ok)
        throw new Error(t('tpsl-failed-save-strategy-please-try-again'));
      return res.json();
    },
    onSettled: invalidate,
  });
}

/**
 * The 24h count of new one-off strategies hit the limit (server 409
 * too_many_adhoc_templates, Issue #468). Must not fall to "请稍后重试" (please
 * retry later): retrying only keeps returning 409, and the user needs to know
 * to take another route (saved strategies). Change the number together with
 * api's MAX_ADHOC_TEMPLATES_PER_24H.
 */
const ADHOC_QUOTA_MESSAGE = () => t('tpsl-custom-tp-sl-limit-reached-past');

/**
 * Create a one-off strategy (Issue #444): the server reuses an existing row
 * for identical rules, and the returned id can be used directly to place the
 * order. **Doesn't refresh the strategy list** — such rows aren't in the
 * list.
 */
export function useCreatePerpAdhocTemplate() {
  return useMutation({
    mutationKey: ['tpsl_template_adhoc'],
    mutationFn: async (input: PerpAdhocTemplateCreate) => {
      const res = await api.templates.adhoc.$post({ json: input });
      if (res.status === 400) throw new Error(await validationMessage(res));
      if (res.status === 409) throw new Error(ADHOC_QUOTA_MESSAGE());
      if (!res.ok) throw new Error(t('tpsl-failed-save-tp-sl-please-try'));
      return res.json();
    },
  });
}

/**
 * Options version (Issue #455): `POST /templates/adhoc/option`, otherwise the
 * same as above
 */
export function useCreateOptionAdhocTemplate() {
  return useMutation({
    mutationKey: ['tpsl_template_adhoc_option'],
    mutationFn: async (input: OptionAdhocTemplateCreate) => {
      const res = await api.templates.adhoc.option.$post({ json: input });
      if (res.status === 400) throw new Error(await validationMessage(res));
      if (res.status === 409) throw new Error(ADHOC_QUOTA_MESSAGE());
      if (!res.ok) throw new Error(t('tpsl-failed-save-tp-sl-please-try'));
      return res.json();
    },
  });
}

/**
 * Edit a strategy (PUT /templates/:id, version + 1, historical orders
 * attributed to the old version)
 */
/**
 * Editing a strategy = **new orders only** (in-flight orders untouched). To
 * sync in-flight orders use `propagate-with-edit` (see lib/tpsl-propagate).
 *
 * `expectedVersion` is **required**: the server doesn't accept blind writes
 * (concurrent edits would lose updates, and the propagation chain's reasoning
 * "the rules frozen by the run = the rules the user saw" depends entirely on
 * it). On a 409, prompt to refresh and redo; **no auto-retry** — the rules may
 * have been changed by someone else into something different.
 */
export function useUpdateTpslTemplate() {
  const invalidate = useInvalidateTemplates();
  return useMutation({
    mutationKey: ['tpsl_template_update'],
    mutationFn: async (vars: {
      id: string;
      input: TpslTemplateUpsert;
      expectedVersion: number;
    }) => {
      const res = await api.templates[':id'].$put({
        param: { id: vars.id },
        json: { ...vars.input, expectedVersion: vars.expectedVersion },
      });
      if (res.status === 404)
        throw new Error(t('tpsl-strategy-no-longer-exists'));
      if (res.status === 400) throw new Error(await validationMessage(res));
      if (res.status === 409) {
        throw new Error(t('tpsl-strategy-changed-elsewhere-refresh-try-again'));
      }
      if (res.status === 428)
        throw new Error(t('tpsl-page-out-date-refresh-try-again'));
      if (!res.ok)
        throw new Error(t('tpsl-failed-save-strategy-please-try-again'));
      return res.json();
    },
    onSettled: invalidate,
  });
}

/**
 * Delete a strategy (DELETE /templates/:id, soft delete, keeps order
 * attribution)
 */
export function useDeleteTpslTemplate() {
  const invalidate = useInvalidateTemplates();
  return useMutation({
    mutationKey: ['tpsl_template_delete'],
    mutationFn: async (id: string) => {
      const res = await api.templates[':id'].$delete({ param: { id } });
      if (res.status === 404)
        throw new Error(t('tpsl-strategy-no-longer-exists'));
      if (!res.ok)
        throw new Error(t('tpsl-failed-delete-strategy-please-try-again'));
    },
    onSettled: invalidate,
  });
}

/**
 * Set as default (POST /templates/:id/default, only one default per user)
 */
export function useSetDefaultTpslTemplate() {
  const invalidate = useInvalidateTemplates();
  return useMutation({
    mutationKey: ['tpsl_template_default'],
    mutationFn: async (id: string) => {
      const res = await api.templates[':id'].default.$post({ param: { id } });
      if (res.status === 404)
        throw new Error(t('tpsl-strategy-no-longer-exists'));
      if (!res.ok)
        throw new Error(t('tpsl-failed-set-default-strategy-please-try'));
    },
    onSettled: invalidate,
  });
}

// ---------- Near expiry · premium trigger-source decay warning ----------
// (shared by the order panel and dialogs)

/**
 * premium is the default trigger source, and the premium is a nonlinear
 * function of the underlying price, IV and time to expiry — near expiry pure
 * theta decay alone can push the premium through the stop line without any
 * adverse move in the underlying. This is the option stop-loss pitfall
 * non-professional users most easily step into; offering a "switch source"
 * option isn't enough, it must be said to their face while there's still time
 * to change (when choosing / rebinding a strategy). 48 hours is an empirical
 * threshold where the slope steepens; the copy is advisory, not blocking.
 */
export const PREMIUM_DECAY_WARN_HOURS = 48;

/**
 * Whether an option template has a side triggered on the **premium axis**
 * (a rule without a source means premium). Both option mark price and
 * option last price count: theta decay presses the premium itself, and both
 * tracks get pressed by it.
 */
export function rulesUsePremiumSource(
  tpl: Pick<TpslTemplate, 'optionRules'>,
): boolean {
  const shape = optionTemplateShape(tpl);
  if (!shape) return false;
  return (['tp', 'sl'] as const).some(
    (side) =>
      shape[side].mode !== 'none' && isPremiumAxisSource(shape.sources[side]),
  );
}

/**
 * Whole hours to expiry (rounded up); undefined when outside the warning
 * window (or expiry unknown / already expired)
 */
function hoursLeftInWarnWindow(
  expiryTs: number | undefined,
): number | undefined {
  if (expiryTs === undefined) return undefined;
  const msLeft = expiryTs - Date.now();
  if (msLeft <= 0 || msLeft > PREMIUM_DECAY_WARN_HOURS * 3600e3)
    return undefined;
  return Math.ceil(msLeft / 3600e3);
}

/**
 * Warning copy near expiry; undefined when outside the window (or expiry
 * unknown / already expired)
 */
export function premiumDecayWarning(
  expiryTs: number | undefined,
): string | undefined {
  const hours = hoursLeftInWarnWindow(expiryTs);
  if (hours === undefined) return undefined;
  return t('tpsl-contract-expires-under-hours-hours-premium', { hours });
}

/**
 * Near-expiry notice for **live legs**. premiumDecayWarning above appears
 * when the user can still change their mind (choosing / rebinding a
 * strategy); here the target is SL legs already being monitored — the user
 * has no form to fill right now, so the tone changes from "建议改用" (consider
 * switching to) to "可换绑" (can rebind), without presuming a single order (a
 * position row may aggregate several orders). The badge goes into the panel
 * row (a whole paragraph won't fit), the detail into title / the dialog body.
 */
export function premiumDecayInForceNotice(
  expiryTs: number | undefined,
): { badge: string; detail: string } | undefined {
  const hours = hoursLeftInWarnWindow(expiryTs);
  if (hours === undefined) return undefined;
  return {
    badge: t('tpsl-expires-hours-h-stop-may-fire', { hours }),
    detail: t('tpsl-contract-expires-under-hours-hours-premium-decays', {
      hours,
    }),
  };
}

/**
 * Whether the panel summary has premium-triggered stop-loss protection **not
 * yet triggered** — the criterion for the live-leg near-expiry notice. SL
 * only: decay misfires hit stop-losses (triggering an early exit), while TP
 * just becomes harder to trigger, not a misfire. Triggered in-flight
 * (inFlightChild) and terminal legs don't count — triggering already
 * happened, a notice is pointless. Exchange-side attached counts as managed
 * (the only form that can be placed natively is single-tier premium, and it
 * can't be changed from here, so the user needs to know all the more).
 */
export function summaryHasPremiumSlExposure(
  s: OptionPanelTpslSummary | undefined,
): boolean {
  if (!s) return false;
  const sl = s.currentRules?.stopLoss;
  if (!sl || !isPremiumAxisSource(sl.triggerPriceSource ?? 'premium'))
    return false;
  return (
    s.exchangeAttached === true ||
    s.legs.some(
      (l) =>
        l.kind === 'sl' && (l.status === 'pending' || l.status === 'active'),
    )
  );
}

/**
 * Managing expectations for limit execution: what rests after triggering is a
 * limit order; after it's canceled on expiry, the engine's
 * rearmAfterLegExpired revives the leg and, if the price is still beyond the
 * line, re-places at the new price — no chasing, no switch to market
 * (CONDITIONAL_LIMIT_TTL_MINUTES shares its source with the engine). This
 * sentence used to say "canceled and not re-placed", the old wording from
 * before rearm was added (go-live audit #1, 2026-08-28). In extreme markets
 * a stop-loss may not fill — an objective constraint because exchanges don't
 * support true market orders for options, and users should know the cost
 * before choosing limit execution.
 */
export const LIMIT_EXEC_TTL_NOTE = t(
  'tpsl-limit-executed-leg-rests-limit-order',
  { CONDITIONAL_LIMIT_TTL_MINUTES },
);

/**
 * Whether an option template has limit-executed legs: a whole-leg limit
 * rule, or any limit tier among staged ones (TP tiers, Issue #730). Trailing
 * is always market after triggering, so it doesn't count. Staged limit tiers
 * share the execution path of single-tier limit legs (platform-side GTC
 * limit order + cancel on TTL expiry, revive and re-place), so that TTL note
 * holds for them too.
 */
export function rulesUseLimitExec(
  tpl: Pick<TpslTemplate, 'optionRules'>,
): boolean {
  const shape = optionTemplateShape(tpl);
  return (['tp', 'sl'] as const).some((side) => {
    const sh = shape?.[side];
    return sh?.mode === 'single'
      ? sh.rule.exec === 'limit'
      : sh?.mode === 'staged' && sh.stages.some((r) => r.exec === 'limit');
  });
}

// ---------- Shape and coverage of the rule-list format ----------
// (the kind stored by template-form-v3-sheet's perp strategies)

/**
 * A perp template's verdict and side shapes — the same `perpRulesShape` as
 * the server's resolvePerpTemplate. Preview, carrier decision and usability
 * decision all take their shape from here; don't each read the rules
 * separately. A template without a rule list (the retired single-leg format,
 * #1491 phase ④) reads as an empty strategy, the same as the server's
 * readers (which also refuse to place an order with it).
 *
 * `sizing`: this order's parameters — ROE needs leverage (#924), PnL amount
 * needs notional value = size × anchor price (#927). Needed but not given →
 * `sizing_required`. Callers that compute prices from the shapes' **values**
 * (preview) pass it; the ones looking only at shape (carrier, leg count,
 * usability) leave it out and get placeholder parameters (1x, notional 1) —
 * conversion doesn't change shape, so the values then **can't** be used to
 * compute prices. That keeps strategies with these two bases usable where
 * "this order's" parameters aren't known (the strategy page, the attach
 * dialog).
 */
export function perpTemplateShape(
  tpl: TpslTemplate,
  sizing: PerpRulesSizing = { leverage: 1, notional: 1 },
):
  | ({ ok: true; triggerSource: PerpTriggerPriceType } & RulesStrategyShape)
  | { ok: false; reason: PerpRulesLowerReason } {
  if (!tpl.rules) {
    return {
      ok: true,
      tp: { mode: 'none' },
      sl: { mode: 'none' },
      breakeven: false,
      triggerSource: PERP_SINGLE_LEG_TRIGGER_SOURCE,
    };
  }
  const shaped = perpRulesShape(tpl.rules, sizing);
  if (!shaped.ok) return shaped;
  return {
    ok: true,
    tp: shaped.tp,
    sl: shaped.sl,
    breakeven: shaped.breakeven,
    triggerSource: perpRuleTriggerSources(tpl).strategy,
  };
}

/**
 * Whether the template's breakeven rule takes effect (its ⓘ note): the rule
 * list has one and the verdict accepts the list
 */
export function templateBreakeven(tpl: TpslTemplate): boolean {
  if (tpl.rules)
    return (
      perpTemplateShape(tpl).ok && tpl.rules.some((r) => r.kind === 'breakeven')
    );
  return optionTemplateShape(tpl)?.breakeven ?? false;
}

/**
 * The note carried on cards / details by perp strategies with ROE / PnL-amount
 * bases (#924 / #927): they're converted into trigger prices with the
 * leverage / size **at the moment of ordering**; changing leverage or adding
 * to / reducing the position afterwards doesn't move the attached TP/SL.
 * Returns undefined = neither basis used, nothing shown.
 */
export function sizingBasisNotice(tpl: TpslTemplate): string | undefined {
  if (tpl.scope !== 'perp' || !tpl.rules) return undefined;
  const notes = [
    perpRulesNeedLeverage(tpl.rules)
      ? t('tpsl-roi-converted-at-order-leverage')
      : undefined,
    perpRulesNeedNotional(tpl.rules)
      ? t('tpsl-pnl-converted-at-order-size')
      : undefined,
  ].filter((n): n is string => n !== undefined);
  return notes.length ? notes.join(' ') : undefined;
}

/**
 * Warning when the SL side totals < 100% (Discussion #255, both product
 * types): the remaining part of the position has no stop line, bound only by
 * TP rules. This is an **allowed** form (previously blocked), so everywhere the
 * user makes decisions with this strategy — the order panel's ⓘ details, the
 * position attach dialog, the strategy management page card — must show this
 * sentence, same copy as the strategy form's SL group header.
 *
 * The total comes from the rule list: perps through @hoko/schemas'
 * perpRulesCover (same source as checkPerpRules); options through the stop
 * side's shape, where only staged stops have ratios (sum of tier ratios) and
 * a whole-leg or trailing stop closes 100% (an option trailing rule always
 * does). Returns undefined = not shown.
 */
export function slUncoveredNotice(tpl: TpslTemplate): string | undefined {
  const option = tpl.rules ? undefined : optionTemplateShape(tpl);
  const raw = tpl.rules
    ? perpRulesCover(tpl.rules, 'sl')
    : option?.sl.mode === 'staged'
      ? option.sl.stages.reduce((a, r) => a + Number(r.ratio), 0)
      : option && option.sl.mode !== 'none'
        ? 100
        : 0;
  const cover = Math.round(raw * 100) / 100;
  if (cover >= 100 - 1e-9) return undefined;
  // Breakeven on + a TP (#1488): the gap closes once the first TP fills
  const backstop = tpl.rules
    ? ruleListBackstopPlanned(tpl.rules)
    : backstopPlanned({
        breakeven: option?.breakeven === true,
        hasTakeProfit: option !== undefined && option.tp.mode !== 'none',
        stopCoverPct: raw,
      });
  // No stop at all is only worth a line when breakeven's backstop will be
  // the stop (#1645); a plain TP-only strategy says nothing, as before
  if (!(cover > 0) && !backstop) return undefined;
  return stopUncoveredText({
    cover,
    left: Math.round((100 - cover) * 100) / 100,
    backstop,
  });
}

// ---------- Order panel dropdown items ----------

/** First-position sentinel in the dropdown: no TP/SL on this order */
export const TEMPLATE_NONE_ID = 'none';
/**
 * Last-position sentinel in the dropdown: selecting it jumps to the strategy
 * management page to create one, leaving the current selection unchanged.
 *
 * It used to be called `TEMPLATE_CUSTOM_ID = 'custom'` — it was never
 * "自定义" (custom) but "策略管理" (strategy management). Once the contract
 * panel added a real "自定义…" (Custom…) (Issue #444) the two names would
 * collide, hence the rename.
 */
export const TEMPLATE_MANAGE_ID = '__manage';
/**
 * The contract order panel's "自定义…" (Custom…) sentinel (Issue #444):
 * selecting it opens a dialog to fill rules for this order; on confirm they're
 * saved as a one-off strategy (`POST /templates/adhoc`), and the order carries
 * its id as usual.
 */
export const TEMPLATE_ADHOC_ID = '__adhoc';

/**
 * Order panel dropdown item (sentinels share the shape of real strategies, so
 * the panel needs no branching)
 */
export interface TpslTemplateOption {
  id: string;
  name: string;
  desc: string;
  /**
   * Default selected item of the dropdown (with the "（默认）" (Default)
   * suffix); at most one in the whole list
   */
  isDefault: boolean;
  /**
   * The original strategy (sentinels have none): the panel uses it to expand
   * per-leg parameters and the trigger price preview (audit A9)
   */
  template?: TpslTemplate;
}

/**
 * The "不设止盈止损" (No TP/SL) sentinel item: always first in the dropdown,
 * and also the fallback for each panel's activeTemplate
 */
export const TEMPLATE_NONE_OPTION: TpslTemplateOption = {
  id: TEMPLATE_NONE_ID,
  name: t('tpsl-no-tp-sl'),
  desc: t('tpsl-order-carries-no-tp-sl-need'),
  isDefault: false,
};

/**
 * Strategy list → dropdown items: product type matched strictly (strategies
 * don't cross product types), mode "all" strategies appear on both sides, and
 * the first item is always "不设止盈止损" (No TP/SL); "止盈止损策略管理" (TP/SL
 * strategy management) is appended last by the panel itself (separated by a
 * divider). No mode passed = no filtering by edition.
 *
 * Audit A5: the default selection only honors isDefault (the DB guarantees at
 * most one per user **per product type**, so the default is looked up here
 * after filtering by scope). It used to also check selectedByDefault first,
 * a field that could be ticked on several at once and took the first in list
 * order, while the list is sorted by updatedAt — editing any strategy would
 * silently change the order panel's preselection.
 */
export function toTemplateOptions(
  templates: TpslTemplate[] | undefined,
  scope: TpslTemplate['scope'],
  mode?: 'novice' | 'pro',
): TpslTemplateOption[] {
  const fit = (templates ?? []).filter(
    (tpl) =>
      tpl.scope === scope && (!mode || tpl.mode === mode || tpl.mode === 'all'),
  );
  const preferred = fit.find((tpl) => tpl.isDefault);
  return [
    TEMPLATE_NONE_OPTION,
    ...fit.map((tpl) => ({
      id: tpl.id,
      name: tpl.name,
      desc: describeTemplate(tpl),
      isDefault: tpl === preferred,
      template: tpl,
    })),
  ];
}

/**
 * Append already-created one-off strategies to the end of the dropdown items
 * (both option panels, Issue #455). They're not in the strategy list (the
 * server's mine() excludes adhoc), but the panel's activeTemplate / trigger
 * price preview / decay warning all look up by id in this list — without
 * merging them in, selecting "自定义" (Custom) would be treated as "nothing
 * selected" and fall back to the default.
 */
export function withAdhocOption(
  options: TpslTemplateOption[],
  adhoc: TpslTemplate | undefined,
): TpslTemplateOption[] {
  if (!adhoc) return options;
  return [
    ...options,
    {
      id: adhoc.id,
      name: t('tpsl-custom-order'),
      desc: describeTemplate(adhoc),
      isDefault: false,
      template: adhoc,
    },
  ];
}

// ---------- Order panel: per-leg parameters + trigger price preview ----------
// (audit A9)

/**
 * Order context needed by the preview.
 *
 * anchorPremium is the order price in **this panel's display basis** (USD per
 * contract in the simple version, a coin ratio for coin-margined in the pro
 * version), not the number the server finally sends to the exchange — but
 * premium-source trigger prices are all percentages relative to the anchor, so
 * a preview computed in the panel's basis has the same unit as the price the
 * user is looking at, which is exactly what's wanted. Cross-contract sources
 * (underlying/spot/perp) are always absolute USD prices, same basis as the
 * server.
 */
export interface TpslPreviewCtx {
  /**
   * Opening order price (panel basis); empty when unknown / no contract
   * selected, and premium legs are honestly marked pending
   */
  anchorPremium?: number;
  optionType: 'call' | 'put';
  /**
   * Reference prices (USD) for cross-contract trigger sources; sources the
   * panel can't get are left empty and that leg is honestly marked pending
   */
  refPrices?: Partial<Record<OptionRefSource, number>>;
  /**
   * Premium legs are anchored **on each opening order's own average fill
   * price** (the position batch-attach entry).
   *
   * Here `anchorPremium` is always absent — not "not settled yet", but N
   * orders each with their own anchor, so there's no single number to print;
   * substituting the position average would misplace the lines (4c review
   * #2). The default "委托价未确定" (order price undetermined) is false here
   * (the positions are all filled), so it's replaced with the sentence that
   * explains the basis.
   */
  premiumAnchorPerOrder?: boolean;
  /**
   * Premium formatting (with unit), consistent with the order price shown
   * elsewhere on the panel
   */
  fmtPremium: (n: number) => string;
  /** USD price formatting (cross-contract trigger sources) */
  fmtUsd: (n: number) => string;
  /**
   * **Size on the same basis as `anchorPremium`**: premium × it = this order's
   * total premium.
   *
   * Deliberately not called "contracts": the two option panels quote premium
   * differently — the simple one quotes "USD per contract" (so contracts are
   * passed here), the pro one quotes "settlement-currency price per 1 unit of
   * underlying" (so the converted underlying coin amount coinQty is passed).
   * Defining it as "the number that multiplies into the total premium" leaves
   * the conversion to the side that knows its own unit best, so this file
   * needn't keep a separate rule for each panel.
   * Absent = PnL can't be computed, and the whole column is hidden.
   */
  premiumSize?: number;
  /**
   * PnL formatting (with unit, same quote basis as the premium); not passed =
   * no PnL estimate
   */
  fmtPnl?: (n: number) => string;
}

export interface TpslPreviewRow {
  kind: 'tp' | 'sl';
  /** "止盈" (TP) / "止损 第2档" (SL tier 2) */
  label: string;
  /**
   * Parameter details: distance / tier ratio / callback + trigger type ·
   * execution type · trigger source
   */
  params: string;
  /**
   * Trigger price prefix ("触发价" (trigger price) / "激活价" (activation
   * price)); empty on pending rows
   */
  triggerLabel: string;
  /**
   * Trigger price preview; when it can't be computed, the reason (pending is
   * true then)
   */
  trigger: string;
  /**
   * This leg can't be previewed (missing reference price / invalid
   * parameters); the copy renders in the hint color
   */
  pending: boolean;
  /**
   * How much this tier gains / loses **filling at the preview trigger price**
   * (quote currency, scaled by this order's size and the tier's ratio). TP
   * positive, SL negative — the sign comes from the direction and the price
   * difference, not hard-coded per leg type: a PnL-ratio TP tier can be
   * negative with extreme parameters, and a hard-coded sign would print a
   * fake positive number.
   *
   * Absent = **can't be computed** (no size entered, anchor not settled, or
   * this tier is a trailing TP/SL — the activation price isn't a fill price,
   * computing with it makes up a number). If it can't be computed the whole
   * thing is hidden, never degraded to 0.
   */
  pnl?: { value: number; text: string };
  /**
   * The breakeven backstop the planner adds (#1488): it has no price to
   * preview (dormant until the first TP fills), so `trigger` holds its state
   * text and the row renders it as text, not as a price
   */
  backstop?: true;
}

/**
 * The backstop row of a preview, taken from the planner's own output (the
 * same `withBreakevenBackstop` the server runs at order time) rather than
 * re-deciding "breakeven on and stops < 100" here. Listed last, after the
 * user's stops: it only acts once a TP has filled.
 */
function backstopPreviewRows(
  specs: readonly ConditionalSpec[],
): TpslPreviewRow[] {
  if (!specs.some((s) => isBreakevenBackstop(s))) return [];
  return [
    {
      kind: 'sl',
      label: t('tpsl-breakeven-backstop'),
      params: '',
      triggerLabel: '',
      trigger: t('tpsl-breakeven-backstop-dormant'),
      pending: false,
      backstop: true,
    },
  ];
}

/** planRulesToSpecs' skipped.reason → panel copy */
function skipReason(reason: string, premiumAnchorPerOrder?: boolean): string {
  const NO_REF = 'no_ref_price:';
  if (reason.startsWith(NO_REF)) {
    const src = reason.slice(NO_REF.length);
    if (isPremiumAxisSource(src) && premiumAnchorPerOrder)
      return t('tpsl-computed-per-opening-order-from-orders');
    // The anchor of the premium axis (option mark price / option last price)
    // is this order's own order price, so when it can't be computed all we can
    // say is "委托价未确定" (order price undetermined); cross-contract sources
    // lack that price track's reference price — two different sentences.
    // Split by criterion, not by prefix: `startsWith('no_ref_price:premium')`
    // also swallowing premium_last was coincidence, not design (#299)
    if (isPremiumAxisSource(src))
      return t('tpsl-pending-order-price-not-settled-yet');
    return t('tpsl-pending-v0-unavailable-computed-from-live', {
      // Names live in one place only (`lib/trigger-source-labels`): this used
      // to be a table enumerating sources one by one, and missing a new source
      // meant a missing name. Unknown codes pass through as is; no invented
      // names
      v0: optionSourceLabel(src),
    });
  }
  if (reason === 'rr_ratio_without_sl')
    return t('tpsl-pending-needs-single-step-stop-alongside');
  if (reason === 'sl_beyond_max_loss')
    return t('tpsl-nothing-rests-fall-zero-buyers-maximum');
  if (reason.startsWith('stage_') || reason.includes('beyond_zero'))
    return t('tpsl-cannot-execute-trigger-price-lte-0');
  return t('tpsl-pending-computed-from-live-prices-order');
}

/**
 * planRulesToSpecs' skipped.reason → panel copy (the perp reject set
 * differs from options)
 */
function perpSkipReason(reason: string): string {
  if (reason === 'no_anchor')
    return t('tpsl-pending-order-price-market-data-not');
  if (reason === 'rr_ratio_without_sl')
    return t('tpsl-pending-needs-single-step-stop-alongside');
  // The server rejects the whole order on this one (fail-closed); say so
  // up front in the preview
  if (reason === 'sl_beyond_max_loss')
    return t('tpsl-cannot-place-stop-distance-gte-100');
  if (reason.startsWith('stage_') || reason.includes('beyond_zero'))
    return t('tpsl-cannot-execute-trigger-price-lte-0');
  return t('tpsl-incomplete-parameters-check-them-strategy-page');
}

/**
 * Preview context for the perp order panel (audit W-L8). Separate from the
 * options TpslPreviewCtx: a perp leg's conversion inputs are open side +
 * contract price + tick, with no call/put, trigger source or premium
 * concepts; cramming them into one interface would only make the options
 * panel pass a pile of fake values.
 */
export interface TpslPerpPreviewCtx {
  perp: {
    /**
     * Open side: long TP goes up, SL down; the reverse for shorts (perpLegUp)
     */
    side: 'buy' | 'sell';
    /**
     * Anchor contract price (the panel's order price or last price); empty
     * when unknown, and each leg is honestly marked pending
     */
    anchorPrice?: number;
    /**
     * Contract minimum price increment; when set, trigger prices align to the
     * grid by direction, the same math as the server
     */
    tickSize?: number;
    /**
     * This side's leverage (#924): ROE-based rules convert to price change
     * through it. When absent, strategies containing ROE show no preview —
     * printing a trigger price from a guessed multiple misleads more than
     * printing none.
     */
    leverage?: number;
    /**
     * This order's size (in base, aligned to lot). Only with a value can "how
     * much this tier gains/loses" be computed — with no size entered the
     * whole column is hidden, rather than using 1 contract to fake a
     * real-looking number.
     */
    quantity?: number;
  };
  /** Contract price formatting (decimals per tick) */
  fmtPrice: (n: number) => string;
  /**
   * PnL formatting (with quote currency unit); not passed = no PnL estimate
   */
  fmtPnl?: (n: number) => string;
}

/**
 * Small-position hint: tiers where ratio × base is below the minimum
 * executable size (arithmetic in perp-sub-lot.ts; this only shapes +
 * labels). Strategies the verdict refuses return empty — they're already
 * greyed out in the dropdown.
 */
export function perpSubLotStages(
  tpl: TpslTemplate,
  baseQty: number,
  lotSize: number,
  minSize = 0,
): { kind: 'tp' | 'sl'; label: string; ratio: number; qty: number }[] {
  const shape = perpTemplateShape(tpl);
  if (!shape.ok) return [];
  return perpSubLotStagesOf(shape, baseQty, lotSize, minSize).map((s) => {
    const name = s.kind === 'tp' ? t('perp-take-profit') : t('perp-stop-loss');
    const label =
      s.stage === 'whole'
        ? name
        : s.stage === 'tail'
          ? t('tpsl-name-trailing-tail', { name })
          : t('tpsl-name-step-v1', { name, v1: s.stage + 1 });
    return { kind: s.kind, label, ratio: s.ratio, qty: s.qty };
  });
}

/**
 * Parameter string of one leg (or one tier): distance + execution details.
 * Shared by both product types so the wording doesn't diverge. Staged legs
 * pass a tier index to get a single tier; when the whole leg is skipped (no
 * index) the tiers are laid out on one line. legSign is the direction sign of
 * the leg's trigger price relative to the anchor, favorSign the sign of the
 * favorable direction (trailing activation prices of both legs sit on the
 * favorable side).
 *
 * `slTrailsFromEntry`: SL-side trailing legs track from entry and have no
 * activation distance (perps #698, options #734; neither planner reads it),
 * so the wording becomes "从开仓价起跟踪" (tracks from the entry price). Both
 * product types' callers pass true now; the parameter is kept for a future
 * display case of "legacy legs still resting under the old semantics".
 */
function legParams(
  shape: PlacedSideShape,
  kind: 'tp' | 'sl',
  signs: { legSign: string; favorSign: string },
  facets: string,
  stageIdx?: number,
  slTrailsFromEntry = false,
): string {
  const { legSign, favorSign } = signs;
  const staged = shape.mode === 'staged' ? shape : undefined;
  const stage = stageIdx === undefined ? undefined : staged?.stages[stageIdx];
  // Trailing tail: the one after staged stages with stageIndex = tier count
  // (the planner continues the numbering)
  const tail =
    staged?.tail && stageIdx === staged.stages.length ? staged.tail : undefined;
  const trailing = shape.mode === 'trailing' ? shape : undefined;
  // A trailing rule's activation is in the favorable direction; a stop
  // tracks from entry and has none (#698 / #734)
  const actOf = (r: { act?: string | undefined }) =>
    kind === 'sl' ? undefined : r.act;
  const fromEntry =
    trailing !== undefined && kind === 'sl' && slTrailsFromEntry;
  // The SL-side trailing tail (#993, the trailing stop next to a fixed stop)
  // also tracks from entry: there's no activation distance to print
  const tailFromEntry =
    tail !== undefined && kind === 'sl' && slTrailsFromEntry;
  const priced = (r: { basis: string }) => r.basis === 'price';
  // Price-spread callback (#928, perps only): print the absolute spread
  // without % — with it, it would become a ratio
  const head = tailFromEntry
    ? (tail.cbMode === 'spread'
        ? t('tpsl-trail-from-entry-retrace-abs', { cb: tail.cb })
        : t('tpsl-trail-from-entry-retrace-trailingoffset', {
            trailingOffset: tail.cb,
          })) + t('tpsl-trailing-close-ratio-suffix', { ratio: tail.ratio })
    : tail
      ? tail.cbMode === 'spread'
        ? t('tpsl-activate-favorsign-value-retrace-abs-close', {
            favorSign,
            value: actOf(tail) ?? '',
            cb: tail.cb,
            ratio: tail.ratio,
          })
        : t('tpsl-activate-favorsign-value-retrace-trailingoffset-close', {
            favorSign,
            value: actOf(tail) ?? '',
            trailingOffset: tail.cb,
            ratio: tail.ratio,
          })
      : staged
        ? // A tier's "（限价）" (limit) is printed per tier (perps #696,
          // options #730): market and limit tiers can coexist in one group
          stage
          ? (priced(stage)
              ? t('tpsl-trigger-price-close-ratio', {
                  price: stage.value,
                  ratio: stage.ratio,
                })
              : t('tpsl-legsign-value-close-ratio', {
                  legSign,
                  value: stage.value,
                  ratio: stage.ratio,
                })) + stageLimitMark(stageExecution(stage))
          : staged.stages
              .map(
                (s) =>
                  (priced(s)
                    ? t('tpsl-trigger-price-close-ratio-compact', {
                        price: s.value,
                        ratio: s.ratio,
                      })
                    : t('tpsl-legsign-value-close-ratio-compact', {
                        legSign,
                        value: s.value,
                        ratio: s.ratio,
                      })) + stageLimitMark(stageExecution(s)),
              )
              .join(' / ')
        : fromEntry
          ? trailing.rule.cbMode === 'spread'
            ? t('tpsl-trail-from-entry-retrace-abs', {
                cb: trailing.rule.cb,
              })
            : t('tpsl-trail-from-entry-retrace-trailingoffset', {
                trailingOffset: trailing.rule.cb,
              })
          : trailing
            ? trailing.rule.cbMode === 'spread'
              ? t('tpsl-activates-favorsign-value-retrace-abs', {
                  favorSign,
                  value: actOf(trailing.rule),
                  cb: trailing.rule.cb,
                })
              : t('tpsl-activates-favorsign-value-trailingoffset-retracement', {
                  favorSign,
                  value: actOf(trailing.rule),
                  trailingOffset: trailing.rule.cb,
                })
            : shape.mode === 'single' && priced(shape.rule)
              ? // Rules filled by price (Issue #492): there's no distance
                // to print, so print that price
                t('tpsl-trigger-price', { price: shape.rule.value })
              : `${legSign}${shape.mode === 'single' ? sizeOf(shape.rule) : undefined}%`;
  // SL legs' "激活前不设止损线" (no stop line before activation) (audit
  // P-L4): before the activation price is crossed the engine guards no stop
  // line at all (except the breakeven ratchet's floor), so it must be stated
  // along with the distance
  const note =
    trailing && kind === 'sl' && !fromEntry
      ? t('tpsl-no-stop-level-before-activation')
      : '';
  // A single trailing rule not closing fully (#929): the ratio must be
  // stated, otherwise it reads as "close everything when reached"
  const ratio = trailing?.partial
    ? t('tpsl-trailing-close-ratio-suffix', { ratio: trailing.rule.ratio })
    : '';
  // facets may be empty (with PnL ratio + staged both parts are omitted); when
  // empty, don't leave a lone separator dot
  return `${head}${ratio}${note}${facets ? ` · ${facets}` : ''}`;
}

/**
 * A row only when computable: PnL value + the panel's formatter → that column
 * on the display row (see TpslPreviewRow.pnl)
 */
function fmtLegPnl(
  value: number | undefined,
  fmt: ((n: number) => string) | undefined,
): { value: number; text: string } | undefined {
  return value !== undefined && fmt ? { value, text: fmt(value) } : undefined;
}

/**
 * Strategy + current order context → per-leg parameters and trigger price
 * preview.
 *
 * The conversion directly reuses the planner of the server's order path
 * (@hoko/schemas pure function planRulesToSpecs, through
 * planStoredOptionStrategy / planStoredPerpStrategy) instead of writing a
 * separate formula on the frontend — otherwise the preview price and the
 * conditional order actually
 * placed would sooner or later disagree.
 * The preview uses reference prices at creation time, same as the server; the
 * engine doesn't recompute after the fill.
 * Perp strategies are dispatched by ctx shape: a TpslPerpPreviewCtx goes down
 * the perp branch; an options ctx with a perp strategy (or the reverse) means
 * the caller picked the wrong panel, so it honestly returns empty rather than
 * computing a set of wrong prices.
 */
export function previewTpslLegs(
  tpl: TpslTemplate,
  ctx: TpslPreviewCtx | TpslPerpPreviewCtx,
): TpslPreviewRow[] {
  if ('perp' in ctx)
    return tpl.scope === 'perp' ? previewPerpLegs(tpl, ctx) : [];
  if (tpl.scope !== 'option') return [];
  // Only a rule list plans (#1491 phase ④): a template still in the retired
  // single-leg format previews nothing, as the server places nothing from it
  const shape = optionTemplateShape(tpl);
  const deferred: { leg: 'takeProfit' | 'stopLoss' }[] = [];
  if (shape && shape.tp.mode !== 'none') deferred.push({ leg: 'takeProfit' });
  if (shape && shape.sl.mode !== 'none') deferred.push({ leg: 'stopLoss' });
  if (!shape || !deferred.length || !tpl.optionRules) return [];

  /**
   * The same helper as the server's order path: the stored rule list
   * (`optionRules`) plans through planRulesToSpecs; row text reads the same
   * list's side shapes
   */
  const { specs, skipped } = planStoredOptionStrategy(
    { breakevenAfterTp: false, optionRules: tpl.optionRules },
    {
      // Pass 0 when the anchor is unknown: the planner files premium legs
      // under no_ref_price, the same degradation path as "参照价暂不可用"
      // (reference price unavailable), so no separate branch is needed here
      anchorPremium: String(ctx.anchorPremium ?? 0),
      optionType: ctx.optionType,
      refPrices: Object.fromEntries(
        Object.entries(ctx.refPrices ?? {})
          .filter(([, v]) => typeof v === 'number' && v > 0)
          .map(([k, v]) => [k, String(v)]),
      ),
    },
    { legs: deferred.map((d) => d.leg) },
  );

  const rows: TpslPreviewRow[] = [];
  for (const leg of deferred) {
    const kind = leg.leg === 'takeProfit' ? ('tp' as const) : ('sl' as const);
    const rule = shape[kind];
    if (rule.mode === 'none') continue;
    const source = shape.sources[kind];
    const name = kind === 'tp' ? t('perp-take-profit') : t('perp-stop-loss');
    /**
     * The distance's direction sign must match planRulesToSpecs'
     * direction semantics word for word, otherwise the copy contradicts the
     * trigger price right next to it. Two rules:
     *  1. Favorable direction = always up for premium sources; for
     *     cross-contract sources up for calls / down for puts;
     *  2. TP rests on the favorable side, SL on the unfavorable side, **but
     *     trailing activation prices of both legs sit on the favorable side**
     *     (tracking starts only after a favorable move is seen) — this used to
     *     take the sign per leg across the board, writing a trailing stop as
     *     "激活 -30%" (activate -30%), while the computed activation price was
     *     clearly above the anchor.
     */
    const favorableUp = optionAxisFavorableUp(source, ctx.optionType);
    const favorSign = favorableUp ? '+' : '-';
    const legSign =
      kind === 'tp' ? favorSign : favorableUp ? '-' : ('+' as const);
    const facets = sideFacets(rule, source, tpl.scope).join(' · ');
    // kind is a variable, so an equality check won't narrow the
    // discriminatedUnion; give an explicit predicate (the entry/timed_close
    // branches can't appear here — planRulesToSpecs only produces tp/sl
    // legs)
    const legSpecs = specs.filter(
      (s): s is TpslLegSpec =>
        s.kind === kind && s.trigger !== undefined && !isBreakevenBackstop(s),
    );
    // The unit is an axis criterion: trigger prices of both premium-axis
    // sources are in premium terms (premium_last too); checking
    // `=== 'premium'` would print a leg triggered on the option's trade price
    // in USD
    const fmtPrice = (price: string, specSource: string) =>
      isPremiumAxisSource(specSource)
        ? ctx.fmtPremium(Number(price))
        : ctx.fmtUsd(Number(price));
    // Option SL trailing tracks from entry (#734, same as perps #698)
    const paramsOf = (stageIdx?: number) =>
      legParams(rule, kind, { legSign, favorSign }, facets, stageIdx, true);

    if (!legSpecs.length) {
      const reason = skipped.find((s) => s.leg === leg.leg)?.reason ?? '';
      rows.push({
        kind,
        label: name,
        params: paramsOf(),
        triggerLabel: '',
        trigger: skipReason(reason, ctx.premiumAnchorPerOrder),
        pending: true,
      });
      continue;
    }

    for (const spec of legSpecs) {
      const pnl = fmtLegPnl(optionLegPnl(spec, ctx), ctx.fmtPnl);
      rows.push({
        kind,
        label:
          spec.stageIndex !== undefined
            ? spec.trailing
              ? // Trailing tail after staged tiers: not called "第 n 档" (tier
                // n), it isn't a price level
                t('tpsl-name-trailing-tail', { name })
              : t('tpsl-name-step-v1', { name, v1: spec.stageIndex + 1 })
            : name,
        params: paramsOf(spec.stageIndex),
        // SL tracking from entry (#734): the activation price is just the
        // entry price, carrying no information, so print the line it starts
        // from
        triggerLabel: spec.trailing?.hardStopPrice
          ? t('tpsl-initial-stop-line')
          : spec.trailing
            ? t('tpsl-activation-price')
            : t('positions-trigger-price'),
        trigger: fmtPrice(
          // Fixed legs always carry trigger.price; trailing legs carry none
          // since #1487 and are answered by the two trailing fields first
          spec.trailing?.hardStopPrice ??
            spec.trailing?.activationPrice ??
            spec.trigger.price ??
            '',
          spec.trigger.source,
        ),
        pending: false,
        ...(pnl ? { pnl } : {}),
      });
    }
  }
  rows.push(...backstopPreviewRows(specs));
  return rows;
}

/**
 * Perp branch (audit W-L8): the same planRulesToSpecs as the server's
 * perp-order conversion (direction matrix perpLegUp and directional tick
 * rounding are inside). Native attached (planPerpTpsl) and platform-side use
 * the same direction/rounding math (perp-leg-math single source), so whichever
 * carrier this strategy finally lands on, the previewed trigger price is the
 * one it will rest at.
 */
function previewPerpLegs(
  tpl: TpslTemplate,
  ctx: TpslPerpPreviewCtx,
): TpslPreviewRow[] {
  // Shape the rule list first; strategies the verdict refuses are already
  // greyed out in the dropdown and have no legs to preview here. ROE converts
  // with this side's leverage on the panel, PnL amount with this order's
  // size × anchor (#924 / #927), the same number as the server at order time;
  // with no size entered, PnL-amount strategies show no preview (no faking a
  // real-looking price with 1 contract)
  const { quantity, leverage } = ctx.perp;
  const anchor = ctx.perp.anchorPrice;
  const sizing = {
    leverage,
    ...(anchor && quantity ? { notional: anchor * quantity } : {}),
  };
  // The side shapes drive the row text; the prices come from the planner
  // below
  const shape = perpTemplateShape(tpl, sizing);
  if (!shape.ok) return [];
  const legs: ('takeProfit' | 'stopLoss')[] = [];
  if (shape.tp.mode !== 'none') legs.push('takeProfit');
  if (shape.sl.mode !== 'none') legs.push('stopLoss');
  if (!legs.length) return [];

  const { side, anchorPrice, tickSize } = ctx.perp;
  // The same entry as the server's order path: the rule list is planned
  // straight from the rules (#1491)
  const planned = planStoredPerpStrategy(
    tpl,
    {
      market: 'perp',
      side,
      // Pass 0 when the anchor is unknown: the planner files both legs under
      // no_anchor, the same degradation path as the options branch
      anchorPrice: String(anchorPrice && anchorPrice > 0 ? anchorPrice : 0),
      ...(tickSize && tickSize > 0 ? { tickSize } : {}),
    },
    { sizing },
  );
  // Same verdict as the shape above, so this can't fail here
  if (!planned.ok) return [];
  const { specs, skipped } = planned;

  const rows: TpslPreviewRow[] = [];
  const favorSign = side === 'buy' ? '+' : '-';
  for (const leg of legs) {
    const kind = leg === 'takeProfit' ? ('tp' as const) : ('sl' as const);
    const rule = shape[kind];
    if (rule.mode === 'none') continue;
    const name = kind === 'tp' ? t('perp-take-profit') : t('perp-stop-loss');
    // Direction sign from perpLegUp: long TP up, SL down, the reverse for
    // shorts; trailing activation prices always sit on the favorable side
    // (favorSign), matching the planner word for word
    const legSign = perpLegUp(leg, side) ? '+' : '-';
    const facets = sideFacets(rule, undefined, tpl.scope).join(' · ');
    const legSpecs = specs.filter(
      (s): s is TpslLegSpec =>
        s.kind === kind && s.trigger !== undefined && !isBreakevenBackstop(s),
    );
    const paramsOf = (stageIdx?: number) =>
      legParams(rule, kind, { legSign, favorSign }, facets, stageIdx, true);

    if (!legSpecs.length) {
      const reason = skipped.find((s) => s.leg === leg)?.reason ?? '';
      rows.push({
        kind,
        label: name,
        params: paramsOf(),
        triggerLabel: '',
        trigger: perpSkipReason(reason),
        pending: true,
      });
      continue;
    }
    for (const spec of legSpecs) {
      const pnl = fmtLegPnl(perpLegPnl(spec, ctx.perp), ctx.fmtPnl);
      rows.push({
        kind,
        label:
          // A single trailing rule not closing fully (#929) is also numbered
          // tier 0, but it isn't staged: just the leg name
          spec.stageIndex !== undefined && rule.mode === 'staged'
            ? spec.trailing
              ? // Trailing tail after staged tiers: not called "第 n 档" (tier
                // n), it isn't a price level
                t('tpsl-name-trailing-tail', { name })
              : t('tpsl-name-step-v1', { name, v1: spec.stageIndex + 1 })
            : name,
        params: paramsOf(spec.stageIndex),
        // SL tracking from entry (#698): the activation price is just the
        // entry price, carrying no information, so print the line it starts
        // from
        triggerLabel: spec.trailing?.hardStopPrice
          ? t('tpsl-initial-stop-line')
          : spec.trailing
            ? t('tpsl-activation-price')
            : t('positions-trigger-price'),
        trigger: ctx.fmtPrice(
          Number(
            spec.trailing?.hardStopPrice ??
              spec.trailing?.activationPrice ??
              spec.trigger.price,
          ),
        ),
        pending: false,
        ...(pnl ? { pnl } : {}),
      });
    }
  }
  rows.push(...backstopPreviewRows(specs));
  return rows;
}
