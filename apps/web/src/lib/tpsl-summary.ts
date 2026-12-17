import type {
  OptionRuleListVerdict,
  OptionTriggerPriceSource,
  PerpTpslRule,
  PerpTriggerPriceType,
  RulesSideShape,
  TpslRule,
  TpslTemplate,
} from '@hoko/schemas';
import {
  optionRuleListVerdict,
  perpRuleTriggerSources,
  sortPerpRulesByDistance,
} from '@hoko/schemas';
// Relative path rather than `@/i18n`: this summary is imported directly by the
// repo-root tests/ (behavior tests, not source-text checks), and `bun test`
// can't resolve vite's paths alias (same as lib/conditional-rows.ts,
// lib/trigger-source-labels.ts). That's also why it was split out of
// tpsl-templates.ts: that file pulls in react-query and `@/lib/api`, which root
// tests/ can't load.
import { joinList, type MessageKey, t } from '../i18n';
import { labelOf, optionSourceLabel } from './trigger-source-labels';

/**
 * One-line summary and per-leg details of a TP/SL strategy (pure functions).
 * Shared by three places: the strategy management page cards, the order
 * panel's strategy dropdown (`toTemplateOptions`), and the parameter details
 * in the order panel's ⓘ preview (`previewTpslLegs`) — change it here and all
 * three change together.
 */

// ---------- Strategy description copy ----------
// (shared by the management list cards and the order panel dropdown)

export const MODE_LABEL: Record<TpslTemplate['mode'], string> = {
  novice: t('tpsl-quick-view-only'),
  pro: t('tpsl-pro-view-only'),
  all: t('tpsl-shared-both-views'),
};
export const TRIGGER_LABEL: Record<TpslRule['triggerType'], string> = {
  market_trigger: t('tpsl-market-trigger'),
  order_trigger: t('tpsl-order-trigger'),
  rr_ratio: t('tpsl-risk-reward-trigger'),
};
export const EXEC_LABEL: Record<TpslRule['execution'], string> = {
  market: t('tpsl-market-execution'),
  limit: t('tpsl-limit-execution'),
  staged: t('tpsl-staged-execution'),
  trailing: t('tpsl-trailing-execution'),
};

/**
 * `kind` is both a criterion (picks the sign) and goes into the sentence:
 * before that, it's mapped to a message key via KIND_LABEL
 */
const KIND_LABEL = {
  tp: 'perp-take-profit',
  sl: 'perp-stop-loss',
} as const satisfies Record<'tp' | 'sl', MessageKey>;

export function describeRule(
  kind: 'tp' | 'sl',
  shape: PlacedSideShape,
  /**
   * Perps pass true: SL-side trailing tracks from entry and doesn't read the
   * activation distance (Issue #698)
   */
  slTrailsFromEntry = false,
): string {
  const sign = kind === 'tp' ? '+' : '-';
  // trailing's activation distance is in the **favorable direction**, same
  // meaning for both legs (tracking starts only after a favorable move is
  // seen). It used to take its sign from TP/SL and read "激活-1%" (activate
  // -1%), exactly opposite to the activation price the engine actually
  // computes, on the anchor's favorable side. Whether the favorable
  // direction is up or down depends on the trigger source and call/put, and
  // the template layer doesn't know the contract yet, so no sign here, just
  // "favorable direction" — the order panel knows the contract and fills in
  // the concrete sign and activation price (see previewTpslLegs).
  // SL legs add "激活前不设止损线" (no stop line before activation) (audit
  // P-L4): before the activation price is crossed the engine guards no stop
  // line at all (except the breakeven ratchet's floor), so don't let it read
  // as "fixed stop-loss + raised along the way"
  if (shape.mode === 'trailing') {
    const tr = shape.rule;
    if (kind === 'sl' && slTrailsFromEntry)
      return t('tpsl-trailing-sl-from-entry-retrace-trailingoffset', {
        trailingOffset: tr.cb,
      });
    return (
      t('tpsl-trailing-kind-starts-after-value-favorable', {
        kind: t(KIND_LABEL[kind]),
        // A stop tracks from entry: no activation size to print
        value: kind === 'sl' ? undefined : tr.act,
        trailingOffset: tr.cb,
      }) + (kind === 'sl' ? t('tpsl-no-stop-level-before-activation') : '')
    );
  }
  if (shape.mode === 'staged') {
    const tail = shape.tail;
    return (
      t('tpsl-staged-kind', { kind: t(KIND_LABEL[kind]) }) +
      shape.stages
        .map(
          (r) =>
            t('tpsl-sign-value-close-ratio', {
              sign,
              value: sizeOf(r),
              ratio: r.ratio,
            }) + stageLimitMark(stageExecution(r)),
        )
        .join(' / ') +
      // Trailing tail after staged tiers (#736): it isn't a price tier, so it
      // is described separately
      (tail
        ? t('tpsl-trailing-tail-starts-value-favorable-direction', {
            value: kind === 'sl' ? '' : (tail.act ?? ''),
            trailingOffset: tail.cb,
            ratio: tail.ratio,
          })
        : '')
    );
  }
  return `${t(KIND_LABEL[kind])} ${sign}${sizeOf(shape.rule)}%`;
}

/** A side that places something (the verdict's `none` has nothing to say) */
export type PlacedSideShape = Exclude<RulesSideShape, { mode: 'none' }>;

/**
 * A fixed rule's size, or nothing for a rule entered by price (strategy
 * templates refuse those; the order-specific readers print the price)
 */
export function sizeOf(r: {
  basis: string;
  value: string;
}): string | undefined {
  return r.basis === 'price' ? undefined : r.value;
}

/** A fixed rule's stage execution, as `stageLimitMark` reads it */
export function stageExecution(r: {
  exec: 'market' | 'limit';
  offsetPct?: string | undefined;
}): StageExecution {
  if (r.exec !== 'limit') return {};
  return r.offsetPct !== undefined
    ? { execution: 'limit', offsetPct: r.offsetPct }
    : { execution: 'limit' };
}
type StageExecution = { execution?: 'limit'; offsetPct?: string };

/**
 * The execution facet of a side: a whole-leg rule's own market / limit, else
 * the shape's mode (staged / trailing print theirs per tier)
 */
export function sideExecution(shape: PlacedSideShape): TpslRule['execution'] {
  return shape.mode === 'single' ? shape.rule.exec : shape.mode;
}

/**
 * An option template's verdict and side shapes (`optionRuleListVerdict`, the
 * server's own). A list the verdict refuses — a dirty row: every write is
 * judged by it — shows as no legs, as it always did.
 */
export function optionTemplateShape(
  tpl: Pick<TpslTemplate, 'optionRules'>,
): Extract<OptionRuleListVerdict, { ok: true }> | undefined {
  if (!tpl.optionRules) return undefined;
  const verdict = optionRuleListVerdict(tpl.optionRules);
  return verdict.ok ? verdict : undefined;
}

/**
 * Marker appended after the distance when a staged tier executes as limit;
 * empty string for market tiers. A stored max slippage is written out
 * (#1640), "0" included: it is a choice (at the trigger price), not a blank
 */
export function stageLimitMark(stage: StageExecution): string {
  if (stage.execution !== 'limit') return '';
  return stage.offsetPct !== undefined
    ? t('tpsl-limit-max-slippage-v0', { v0: stage.offsetPct })
    : t('tpsl-limit');
}

/**
 * Execution details of one rule: trigger type · execution type · trigger
 * source. Omitted items are those the distance string already makes clear: a
 * PnL-ratio trigger doesn't repeat "盈亏比" (PnL ratio), and staged/trailing
 * don't print a whole-leg execution type: trailing always executes as market
 * IOC once triggered; staged execution is **per tier** (TP tiers can be
 * limit, perps #696, options #730), printed as "（限价）" (limit) after each
 * tier's distance.
 *
 * The trigger source is printed only for option scope (perps' "触发价：…"
 * (trigger price: …) goes through the template-level `triggerPriceType`, see
 * `describePerpRules`), and **must be printed even when absent** (#307):
 * option legs with an empty `triggerPriceSource` are always judged by
 * `premium` (option mark price) in api / engine; this used to print it only
 * when the field had a value, so old strategies (no legacy single-leg
 * template stored this field) showed no trigger basis in the list and didn't
 * match neighboring cards that stored a source. The default uses the same
 * expression as the server, `?? 'premium'` — don't swap in another default
 * here; the name printed on the card must be the track the engine really
 * uses.
 */
export function ruleFacets(
  rule: Pick<TpslRule, 'triggerType' | 'execution' | 'triggerPriceSource'>,
  scope: TpslTemplate['scope'],
) {
  const parts: string[] = [];
  if (rule.triggerType !== 'rr_ratio')
    parts.push(TRIGGER_LABEL[rule.triggerType]);
  if (rule.execution !== 'staged' && rule.execution !== 'trailing')
    parts.push(EXEC_LABEL[rule.execution]);
  if (scope === 'option')
    parts.push(
      t('tpsl-trigger-source-v0', {
        v0: optionSourceLabel(rule.triggerPriceSource ?? 'premium'),
      }),
    );
  return parts;
}

/**
 * One-line strategy summary (without the applicable edition; the management
 * page appends MODE_LABEL itself). Read off the rule list: perps through
 * `describePerpRules`, options through their side shapes (#1619; before
 * that through the single-leg view the api sent along).
 *
 * Audit A8: execution details used to come from only one leg,
 * `takeProfit ?? stopLoss`, so two-leg differences like "TP executes limit,
 * SL executes market" were completely invisible in the summary — even though
 * each leg carries its own triggerType/execution/triggerPriceSource (audit A3
 * already split the form per leg). Now details are moved to a shared tail only
 * when both legs agree; otherwise each goes in parentheses after its own
 * distance segment.
 */
export function describeTemplate(tpl: TpslTemplate): string {
  return describeTemplateParts(tpl).join(' · ');
}

/**
 * `describeTemplate` before joining: one segment per side / shared facet.
 * The order confirmation prints them as rows of their own (its value cell is
 * one truncated line; the joined summary would lose its tail there).
 */
export function describeTemplateParts(tpl: TpslTemplate): string[] {
  if (tpl.rules) return describePerpRuleParts(tpl.rules, tpl);
  const shape = optionTemplateShape(tpl);
  const sideOf = (side: 'tp' | 'sl') => {
    const sh = shape?.[side];
    return sh && sh.mode !== 'none'
      ? { shape: sh, facets: sideFacets(sh, shape.sources[side], tpl.scope) }
      : undefined;
  };
  const tp = sideOf('tp');
  const sl = sideOf('sl');
  const tpFacets = tp?.facets ?? null;
  const slFacets = sl?.facets ?? null;
  const shared =
    !tpFacets ||
    !slFacets ||
    (tpFacets.length === slFacets.length &&
      tpFacets.every((v, i) => v === slFacets[i]));
  const seg = (text: string, facets: string[] | null) =>
    shared || !facets?.length
      ? text
      : // Space-separated reads fine in Chinese ("市价触发 限价执行"), but in
        // English it runs together as "Market trigger Market execution". Use
        // joinList: English comma, Chinese enumeration comma
        t('tpsl-text-v1', { text, v1: joinList(facets) });

  const parts: string[] = [];
  if (tp) parts.push(seg(describeRule('tp', tp.shape), tpFacets));
  if (sl)
    parts.push(
      // SL trailing tracks from entry: perps #698, options #734
      seg(describeRule('sl', sl.shape, true), slFacets),
    );
  if (shape?.breakeven)
    parts.push(
      shape.breakevenLadder
        ? t('tpsl-break-even-ladder-stop')
        : t('tpsl-break-even-stop-after-first-take'),
    );
  if (shared) parts.push(...(tpFacets ?? slFacets ?? []));
  return parts;
}

/** `ruleFacets` of one side of a rule list (its own source) */
export function sideFacets(
  shape: PlacedSideShape,
  source: OptionTriggerPriceSource | undefined,
  scope: TpslTemplate['scope'],
): string[] {
  const facets = ruleFacets(
    {
      triggerType: 'market_trigger',
      execution: sideExecution(shape),
      ...(source !== undefined ? { triggerPriceSource: source } : {}),
    },
    scope,
  );
  // A whole-leg limit rule's max slippage goes right after "限价执行"
  // (#1640); staged tiers carry theirs in the per-tier mark
  const slip =
    shape.mode === 'single' && shape.rule.exec === 'limit'
      ? shape.rule.offsetPct
      : undefined;
  if (slip === undefined) return facets;
  const at = facets.indexOf(EXEC_LABEL.limit);
  facets.splice(at + 1, 0, t('tpsl-max-slippage-v0', { v0: slip }));
  return facets;
}

/** Same names as the order editors (`labelOf`); see TRIGGER_TYPE_OPTIONS */
export const TRIGGER_PRICE_TYPE_LABEL: Record<PerpTriggerPriceType, string> = {
  last: labelOf({ source: 'last' }),
  mark: labelOf({ source: 'mark' }),
  index: labelOf({ source: 'index' }),
};

/**
 * One short segment per rule: fixed "+30%平50%" (+30% close 50%), trailing
 * "移动 有利方向达20% 回撤5% 平100%" (trailing, 20% favorable, 5% callback,
 * close 100%), breakeven "首批止盈后保本" (breakeven after the first TP).
 * Signs only for price change / ROE (TP favorable side +, SL unfavorable side
 * −, same convention as describeRule); the PnL basis is an amount, no sign but
 * with a currency.
 */
function describePerpRule(r: PerpTpslRule): string {
  if (r.kind === 'breakeven')
    return r.mode === 'ladder'
      ? t('tpsl-break-even-ladder-short')
      : t('tpsl-break-even-after-first-take-profit');
  if (r.kind === 'trailing' && r.side === 'sl') {
    // Perp SL side tracks from entry (#698): activation conditions left over
    // in legacy templates don't apply and aren't printed
    return t('tpsl-trailing-from-entry-retrace-cb-cbunit', {
      cb: r.cb,
      cbUnit: r.cbMode === 'spread' ? ' USDT' : '%',
      ratio: r.ratio,
    });
  }
  if (r.kind === 'trailing') {
    return t('tpsl-trailing-activate-act-unit-favour-retrace', {
      act: r.act,
      unit: r.actBasis === 'pnl' ? ' USDT' : '%',
      cb: r.cb,
      cbUnit: r.cbMode === 'spread' ? ' USDT' : '%',
      ratio: r.ratio,
    });
  }
  const head =
    r.basis === 'pnl'
      ? t('tpsl-pnl-value-usdt', { value: r.value })
      : `${r.side === 'tp' ? '+' : '-'}${r.value}%${r.basis === 'roi' ? t('tpsl-return-paren') : ''}`;
  return (
    t('tpsl-head-close-ratio', { head, ratio: r.ratio }) +
    stageLimitMark(stageExecution(r))
  );
}

/**
 * A perp rule list in one line. The trigger price is written once when every
 * rule triggers on the same price, else per side (#1629: fixed TP and fixed
 * SL each have their own type, trailing rules the strategy-level one — read
 * through `perpRuleTriggerSources`, the one reader).
 */
export function describePerpRules(
  rules: PerpTpslRule[],
  types: PerpRuleTriggerTypes,
): string {
  return describePerpRuleParts(rules, types).join(' · ');
}

type PerpRuleTriggerTypes = {
  triggerPriceType?: PerpTriggerPriceType | undefined;
  tpTriggerPriceType?: PerpTriggerPriceType | undefined;
  slTriggerPriceType?: PerpTriggerPriceType | undefined;
};

/** `describePerpRules` before joining (see describeTemplateParts) */
export function describePerpRuleParts(
  rules: PerpTpslRule[],
  types: PerpRuleTriggerTypes,
): string[] {
  const sources = perpRuleTriggerSources(types);
  const sideTypes = (side: 'tp' | 'sl') => [
    ...new Set(
      rules
        .filter((r) => r.side === side && r.kind !== 'breakeven')
        .map((r) => (r.kind === 'trailing' ? sources.strategy : sources[side])),
    ),
  ];
  const all = new Set([...sideTypes('tp'), ...sideTypes('sl')]);
  const names = (ts: PerpTriggerPriceType[]) =>
    ts.map((x) => TRIGGER_PRICE_TYPE_LABEL[x]).join(' / ');
  const label = (ts: PerpTriggerPriceType[]) =>
    t('tpsl-trigger-price-v0', { v0: names(ts) });
  const parts: string[] = [];
  for (const side of ['tp', 'sl'] as const) {
    const own = sortPerpRulesByDistance(rules.filter((r) => r.side === side));
    if (!own.length) continue;
    const ts = sideTypes(side);
    parts.push(
      `${side === 'tp' ? t('perp-take-profit') : t('perp-stop-loss')} ${own.map(describePerpRule).join(' / ')}${all.size > 1 && ts.length ? t('tpsl-side-trigger-price-paren', { v0: names(ts) }) : ''}`,
    );
  }
  // One price for every rule: written once at the end, as before (a list
  // without a stored type prints nothing, #307's caller decides)
  if (all.size <= 1 && types.triggerPriceType)
    parts.push(label([[...all][0] ?? sources.strategy]));
  return parts;
}

/**
 * The TP/SL rows of the perp order confirmation (demo e2e 2026-11-22: the
 * dialog listed contract, side, price and size but not the protection that
 * goes out with the order). First row: the strategy's name ("自定义" (Custom)
 * for the one-off from the order panel's Custom dialog); then one unlabelled
 * row per summary segment. No strategy → "未设置" (Not set), same word as the
 * option order confirmation.
 */
export function confirmTpslRows(
  tpl: TpslTemplate | undefined,
): [string, string][] {
  if (!tpl) return [[t('tpsl-tp-sl'), t('tpsl-not-set')]];
  return [
    [t('tpsl-tp-sl'), tpl.adhoc ? t('order-custom') : tpl.name],
    ...describeTemplateParts(tpl).map((seg): [string, string] => ['', seg]),
  ];
}
