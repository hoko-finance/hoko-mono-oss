import {
  CONDITIONAL_LIMIT_TTL_MINUTES,
  isValidCallbackPct,
  OPTION_LIMIT_OFFSET_PREFILL,
  OPTION_NEW_RULE_DEFAULTS,
  type OptionTpslRule,
  type OptionTriggerPriceSource,
  PERP_NEW_RULE_DEFAULTS,
  PERP_RULES_DEFAULT_TRIGGER_SOURCE,
  PERP_RULES_MAX_PER_SIDE,
  PERP_RULES_MAX_STAGES,
  PERP_SINGLE_LEG_TRIGGER_SOURCE,
  type PerpCallbackMode,
  type PerpRuleBasis,
  type PerpRuleExec,
  type PerpRuleSide,
  type PerpTpslRule,
  type PerpTriggerPriceType,
  perpRuleDistance,
  perpRulesBreakevenBlocker,
  perpRulesLadderBlocker,
  perpRulesSaveRejection,
  perpRuleTriggerSources,
  type TpslTemplate,
  type TpslTemplateUpsert,
} from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@hoko/ui';
import { Info, Trash2 } from 'lucide-react';
import { type ReactNode, useId, useMemo, useState } from 'react';
import { toast } from 'react-toastify';
import { DisabledHint, Hint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import { PropagateDialog } from '@/components/tpsl/propagate-dialog';
import {
  type TriggerSourceOption,
  TriggerSourceSelect,
} from '@/components/trigger-source-select';
import { type MessageKey, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  ruleListBackstopPlanned,
  stopUncoveredText,
} from '@/lib/breakeven-backstop';
import {
  BREAKEVEN_BLOCKER_TEXT,
  LADDER_BLOCKER_TEXT,
} from '@/lib/breakeven-blocker-text';
import {
  OPTION_RULES_LOWER_REASON_TEXT,
  optionRulesGate,
} from '@/lib/option-rule-gate';
import { PERP_RULES_LOWER_REASON_TEXT } from '@/lib/perp-orders';
import { useTemplateInflight } from '@/lib/tpsl-propagate';
import { sideUncovered } from '@/lib/tpsl-rule-cover';
import {
  useCreateTpslTemplate,
  useUpdateTpslTemplate,
} from '@/lib/tpsl-templates';
import {
  foldLegacyOptionSource,
  labelOf,
  optionSourceLabel,
  optionSourceTip,
  tpslTriggerSources,
} from '@/lib/trigger-source-labels';
import { truncTo } from '@/lib/truncate';

/**
 * TP/SL strategy form — **rule list version** (internal design handoff
 * package design_handoff_perp_tpsl_rules, plan 2b). Shared by options and
 * perps: the product is chosen on the form's second row, and the two
 * products differ mainly in "which price to judge by" (option: one trigger
 * price source on top; perp: a trigger price type in each rule's sentence,
 * one value per group, #1643).
 *
 * Model: one strategy = any number of **rules**, each with its own shape.
 *
 * Why not model by "leg": binding shape to legs (one TP scheme / one SL
 * scheme each) can't express combinations like "staged TP + a trailing TP
 * as a backstop" — which is exactly a common shape users lay out manually
 * on the **positions page**. Since templates exist to reuse those layouts,
 * they shouldn't be less expressive than manual setup. This also drops
 * "staged" as a concept: staged = several fixed rules on one side.
 *
 * Three kinds of rules:
 * · fixed      — close N% of the position at the price (several = "staged")
 * · trailing   — after activation follow the best price, close N% on the
 *   pullback
 * · breakeven  — after the first TP fills, move the SL line to the
 *   break-even price (entry adjusted for fees); closes nothing itself
 *
 * **Strategies contain no absolute prices**: templates must apply across
 * contracts, and hard-coding 65000 is meaningless. The real trigger price
 * is converted at order time from the average entry price (options:
 * premium / the selected source).
 *
 * ## How the two products are stored
 * · Perp: stores `rules` + `triggerPriceType` (rules-schema.ts); the
 *   server plans them at order time (`planRulesToSpecs`) after the same
 *   verdict this form's save gate runs (`perpRulesSaveRejection`);
 * · Option: stores the rule list too (`optionRules`, #1491 phase ②), each
 *   rule carrying the strategy's one trigger price source. Shapes the
 *   verdict refuses (ROE basis, several trailing rules on one side, mixed
 *   kinds on the stop side…) are blocked on save, with the reason as the
 *   hint (`optionRulesGate`).
 *   Editing refills the list as is; a list whose sides use different
 *   sources can't be shown with one strategy-level source and opens empty
 *   (see `templateEditableInV3`).
 */

// ---------- Form shape ----------
// Numbers are always strings, normalized to PerpTpslRule before submit

type RuleKind = PerpTpslRule['kind'];

export interface Rule {
  id: string;
  side: PerpRuleSide;
  kind: RuleKind;
  /** fixed: trigger condition */
  basis: PerpRuleBasis;
  value: string;
  /** Close ratio (unused by breakeven) */
  ratio: string;
  /**
   * breakeven: the ladder mode (#2232) — each later TP moves the stop to the
   * previous one. Perp scope only; options refuse it at the schema
   */
  ladder?: boolean;
  exec: PerpRuleExec;
  /**
   * fixed + limit: max slippage % (the limit concession from the trigger
   * price); empty = place at the trigger price. Kept while the rule is on
   * market so switching back to limit shows the same number; only written
   * under limit (`toStored`).
   */
  offsetPct: string;
  /**
   * fixed: plan as a stage even alone at 100% (`perpFixedRule.staged`,
   * #1491 phase ②). No input either; carried back as is so editing a
   * converted legacy "one 100% stage" doesn't quietly turn it single
   */
  staged?: true;
  /** trailing: activation condition */
  actBasis: PerpRuleBasis;
  act: string;
  /** trailing: callback magnitude */
  cbMode: PerpCallbackMode;
  cb: string;
}

type FormScope = TpslTemplate['scope'];

const SCOPE_OPTIONS: { value: FormScope; label: string }[] = [
  { value: 'option', label: t('shell-options') },
  { value: 'perp', label: t('misc-perpetuals') },
];
// Same names as the order panel's Custom dialog and the position editor
// (`labelOf`, "最新价 / 标记价 / 指数价"): this form used to say "市场价格 /
// 标记价格 / 指数价格" for the same three sources (demo e2e 2026-11-22)
const TRIGGER_TYPE_OPTIONS: { value: PerpTriggerPriceType; label: string }[] = [
  { value: 'last', label: labelOf({ source: 'last' }) },
  { value: 'mark', label: labelOf({ source: 'mark' }) },
  { value: 'index', label: labelOf({ source: 'index' }) },
];
/**
 * Option trigger price source options come from `lib/trigger-source-labels`
 * (single source, Issue #298). This used to expose "现货价格" (Spot price)
 * (spot), equal in value to the underlying index price, and no perp_mark;
 * now both are withdrawn and unselectable, but spot / perp_mark in existing
 * strategies must still display when opened — `sourceOptionsFor`
 * temporarily appends them at the end under their old names, otherwise
 * Select would show blank for a value not in its list.
 */
const SOURCE_OPTIONS: TriggerSourceOption<OptionTriggerPriceSource>[] =
  tpslTriggerSources().map((value) => ({
    value,
    label: optionSourceLabel(value),
    tip: optionSourceTip(value),
  }));
function sourceOptionsFor(current: OptionTriggerPriceSource) {
  return SOURCE_OPTIONS.some((o) => o.value === current)
    ? SOURCE_OPTIONS
    : [
        ...SOURCE_OPTIONS,
        {
          value: current,
          label: optionSourceLabel(current),
          tip: optionSourceTip(current),
        },
      ];
}
const BASIS_OPTIONS: { value: PerpRuleBasis; label: string }[] = [
  { value: 'change', label: t('tpsl-change') },
  { value: 'roi', label: t('tpsl-return') },
  { value: 'pnl', label: t('tpsl-pnl') },
];
const EXEC_OPTIONS: { value: PerpRuleExec; label: string }[] = [
  { value: 'market', label: t('order-market') },
  { value: 'limit', label: t('order-limit') },
];
const CALLBACK_MODE_OPTIONS: { value: PerpCallbackMode; label: string }[] = [
  { value: 'ratio', label: t('tpsl-ratio-bare') },
  { value: 'spread', label: t('tpsl-spread') },
];
/**
 * On switching to option, normalize bases options can't express (#978):
 * options have only % change and only ratio pullback (see RuleSentence's
 * basisOptions). ROE / PnL amount can't convert to % change (options have
 * no leverage, and notional value is only known at order time), nor can a
 * spread convert to a ratio — so **clear the values for the user to
 * refill** rather than guess a number; returns how many were cleared, for
 * the caller to hint. Perps can express every option basis, so switching
 * back to perp needs no change.
 */
export function normalizeRulesForScope(
  rules: readonly Rule[],
  scope: FormScope,
): { rules: Rule[]; cleared: number } {
  if (scope !== 'option') return { rules: [...rules], cleared: 0 };
  let cleared = 0;
  const next = rules.map((r) => {
    let out = r;
    if (r.kind === 'fixed' && r.basis !== 'change') {
      out = { ...out, basis: 'change', value: '' };
      cleared++;
    }
    if (r.kind === 'trailing' && r.actBasis !== 'change') {
      out = { ...out, actBasis: 'change', act: '' };
      cleared++;
    }
    if (r.kind === 'trailing' && r.cbMode !== 'ratio') {
      out = { ...out, cbMode: 'ratio', cb: '' };
      cleared++;
    }
    return out;
  });
  return { rules: next, cleared };
}

/**
 * Whether the SL side is **staged**: several fixed, one fixed closing less
 * than 100% (placed as a one-tier staged), or a fixed with a trailing SL
 * beside it (#993, staged + trailing tail; the fixed one closing all is
 * also one tier). Staged SL is always market (#926): in a sharp drop a
 * limit order may not catch up, and resting unfilled is as good as no SL —
 * the verdict returns `staged_limit_unsupported` for it, so the form just
 * doesn't offer it.
 */
function slStaged(
  rules: readonly { side: PerpRuleSide; kind: string; ratio?: string }[],
): boolean {
  const fixed = rules.filter((r) => r.side === 'sl' && r.kind === 'fixed');
  if (fixed.length > 1) return true;
  if (
    fixed.length &&
    rules.some((r) => r.side === 'sl' && r.kind === 'trailing')
  )
    return true;
  const ratio = Number(fixed[0]?.ratio ?? '');
  return fixed.length === 1 && ratio > 0 && ratio < 100;
}

/**
 * Before submit, force staged SL execution to market (the UI already shows
 * market; this writes it into the data)
 */
function marketSlStages(rules: PerpTpslRule[]): PerpTpslRule[] {
  if (!slStaged(rules)) return rules;
  return rules.map((r) => {
    if (r.kind !== 'fixed' || r.side !== 'sl' || r.exec === 'market') return r;
    const { offsetPct: _drop, ...rest } = r;
    return { ...rest, exec: 'market' };
  });
}

/**
 * Quote currency: follows the contract once contract context is wired in;
 * a placeholder for now
 */
const QUOTE = 'USDT';
/**
 * Anchor and leverage for the conversion examples in ⓘ, display only
 * (replaced with the current mark price and leverage once order context is
 * wired in). Options anchor on premium and have no leverage dimension, so
 * the example numbers and wording switch accordingly.
 */
const DEMO_ENTRY = 60000;
const DEMO_LEVERAGE = 10;
const DEMO_PREMIUM = 1000;
const demoEntry = (scope: FormScope) =>
  scope === 'option' ? DEMO_PREMIUM : DEMO_ENTRY;
const demoTitle = (scope: FormScope, entry: string) =>
  scope === 'option'
    ? t('tpsl-example-long-option-entry-premium-entry', { entry })
    : t('tpsl-example-long-entry-entry', { entry });

const NUM_INPUT_RE = /^\d*(\.\d{0,8})?$/;
const num = (s: string): number => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number): number => Math.round(n * 100) / 100;
const fmtPrice = (n: number): string =>
  n.toLocaleString('en-US', { maximumFractionDigits: 0 });
const basisSuffix = (b: PerpRuleBasis): string => (b === 'pnl' ? QUOTE : '%');
const callbackSuffix = (m: PerpCallbackMode): string =>
  m === 'spread' ? QUOTE : '%';
/**
 * Normalizes an input string to a form zod decimal accepts ("5." → "5",
 * ".5" → "0.5")
 */
const normNum = (s: string): string =>
  s.replace(/\.$/, '').replace(/^\./, '0.');

/**
 * Rule ids use an incrementing sequence and **must be stable**: rules can
 * be deleted from the middle, and index keys would make React reuse DOM
 * nodes — along with focus and the Chinese IME composition buffer — for
 * neighboring rules.
 */
let seq = 0;
const nextId = () => `v3-${++seq}`;
const newRule = (
  side: PerpRuleSide,
  kind: RuleKind,
  exec: Rule['exec'] = 'market',
): Rule => ({
  id: nextId(),
  side,
  kind,
  basis: 'change',
  value: '',
  ratio: kind === 'trailing' ? '100' : '',
  exec,
  offsetPct: '',
  actBasis: 'change',
  act: '',
  cbMode: 'ratio',
  cb: '',
});

/**
 * A rule added with "+", at the side × kind execution default of its
 * product: perp (#1629, `PERP_NEW_RULE_DEFAULTS`) fixed TP limit with an
 * empty max slippage, the rest market; option (#1631,
 * `OPTION_NEW_RULE_DEFAULTS`) fixed TP limit with 2% max slippage, the rest
 * market. Staged stops are forced to market elsewhere (`marketSlStages`).
 */
export function newFormRule(
  scope: FormScope,
  side: PerpRuleSide,
  kind: RuleKind,
): Rule {
  if (kind === 'breakeven') return newRule(side, kind);
  if (scope === 'option') {
    const d = OPTION_NEW_RULE_DEFAULTS[side][kind];
    return { ...newRule(side, kind, d.exec), offsetPct: d.offsetPct };
  }
  return newRule(side, kind, PERP_NEW_RULE_DEFAULTS[side][kind].exec);
}

/**
 * A rule edit, plus the option max-slippage prefill (#1631): switching an
 * option rule to limit with the cell empty fills `OPTION_LIMIT_OFFSET_PREFILL`
 * — a stop switched to limit at 0% (= at the trigger price) is the one most
 * likely to rest unfilled in a fast drop.
 */
export function patchFormRule(
  scope: FormScope,
  r: Rule,
  patch: Partial<Rule>,
): Rule {
  const next = { ...r, ...patch };
  return scope === 'option' &&
    patch.exec === 'limit' &&
    r.exec !== 'limit' &&
    next.offsetPct.trim() === ''
    ? { ...next, offsetPct: OPTION_LIMIT_OFFSET_PREFILL }
    : next;
}

/** Stored format → form (refill when editing) */
function fromStored(r: PerpTpslRule): Rule {
  const base = newRule(r.side, r.kind);
  if (r.kind === 'fixed')
    return {
      ...base,
      basis: r.basis,
      value: r.value,
      ratio: r.ratio,
      exec: r.exec,
      offsetPct: r.offsetPct ?? '',
      ...(r.staged ? { staged: true as const } : {}),
    };
  if (r.kind === 'trailing')
    return {
      ...base,
      actBasis: r.actBasis,
      act: r.act ?? '',
      cbMode: r.cbMode,
      cb: r.cb,
      ratio: r.ratio,
    };
  return r.mode === 'ladder' ? { ...base, ladder: true } : base;
}

/**
 * Form → stored format. Unfilled numbers stay as empty strings (for derived
 * computation; validate guarantees everything is filled before submit).
 * The max slippage is written only under limit execution; an empty cell
 * (or a lone ".") stores none = place at the trigger price.
 */
function toStored(r: Rule): PerpTpslRule {
  // `mode` only for the ladder: an untouched strategy stays byte for byte
  if (r.kind === 'breakeven')
    return r.ladder
      ? { kind: 'breakeven', side: 'sl', mode: 'ladder' }
      : { kind: 'breakeven', side: 'sl' };
  if (r.kind === 'trailing')
    return {
      kind: 'trailing',
      side: r.side,
      actBasis: r.actBasis,
      // A perp SL tracking from entry has no activation condition: don't write
      // the empty string (it'd be an invalid decimal)
      ...(r.act !== '' ? { act: normNum(r.act) } : {}),
      cbMode: r.cbMode,
      cb: normNum(r.cb),
      ratio: normNum(r.ratio),
    };
  return {
    kind: 'fixed',
    side: r.side,
    basis: r.basis,
    value: normNum(r.value),
    ratio: normNum(r.ratio),
    exec: r.exec,
    ...(r.exec === 'limit' && normNum(r.offsetPct) !== ''
      ? { offsetPct: normNum(r.offsetPct) }
      : {}),
    ...(r.staged ? { staged: true as const } : {}),
  };
}

/**
 * Execution order = trigger distance from near to far (definition in
 * @hoko/schemas, shared with the list summary)
 */
const sortByDistance = (rules: Rule[]): Rule[] =>
  rules
    .slice()
    .sort(
      (a, b) => perpRuleDistance(toStored(a)) - perpRuleDistance(toStored(b)),
    );

/**
 * Same side with "identical trigger conditions": they'd fire together at
 * the same moment, effectively one rule split into two
 */
function signatureOf(r: Rule): string {
  if (r.kind === 'breakeven') return 'be';
  if (r.kind === 'trailing')
    return `t|${r.actBasis}|${num(r.act)}|${r.cbMode}|${num(r.cb)}`;
  return `f|${r.basis}|${num(r.value)}`;
}
/**
 * Trailing on the SL side = a trailing stop **effective from entry, based
 * on the entry price** (perp #698, option #734): no activation condition.
 * Both planners write "activation price = entry price + hard-stop line =
 * entry price × (1 − pullback)", and the engine takes whichever of the two
 * lines exits earlier. `scope` stays: it's the single entry point for all
 * per-product criteria in this form; if the two products diverge again,
 * change it here.
 */
function trailsFromEntry(r: Rule, _scope: FormScope): boolean {
  return r.side === 'sl' && r.kind === 'trailing';
}

function isFilled(r: Rule, scope: FormScope): boolean {
  if (r.kind !== 'trailing') return num(r.value) > 0;
  return (trailsFromEntry(r, scope) || num(r.act) > 0) && num(r.cb) > 0;
}

// ---------- ⓘ conversion examples ----------
// All computed live from this rule's own numbers

function TipBody(props: { title: string; lines: string[]; note: string }) {
  return (
    <div className='flex flex-col gap-1.5 text-left'>
      <div className='font-semibold text-foreground'>{props.title}</div>
      {props.lines.map((line) => (
        <div key={line} className='font-mono text-muted-foreground'>
          {line}
        </div>
      ))}
      <div className='text-faint'>{props.note}</div>
    </div>
  );
}

/**
 * The worked example's limit line (#1640). The demo is a long, so the close
 * sells and the max slippage concedes **downward** from the trigger price.
 *
 * The conceded price is truncated to two decimals instead of going through
 * `fmtPrice` (whole numbers, rounded): on the option demo premium of 1000 a
 * 0.04% slippage is 999.6, which rounded reads "1,000" — the trigger price
 * itself, as if the slippage did nothing. Truncation also keeps it on the
 * conceded side of the trigger for any positive slippage, and matches the
 * repo's display rule (`lib/truncate.ts`).
 */
export function limitExampleLine(offsetPct: string, price: number): string {
  const slip = normNum(offsetPct);
  if (slip === '')
    return t('tpsl-limit-order-placed-near-price-extreme', {
      price: fmtPrice(price),
    });
  return t('tpsl-limit-order-max-slippage-near-price', {
    v: num(slip),
    price: truncTo(price * (1 - num(slip) / 100), 2).toLocaleString('en-US', {
      maximumFractionDigits: 2,
    }),
  });
}

function fixedTip(
  r: Rule,
  pos: { before: number; after: number } | undefined,
  scope: FormScope,
  all: Rule[],
): ReactNode {
  const note = t('tpsl-template-stores-only-relative-values-another');
  const v = num(r.value);
  const ratio = num(r.ratio);
  if (!(v > 0))
    return (
      <TipBody
        title={t('tpsl-enter-values-see-worked-example-here')}
        lines={[]}
        note={note}
      />
    );

  const execLabel = r.exec === 'limit' ? t('order-limit') : t('order-market');
  const tail =
    ratio > 0 && pos
      ? t('tpsl-position-goes-from-before-after', {
          before: pos.before,
          after: pos.after,
        })
      : '';

  const entry = demoEntry(scope);
  if (r.basis === 'pnl') {
    return (
      <TipBody
        title={demoTitle(scope, fmtPrice(entry))}
        lines={[
          t('tpsl-unrealized-pl-position-reaches-v-quote', {
            pl: r.side === 'tp' ? t('tpsl-profit') : t('tpsl-loss'),
            v,
            quote: QUOTE,
            exec: execLabel,
            ratio: ratio || '—',
            tail,
          }),
        ]}
        note={t('tpsl-pnl-basis-uses-actual-position')}
      />
    );
  }

  // ROE includes leverage: convert back to price % change first, then to a
  // price level
  const movePct = r.basis === 'roi' ? v / DEMO_LEVERAGE : v;
  const sign = r.side === 'tp' ? 1 : -1;
  const price = entry * (1 + (sign * movePct) / 100);
  const lines: string[] = [];
  if (r.basis === 'roi') {
    lines.push(
      t('tpsl-lev-leverage-v-return-move-price', {
        lev: DEMO_LEVERAGE,
        v,
        move: round2(movePct),
      }),
    );
  }
  lines.push(
    t('tpsl-price-reaches-price-sign-move-exec', {
      price: fmtPrice(price),
      sign: sign > 0 ? '+' : '−',
      move: round2(movePct),
      exec: execLabel,
      ratio: ratio || '—',
      tail,
    }),
  );
  if (r.exec === 'limit') {
    lines.push(limitExampleLine(r.offsetPct, price));
    /**
     * Staged TP tiers (perp #696, option #730) are placed by the platform as
     * GTC limit close orders with a TTL; a perp single-tier limit TP closing
     * 100% goes through the exchange-native attached order with no such
     * thing, so this is said only when staged. (Option single-tier limit is
     * also platform-placed; that note lives in the detail's
     * LIMIT_EXEC_TTL_NOTE.) The behavior is the engine's
     * rearmAfterLegExpired: cancel on expiry, the leg revives, and it's
     * re-placed if the price is still beyond the line.
     */
    const staged =
      num(r.ratio) < 100 ||
      all.filter((x) => x.side === r.side && x.kind !== 'breakeven').length > 1;
    if (r.side === 'tp' && staged) {
      lines.push(
        t('tpsl-staged-limit-stages-placed-platform-unfilled', {
          min: CONDITIONAL_LIMIT_TTL_MINUTES,
        }),
      );
    }
  }
  return (
    <TipBody
      title={demoTitle(scope, fmtPrice(entry))}
      lines={lines}
      note={note}
    />
  );
}

/**
 * Trailing rules are most easily misread as "trigger price = activation
 * price". This walks through "the line moves" with numbers.
 *
 * Activation and the extreme are always in the **favorable direction**,
 * regardless of TP/SL (audit M2): for a long, a trailing SL likewise
 * follows the high and fires on the pullback; the engine's
 * evaluateTrailing takes the favorable extreme. So both legs share the
 * same long example, without flipping direction by tp/sl.
 */
/**
 * TP-side "staged + trailing tail" (internal plan "Perp Tpsl Fixed +
 * Trailing Tail Plan" §6): when the tail leg's **activation magnitude is
 * below** some fixed TP, the price can activate and exit on the pullback
 * without ever touching that fixed tier — the tail leg fills **before** it,
 * becomes the "first TP", and breakeven takes effect accordingly.
 * Semantically consistent, but users often don't expect it, so say so in
 * place; not blocked (the verdict doesn't constrain the activation
 * magnitude either).
 *
 * The criterion can only compare **activation magnitudes** (Issue #694):
 * it used to compare "the earliest exit magnitude when pulling back right
 * after activation, (1 + act%)(1 − cb%) − 1", which measures the tail
 * leg's worst exit being below the fixed tier, unrelated to which fills
 * first — activation +1.5%, pullback 0.5% against a +1% fixed tier
 * reported "may fill before the fixed tier", yet the price must cross +1%
 * before reaching +1.5%, so the fixed tier always fires first: a false
 * alarm. An activation magnitude **equal** to the fixed magnitude isn't
 * flagged either: both cross at the same price, the fixed tier executes on
 * the spot, and the tail leg still waits for a pullback.
 * Applies only to perps with % change basis: other bases are converted at
 * order time and judged then.
 */
export function trailingTailWarning(
  r: Rule,
  all: Rule[],
  _scope: FormScope,
): string | null {
  // Both perps and options (#736) have "staged + trailing tail"; template
  // tiers only use magnitude bases (strategies reject hard-coded price
  // levels), so comparing activation magnitudes suffices
  if (r.kind !== 'trailing' || r.side !== 'tp') return null;
  if (r.actBasis !== 'change') return null;
  const act = num(r.act);
  if (!(act > 0)) return null;
  const beyond = all
    .filter(
      (x) => x.side === 'tp' && x.kind === 'fixed' && x.basis === 'change',
    )
    .map((x) => num(x.value))
    .filter((v) => v > act);
  if (!beyond.length) return null;
  // Name the nearest one: it's the first to be preempted; farther ones
  // likewise
  return t('tpsl-activation-act-below-fixed-take-profit', {
    act: round2(act),
    fixed: round2(Math.min(...beyond)),
  });
}

/**
 * The ⓘ for a trailing SL tracking from entry (#698): walks through "a line
 * exists from entry, and rises as the price rises" with numbers. Both
 * examples start from the entry price, matching the planner's formulas one
 * to one (hard-stop line = entry price × (1 − pullback); past the entry
 * price, line = high × (1 − pullback)).
 */
function trailFromEntryTip(r: Rule, scope: FormScope): ReactNode {
  const note = t('tpsl-active-from-entry-stop-line-starts');
  const cb = num(r.cb);
  if (r.cbMode !== 'ratio' || !(cb > 0))
    return (
      <TipBody
        title={t('tpsl-stop-line-rises-market')}
        lines={[]}
        note={note}
      />
    );
  const entry = demoEntry(scope);
  const line0 = entry * (1 - cb / 100);
  const peak = entry * 1.1;
  const line1 = peak * (1 - cb / 100);
  return (
    <TipBody
      title={demoTitle(scope, fmtPrice(entry))}
      lines={[
        t('tpsl-right-after-entry-stop-line-entry', {
          entry: fmtPrice(entry),
          rest: round2(100 - cb),
          line: fmtPrice(line0),
        }),
        t('tpsl-rises-peak-stop-line-lifts-line', {
          peak: fmtPrice(peak),
          line: fmtPrice(line1),
        }),
        t('tpsl-pulls-back-from-peak-line-closed', {
          peak: fmtPrice(peak),
          line: fmtPrice(line1),
        }),
      ]}
      note={note}
    />
  );
}

function trailingTip(r: Rule, isTp: boolean, scope: FormScope): ReactNode {
  const note = t('tpsl-activation-only-start-trailing-now-switch');
  const act = num(r.act);
  const cb = num(r.cb);
  if (
    r.actBasis !== 'change' ||
    r.cbMode !== 'ratio' ||
    !(act > 0) ||
    !(cb > 0)
  )
    return (
      <TipBody
        title={t('tpsl-trigger-price-moves-market')}
        lines={[]}
        note={note}
      />
    );

  const entry = demoEntry(scope);
  const trigger = entry * (1 + act / 100);
  const line1 = trigger * (1 - cb / 100);
  const peak = trigger * 1.11;
  const line2 = peak * (1 - cb / 100);
  return (
    <TipBody
      title={
        isTp
          ? demoTitle(scope, fmtPrice(entry))
          : t('tpsl-title-trailing-stop-follows-high-same', {
              title: demoTitle(scope, fmtPrice(entry)),
            })
      }
      lines={[
        t('tpsl-price-reaches-trigger-act-trailing-starts', {
          trigger: fmtPrice(trigger),
          act,
          rest: round2(100 - cb),
          line: fmtPrice(line1),
        }),
        t('tpsl-runs-peak-trigger-line-lifts-line', {
          peak: fmtPrice(peak),
          line: fmtPrice(line2),
        }),
        t('tpsl-pulls-back-from-peak-line-closed', {
          peak: fmtPrice(peak),
          line: fmtPrice(line2),
        }),
      ]}
      // The three example lines already demonstrate "the line moves"; the
      // ending only restates the mechanism — don't contrast it with a
      // nonexistent "fixed at the activation price" calculation; two
      // conflicting sets of numbers don't teach the user how to use it
      note={note}
    />
  );
}

function breakevenTip(all: Rule[], scope: FormScope): ReactNode {
  const note = t('tpsl-break-even-moves-stop-adds-backstop');
  const sl = all.find(
    (r) => r.side === 'sl' && r.kind === 'fixed' && num(r.value) > 0,
  );
  // A perp trailing SL (tracking from entry, #698) also supports breakeven
  // (#710): starting line = entry price × (1 − pullback)
  const trailSl = all.find(
    (r) => trailsFromEntry(r, scope) && r.cbMode === 'ratio' && num(r.cb) > 0,
  );
  const tp = sortByDistance(
    all.filter((r) => r.side === 'tp' && r.kind !== 'breakeven'),
  )[0];
  if ((!sl && !trailSl) || !tp)
    return (
      <TipBody
        title={t('tpsl-example-needs-one-stop-loss-rule')}
        lines={[]}
        note={note}
      />
    );

  const entry = demoEntry(scope);
  const slPct = sl ? num(sl.value) : num(trailSl?.cb ?? '');
  const slPrice = entry * (1 - slPct / 100);
  const tpPct = num(tp.value) || num(tp.act);
  const tpPrice = entry * (1 + tpPct / 100);
  return (
    <TipBody
      title={t('tpsl-title-stop-loss-pct-price', {
        title: demoTitle(scope, fmtPrice(entry)),
        pct: slPct,
        price: fmtPrice(slPrice),
      })}
      lines={[
        t('tpsl-first-take-profit-fills-price-pct', {
          price: fmtPrice(tpPrice),
          pct: tpPct,
        }),
        t('tpsl-stop-loss-line-moves-once-from', {
          from: fmtPrice(slPrice),
          to: fmtPrice(entry),
        }),
        ...(sl
          ? []
          : [t('tpsl-from-then-stop-line-higher-entry', { cb: slPct })]),
        t('tpsl-if-market-falls-back-after-rest', {
          price: fmtPrice(entry),
        }),
      ]}
      note={note}
    />
  );
}

// ---------- Inline controls: in-sentence dropdowns and numbers ----------

/**
 * A number inside the sentence. Looks like dashed-underlined text but is
 * actually an input — a rule reads as a human sentence rather than a form.
 * Width follows content; don't stretch it to the full row.
 */
function InlineNum(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  ariaLabel: string;
  width?: string;
}) {
  return (
    <input
      type='text'
      inputMode='decimal'
      value={props.value}
      placeholder={props.placeholder ?? ''}
      aria-label={props.ariaLabel}
      onChange={(e) => {
        if (NUM_INPUT_RE.test(e.target.value)) props.onChange(e.target.value);
      }}
      className={`${props.width ?? 'w-12'} border-0 border-faint/60 border-b border-dashed bg-transparent px-0.5 py-px text-center font-mono text-[12.5px] text-primary outline-none placeholder:font-sans placeholder:text-faint focus:border-primary`}
    />
  );
}

/**
 * A dropdown inside the sentence: no border or background, just a dashed
 * underline, same look as InlineNum
 */
function InlineSelect<T extends string>(props: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  label: string;
  /** A line on top of the open list, e.g. which rules share the value */
  note?: string;
}) {
  // With only one option it's no longer a "choice": render plain text rather
  // than letting the user open an empty dropdown. Holds only when the current
  // value **is** that option: if the value isn't in the list (product
  // switched, dirty legacy data), printing the first option's name passes off
  // a nonexistent basis as the actual value — the user reads "涨跌幅" (%
  // change) while ROE is stored, and when the save is rejected there's no
  // control to fix it (#978). In that case show the dropdown as usual so the
  // user picks one
  if (props.options.length === 1 && props.options[0]?.value === props.value) {
    return (
      <span className='text-primary'>
        {props.options[0]?.label ?? props.value}
      </span>
    );
  }
  return (
    <Select value={props.value} onValueChange={(v) => props.onChange(v as T)}>
      <SelectTrigger
        aria-label={props.label}
        // Read by component tests: happy-dom never mounts Radix's item list,
        // so SelectValue stays empty there
        data-value={props.value}
        className='inline-flex h-auto w-auto gap-0.5 rounded-none border-0 border-faint/60 border-b border-dashed bg-transparent px-0.5 py-px text-[12.5px] text-primary shadow-none hover:border-primary focus-visible:ring-0'
      >
        <SelectValue placeholder={t('tpsl-choose-basis')} />
      </SelectTrigger>
      <SelectContent align='start'>
        <SelectGroup>
          {props.note && (
            <SelectLabel className='max-w-64 whitespace-normal text-pretty leading-relaxed'>
              {props.note}
            </SelectLabel>
          )}
          {props.options.map((o) => (
            <SelectItem key={o.value} value={o.value} className='text-[12px]'>
              {o.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

function TipIcon(props: { text: ReactNode }) {
  return (
    <Hint
      text={props.text}
      side='top'
      className='ml-1 inline-flex align-middle'
    >
      <Info size={13} className='text-faint' />
    </Hint>
  );
}

// ---------- One rule = one sentence ----------

/**
 * The direction word in the sentence's "向{dir}方向达" (reaches x% in the
 * {dir} direction). Says only "favorable / adverse", not +/-: a perp
 * short's TP moves downward (audit W-L4).
 *
 * Fixed tiers split by TP/SL; **trailing rules are always "favorable"**:
 * activation and the extreme are always in the favorable direction,
 * regardless of TP/SL (audit M2, same basis as the planner
 * `planRulesToSpecs`). The two branches once shared one `dir`, so an
 * option SL-side trailing rule read "向不利方向达 x% 后开始跟踪" (Start
 * tracking after reaching x% in the adverse direction) (#705), which users
 * would take literally as tracking only after losing x% — the exact
 * opposite of actual execution.
 */
export function ruleDirWord(r: Pick<Rule, 'kind' | 'side'>): string {
  if (r.kind === 'trailing') return t('tpsl-favorable');
  return r.side === 'tp' ? t('tpsl-favorable') : t('tpsl-adverse');
}

/**
 * Which perp trigger price type a rule's sentence shows and edits (#1643).
 * The form keeps one value per group, not one per rule: fixed TP and fixed SL
 * are stored per side (`tpTriggerPriceType` / `slTriggerPriceType`) because
 * OKX staged requires every tier of a side on one type (51080), and the
 * trailing rules read the strategy-level `triggerPriceType`. So every rule of
 * a group shows the same dropdown, and picking in one row changes them all.
 */
export type PerpTriggerGroup = 'tp' | 'sl' | 'trailing';
export function perpTriggerGroup(
  r: Pick<Rule, 'kind' | 'side'>,
): PerpTriggerGroup | undefined {
  if (r.kind === 'trailing') return 'trailing';
  if (r.kind === 'fixed') return r.side;
  return undefined;
}

interface RuleTrigger {
  value: PerpTriggerPriceType;
  onChange: (v: PerpTriggerPriceType) => void;
}
type PerpRuleTriggers = Record<PerpTriggerGroup, RuleTrigger>;

const TRIGGER_GROUP_TEXT: Record<
  PerpTriggerGroup,
  { label: MessageKey; note: MessageKey }
> = {
  tp: {
    label: 'tpsl-tp-trigger-price-type',
    note: 'tpsl-tp-trigger-price-type-hint',
  },
  sl: {
    label: 'tpsl-sl-trigger-price-type',
    note: 'tpsl-sl-trigger-price-type-hint',
  },
  trailing: {
    label: 'tpsl-trailing-trigger-price-type',
    note: 'tpsl-trailing-trigger-price-type-hint',
  },
};

/**
 * The sentence's lead "按 [市场价格▾]，" (On [Market price▾]): the type
 * decides **when** the rule fires, so it heads the condition rather than
 * sitting next to "以限价…平掉" (close with a limit order…), where it would
 * read as the fill price.
 */
function TriggerLead(props: { group: PerpTriggerGroup; trigger: RuleTrigger }) {
  const text = TRIGGER_GROUP_TEXT[props.group];
  return tNodes('tpsl-rule-trigger-price-lead', {
    select: (
      <InlineSelect
        value={props.trigger.value}
        onChange={props.trigger.onChange}
        options={TRIGGER_TYPE_OPTIONS}
        label={t(text.label)}
        note={t(text.note)}
      />
    ),
  });
}

/**
 * The breakeven rule's ladder switch (#2232). Offered only where the ladder
 * differs from plain breakeven (`perpRulesLadderBlocker`, the one criterion
 * the server checks too); greyed with the reason otherwise. A switch left on
 * after the shape stops qualifying stays on and blocks saving (`validate`),
 * so the user sees why instead of the mode silently dropping.
 */
function LadderSwitch(props: {
  rule: Rule;
  all: Rule[];
  onChange: (ladder: boolean) => void;
}) {
  const id = useId();
  const blocker = perpRulesLadderBlocker(props.all);
  const reason = blocker ? LADDER_BLOCKER_TEXT[blocker] : undefined;
  const on = props.rule.ladder === true;
  return (
    <span className='ml-2 inline-flex items-center gap-1.5 align-middle'>
      <DisabledHint text={on ? undefined : reason}>
        <Switch
          id={id}
          checked={on}
          disabled={!on && Boolean(reason)}
          onCheckedChange={props.onChange}
          className='scale-75'
        />
      </DisabledHint>
      <label htmlFor={id} className='cursor-pointer'>
        {t('tpsl-ladder-switch')}
      </label>
      <TipIcon text={t('tpsl-ladder-tip')} />
      {/* Inline, not only in the tooltip: touch has no hover */}
      {reason && (
        <span
          className={cn(
            'block text-[10.5px] leading-relaxed',
            on ? 'text-warning' : 'text-muted-foreground',
          )}
        >
          {reason}
        </span>
      )}
    </span>
  );
}

function RuleSentence(props: {
  scope: FormScope;
  rule: Rule;
  all: Rule[];
  /**
   * "Remaining position before/after firing", accumulated in execution
   * order, same basis as the group header's cumulative close
   */
  pos: { before: number; after: number } | undefined;
  index: number;
  duplicate: boolean;
  /**
   * Explanation when a breakeven rule loses its precondition (fewer than two
   * TP tiers / no SL to move); undefined = fine
   */
  orphanBreakeven: string | undefined;
  /** Perp only: the trigger price type of this rule's group */
  trigger: RuleTrigger | undefined;
  onChange: (patch: Partial<Rule>) => void;
  onRemove: () => void;
}) {
  const { rule: r, pos, scope } = props;
  const group = perpTriggerGroup(r);
  const lead =
    props.trigger && group ? (
      <TriggerLead group={group} trigger={props.trigger} />
    ) : null;
  const isTp = r.side === 'tp';
  const set = props.onChange;
  /**
   * Options have only the % change basis (no leverage, so ROE and % change
   * are the same number; the option API doesn't accept PnL amounts) and
   * only ratio pullback (a spread is an absolute price level, which the
   * option API doesn't accept either). With only one option left, no
   * dropdown; it's written into the sentence directly.
   */
  const basisOptions =
    scope === 'option'
      ? BASIS_OPTIONS.filter((o) => o.value === 'change')
      : BASIS_OPTIONS;
  const callbackOptions =
    scope === 'option'
      ? CALLBACK_MODE_OPTIONS.filter((o) => o.value === 'ratio')
      : CALLBACK_MODE_OPTIONS;
  /**
   * Staged SL: execution mode locked to market, not selectable (#926)
   */
  const execLocked = r.side === 'sl' && slStaged(props.all);
  const dir = ruleDirWord(r);
  const warned = props.duplicate || Boolean(props.orphanBreakeven);
  const tailWarning = trailingTailWarning(r, props.all, scope);

  return (
    <div
      className={`flex items-start gap-2.5 border-border/60 border-t py-2 ${
        warned ? 'bg-warning/6' : ''
      }`}
    >
      <span className='w-3.5 shrink-0 pt-1 font-mono text-[11px] text-faint'>
        {props.index}
      </span>

      <div className='min-w-0 flex-1 text-[12.5px] text-muted-foreground leading-8'>
        {r.kind === 'fixed' && (
          <>
            {lead}
            {t('tpsl-when')}{' '}
            <InlineSelect
              value={r.basis}
              onChange={(basis) => set({ basis })}
              options={basisOptions}
              label={t('tpsl-trigger-condition-basis')}
            />{' '}
            {t('tpsl-moves-dir-direction', { dir })}{' '}
            <InlineNum
              value={r.value}
              onChange={(value) => set({ value })}
              placeholder='30'
              ariaLabel={
                isTp
                  ? t('tpsl-take-profit-distance')
                  : t('tpsl-stop-loss-distance')
              }
            />
            {basisSuffix(r.basis)} {t('tpsl-use')}{' '}
            {execLocked ? (
              <Hint text={t('tpsl-staged-stop-loss-always-market')}>
                <span className='text-foreground underline decoration-dotted underline-offset-4'>
                  {t('order-market')}
                </span>
              </Hint>
            ) : (
              <InlineSelect
                value={r.exec}
                onChange={(exec) => set({ exec })}
                options={EXEC_OPTIONS}
                label={t('order-execution')}
              />
            )}
            {/* #1640: the same max slippage cell as the other TP/SL entries
                (#1626 label and ⓘ). A staged stop is locked to market, so
                it has none */}
            {!execLocked &&
              r.exec === 'limit' &&
              tNodes('tpsl-sentence-max-slippage', {
                label: t('tpsl-max-slippage'),
                // One unit so a narrow sheet doesn't wrap the % or ⓘ away
                // from the number
                input: (
                  <span className='whitespace-nowrap'>
                    <InlineNum
                      value={r.offsetPct}
                      onChange={(offsetPct) => set({ offsetPct })}
                      placeholder='0'
                      ariaLabel={t('tpsl-max-slippage')}
                      width='w-10'
                    />
                    %
                    <TipIcon text={t('tpsl-max-slippage-limit-offset-pct')} />
                  </span>
                ),
              })}{' '}
            {t('tpsl-order-close')}{' '}
            <InlineNum
              value={r.ratio}
              onChange={(ratio) => set({ ratio })}
              placeholder='50'
              ariaLabel={t('positions-share-close')}
            />
            {t('tpsl-position')}
            <TipIcon text={fixedTip(r, pos, scope, props.all)} />
          </>
        )}

        {r.kind === 'trailing' && trailsFromEntry(r, scope) && (
          <>
            {lead}
            {t('tpsl-trail-from-entry-price-when-pulls')}{' '}
            <InlineSelect
              value={r.cbMode}
              onChange={(cbMode) => set({ cbMode })}
              options={callbackOptions}
              label={t('tpsl-retracement-basis')}
            />{' '}
            {t('tpsl-callback')}{' '}
            <InlineNum
              value={r.cb}
              onChange={(cb) => set({ cb })}
              placeholder='5'
              ariaLabel={t('tpsl-retracement')}
            />
            {callbackSuffix(r.cbMode)} {t('tpsl-close-market')}{' '}
            <InlineNum
              value={r.ratio}
              onChange={(ratio) => set({ ratio })}
              placeholder='100'
              ariaLabel={t('positions-share-close')}
            />
            {t('tpsl-position')}
            <TipIcon text={trailFromEntryTip(r, scope)} />
          </>
        )}

        {r.kind === 'trailing' && !trailsFromEntry(r, scope) && (
          <>
            {lead}
            {t('tpsl-when')}{' '}
            <InlineSelect
              value={r.actBasis}
              onChange={(actBasis) => set({ actBasis })}
              options={basisOptions}
              label={t('tpsl-activation-basis')}
            />{' '}
            {t('tpsl-moves-dir-direction', { dir })}{' '}
            <InlineNum
              value={r.act}
              onChange={(act) => set({ act })}
              placeholder='20'
              ariaLabel={t('tpsl-activation-move')}
            />
            {basisSuffix(r.actBasis)}{' '}
            {t('tpsl-start-trailing-when-pulls-back-from')}{' '}
            <InlineSelect
              value={r.cbMode}
              onChange={(cbMode) => set({ cbMode })}
              options={callbackOptions}
              label={t('tpsl-retracement-basis')}
            />{' '}
            {t('tpsl-callback')}{' '}
            <InlineNum
              value={r.cb}
              onChange={(cb) => set({ cb })}
              placeholder='5'
              ariaLabel={t('tpsl-retracement')}
            />
            {callbackSuffix(r.cbMode)} {t('tpsl-close-market')}{' '}
            <InlineNum
              value={r.ratio}
              onChange={(ratio) => set({ ratio })}
              placeholder='100'
              ariaLabel={t('positions-share-close')}
            />
            {t('tpsl-position')}
            <TipIcon text={trailingTip(r, isTp, scope)} />
          </>
        )}

        {r.kind === 'breakeven' && (
          <>
            {t('tpsl-after-first-take-profit-fills-move')}
            {r.ladder && scope === 'perp' && t('tpsl-ladder-sentence')}
            <TipIcon text={breakevenTip(props.all, scope)} />
            {scope === 'perp' && (
              <LadderSwitch
                rule={r}
                all={props.all}
                onChange={(ladder) => set({ ladder })}
              />
            )}
          </>
        )}

        {props.orphanBreakeven && (
          <div className='text-[10.5px] text-warning leading-relaxed'>
            {props.orphanBreakeven}
          </div>
        )}
        {props.duplicate && (
          <div className='text-pretty text-[10.5px] text-warning leading-relaxed'>
            {r.kind === 'trailing'
              ? t('tpsl-identical-activation-retracement-another-trailing-rule')
              : t('tpsl-identical-trigger-another-rule-side-both')}
          </div>
        )}
        {tailWarning && (
          <div className='text-pretty text-[10.5px] text-warning leading-relaxed'>
            {tailWarning}
          </div>
        )}
        {/* A spread is an absolute gap, not converted per contract, and may
            be out of bounds and rejected on low-priced coins (#928); say so
            in place */}
        {r.kind === 'trailing' && r.cbMode === 'spread' && (
          <div className='text-pretty text-[10.5px] text-warning leading-relaxed'>
            {t('tpsl-spread-retracement-absolute-price-must-entered')}
          </div>
        )}
      </div>

      <button
        type='button'
        aria-label={t('tpsl-delete-rule')}
        onClick={props.onRemove}
        className='tap-area mt-0.5 flex size-6.5 shrink-0 items-center justify-center rounded-md text-faint hover:bg-destructive/10 hover:text-destructive'
      >
        <Trash2 size={14} />
      </button>
    </div>
  );
}

// ---------- One side (TP / SL) ----------

function SideGroup(props: {
  scope: FormScope;
  side: PerpRuleSide;
  all: Rule[];
  /** Perp only; options pick one source for the whole strategy on top */
  triggers: PerpRuleTriggers | undefined;
  onChange: (id: string, patch: Partial<Rule>) => void;
  onAdd: (kind: RuleKind) => void;
  onRemove: (id: string) => void;
}) {
  const isTp = props.side === 'tp';
  const rules = useMemo(
    () => sortByDistance(props.all.filter((r) => r.side === props.side)),
    [props.all, props.side],
  );

  /**
   * Cumulative close ratio: the part over 100% won't fill (blocked on both
   * sides); under 100% is **allowed** on both sides (same for perps and
   * options, Discussion #255), with the group header spelling out the
   * consequence — TP side: "remainder has no TP, still protected by SL"
   * (faint); SL side: "remainder has no SL line, bound only by TP rules"
   * (warning: a risk disclosure, at a different risk level from the TP
   * sentence, so the colors differ; Discussion #255). Breakeven doesn't
   * close, so it isn't counted. Criterion in lib/tpsl-rule-cover.ts (same
   * basis as the server's checkPerpRules). Each rule's "remaining position
   * before/after firing" is computed in the same pass, so the ⓲ copy shares
   * its source with the group header.
   */
  const positions = useMemo(() => {
    const map = new Map<string, { before: number; after: number }>();
    let left = 100;
    for (const r of rules) {
      const before = round2(Math.max(0, left));
      if (r.kind !== 'breakeven') left -= num(r.ratio);
      map.set(r.id, { before, after: round2(Math.max(0, left)) });
    }
    return { map, cover: round2(100 - left) };
  }, [rules]);

  const hasBreakeven = rules.some((r) => r.kind === 'breakeven');
  const full = rules.length >= PERP_RULES_MAX_PER_SIDE;
  const fixedCount = rules.filter((r) => r.kind === 'fixed').length;
  const trailingCount = rules.filter((r) => r.kind === 'trailing').length;
  /**
   * Breakeven's preconditions (D3, single definition in schemas, #974); a
   * trailing SL counts as an SL too (#710 / #735)
   */
  const beBlocker = perpRulesBreakevenBlocker(props.all);
  /**
   * Rules that can't be added are explained right on the button (#926):
   * these combinations can't be placed at order time, and if saved they'd
   * become "暂不可下单" (Not orderable yet) strategies. The save gate
   * (perpRulesSaveRejection) is the fallback; this lets the user know while
   * editing, not only on clicking save.
   */
  const mixReason = t('tpsl-stop-loss-fixed-or-trailing-not-both');
  /**
   * SL-side "fixed + trailing": allowed for perps since #993 (fixed guards
   * the bulk, trailing follows the rise); options still reject mixed_kinds
   */
  const slMixBlocked = !isTp && props.scope !== 'perp';
  const fixedReason =
    fixedCount >= PERP_RULES_MAX_STAGES
      ? t('tpsl-at-most-fixed-rules-per-side', { n: PERP_RULES_MAX_STAGES })
      : slMixBlocked && trailingCount > 0
        ? mixReason
        : undefined;
  const trailingReason =
    trailingCount > 0
      ? t('tpsl-one-trailing-rule-per-side')
      : slMixBlocked && fixedCount > 0
        ? mixReason
        : undefined;

  const dupSignatures = new Set<string>();
  const seen = new Map<string, number>();
  for (const r of rules) {
    if (r.kind === 'breakeven' || !isFilled(r, props.scope)) continue;
    const sig = signatureOf(r);
    seen.set(sig, (seen.get(sig) ?? 0) + 1);
    if ((seen.get(sig) ?? 0) > 1) dupSignatures.add(sig);
  }

  /**
   * A single rule's close ratio > 100 (#979): can't be saved (server
   * (0, 100]), so the group header can no longer say "合计 150%：先触发的按自己的比例平"
   * (Total 150%: whichever fires first closes its own ratio) — that reads as
   * allowed. Instead state the single rule's error; "first come first
   * served" is reserved for when every rule is valid and only the total
   * exceeds.
   */
  const singleOver = rules.some(
    (r) => r.kind !== 'breakeven' && num(r.ratio) > 100,
  );
  const over = positions.cover > 100 && !singleOver;
  // Total < 100: not blocked; the group header explains the remainder's
  // situation (one sentence each for TP / SL side)
  const uncovered =
    rules.length > 0 ? sideUncovered(props.all, isTp ? 'tp' : 'sl') : 0;
  // When "+ 保本" (+ Breakeven) can't be clicked, state why rather than just
  // graying the button (see DisabledHint's comment)
  const breakevenReason = hasBreakeven
    ? t('tpsl-there-already-break-even-rule-one')
    : beBlocker
      ? BREAKEVEN_BLOCKER_TEXT[beBlocker]
      : undefined;
  /**
   * An added breakeven lost its precondition (TP deleted, TP changed to
   * close all): say so on that row; the save gate blocks it too
   */
  const orphanReason = beBlocker
    ? t('tpsl-break-even-no-remaining-position')
    : undefined;
  /**
   * Breakeven with no stop rule (#1645): the backstop is the whole stop, and
   * until the first TP fills the position has none — a risk disclosure in
   * the warning color, like the "stop covers only X%" line it stands in for
   */
  const noStopUntilTp =
    !isTp &&
    hasBreakeven &&
    rules.every((r) => r.kind === 'breakeven') &&
    ruleListBackstopPlanned(props.all);

  return (
    <section className='flex flex-col gap-1 rounded-lg border border-input bg-background p-3.5'>
      <div className='mb-1.5 flex items-center justify-between gap-2.5'>
        <span
          className={`rounded px-1.75 py-0.75 font-semibold text-[10.5px] ${
            isTp ? 'bg-up-muted text-up' : 'bg-down-muted text-down'
          }`}
        >
          {isTp ? t('perp-take-profit') : t('perp-stop-loss')}
        </span>
        <span
          className={`whitespace-nowrap font-mono text-[11px] ${
            over ? 'text-warning' : 'text-faint'
          }`}
        >
          {tNodes('tpsl-total-close-cover', { cover: positions.cover })}
        </span>
      </div>

      {rules.length === 0 && (
        <div className='py-2.5 text-[11.5px] text-faint'>
          {isTp
            ? t('tpsl-no-take-profit-rules-yet')
            : t('tpsl-no-stop-loss-rules-yet')}
        </div>
      )}

      {rules.map((r, i) => (
        <RuleSentence
          key={r.id}
          scope={props.scope}
          rule={r}
          all={props.all}
          pos={positions.map.get(r.id)}
          index={i + 1}
          duplicate={dupSignatures.has(signatureOf(r))}
          orphanBreakeven={r.kind === 'breakeven' ? orphanReason : undefined}
          trigger={(() => {
            const group = perpTriggerGroup(r);
            return group ? props.triggers?.[group] : undefined;
          })()}
          onChange={(patch) => props.onChange(r.id, patch)}
          onRemove={() => props.onRemove(r.id)}
        />
      ))}

      {/*
        Total > 100 is allowed, first come first served (perp #695, option
        #729): explain how it executes rather than just "超出的不会成交" (The
        excess won't fill) — which rule gets cut and by how much depends on
        what the market hits first, which the form can't compute. A total
        over 100 is most likely a slip, so the warning color stays.
      */}
      {singleOver && (
        <div className='text-pretty pt-1.5 text-[10.5px] text-destructive'>
          {t('tpsl-label-close-ratio-max-100', {
            label: isTp ? t('perp-take-profit') : t('perp-stop-loss'),
          })}
        </div>
      )}
      {over && (
        <div className='text-pretty pt-1.5 text-[10.5px] text-warning'>
          {t('tpsl-total-cover-whichever-triggers-first-closes', {
            cover: positions.cover,
          })}
        </div>
      )}
      {uncovered > 0 && isTp && (
        <div className='text-pretty pt-1.5 text-[10.5px] text-faint'>
          {t('tpsl-left-has-no-take-profit-stays', {
            left: uncovered,
          })}
        </div>
      )}
      {uncovered > 0 && !isTp && (
        <div className='text-pretty pt-1.5 text-[10.5px] text-warning'>
          {/* With breakeven on this is also the preview of the backstop
              (#1488): the gap only lasts until the first TP fills */}
          {stopUncoveredText({
            cover: round2(100 - uncovered),
            left: uncovered,
            backstop: ruleListBackstopPlanned(props.all),
          })}
        </div>
      )}
      {noStopUntilTp && (
        <div className='text-pretty pt-1.5 text-[10.5px] text-warning'>
          {stopUncoveredText({ cover: 0, left: 100, backstop: true })}
        </div>
      )}

      {/**
       * The three "+" buttons are equal width: `flex-1 basis-0 min-w-0` are
       * all required — with only flex-1, once one button's text grows
       * (English `+ Break-even`) it squeezes the other two into vertical
       * stacks.
       *
       * "保本" (Breakeven) is **always wrapped in a div with flex-1**:
       * DisabledHint returns children directly when text is empty (see
       * hint.tsx), and the className passed to it disappears with it —
       * flex-1 used to sit on DisabledHint, so once breakeven became
       * clickable (with two TP tiers), the layout class was dropped, leaving
       * only the button's own w-full; it took over the whole row and
       * squeezed fixed/trailing into one character per line. Width classes
       * must sit on elements that actually exist so they don't vanish
       * conditionally.
       */}
      <div className='flex gap-2 pt-2.5'>
        {/* Width classes sit on the outer div, for the same reason as the
            "保本" (Breakeven) wrapper below (DisabledHint returns only
            children without text) */}
        <div className='min-w-0 flex-1 basis-0'>
          <DisabledHint text={fixedReason} className='w-full'>
            <button
              type='button'
              disabled={full || Boolean(fixedReason)}
              onClick={() => props.onAdd('fixed')}
              className={`tap-h w-full whitespace-nowrap rounded-md border border-input border-dashed py-2 text-[11.5px] disabled:opacity-40 ${
                isTp ? 'text-up' : 'text-down'
              }`}
            >
              {t('tpsl-fixed')}
            </button>
          </DisabledHint>
        </div>
        <div className='min-w-0 flex-1 basis-0'>
          <DisabledHint text={trailingReason} className='w-full'>
            <button
              type='button'
              disabled={full || Boolean(trailingReason)}
              onClick={() => props.onAdd('trailing')}
              className='tap-h w-full whitespace-nowrap rounded-md border border-input border-dashed py-2 text-[11.5px] text-muted-foreground disabled:opacity-40'
            >
              {t('tpsl-add-trailing')}
            </button>
          </DisabledHint>
        </div>
        {!isTp && (
          <div className='min-w-0 flex-1 basis-0'>
            <DisabledHint text={breakevenReason} className='w-full'>
              <button
                type='button'
                disabled={Boolean(breakevenReason) || full}
                onClick={() => props.onAdd('breakeven')}
                className='tap-h w-full whitespace-nowrap rounded-md border border-input border-dashed py-2 text-[11.5px] text-muted-foreground disabled:opacity-60'
              >
                {t('tpsl-break-even')}
              </button>
            </DisabledHint>
          </div>
        )}
      </div>
    </section>
  );
}

// ---------- Validation ----------
// Same basis as the server's checkPerpRules; this also blocks "required",
// which the server's zod object handles

function validate(
  name: string,
  rules: Rule[],
  scope: FormScope,
): string | null {
  if (!name.trim()) return t('tpsl-enter-strategy-name');
  if (rules.length === 0) return t('tpsl-add-least-one-take-profit-stop');

  for (const r of rules) {
    const label = r.side === 'tp' ? t('perp-take-profit') : t('perp-stop-loss');
    if (r.kind === 'fixed') {
      if (!(num(r.value) > 0))
        return t('tpsl-label-rule-trigger-condition-required', { label });
      if (!(num(r.ratio) > 0))
        return t('tpsl-label-rule-close-ratio-required', { label });
      // Single rule (0, 100], same bound as the server's ratioDecimal (#979);
      // "first come first served" applies only to the total
      if (num(r.ratio) > 100)
        return t('tpsl-label-close-ratio-max-100', { label });
      // An SL distance ≥100% gives a trigger price ≤0 (the server rejects it
      // too)
      if (r.side === 'sl' && r.basis !== 'pnl' && num(r.value) >= 100)
        return t('tpsl-stop-distance-must-under-100');
      // Max slippage [0, 100), the schema's offsetDecimal: 100% would put the
      // limit price at 0. A staged stop's cell is hidden (forced market,
      // `marketSlStages` drops it), so a leftover there doesn't block
      if (
        r.exec === 'limit' &&
        !(r.side === 'sl' && slStaged(rules)) &&
        num(r.offsetPct) >= 100
      )
        return t('tpsl-max-slippage-must-under-100');
    }
    if (r.kind === 'trailing') {
      if (!trailsFromEntry(r, scope) && !(num(r.act) > 0))
        return t('tpsl-label-trailing-rule-activation-condition-required', {
          label,
        });
      if (!(num(r.ratio) > 0))
        return t('tpsl-label-trailing-rule-close-ratio-required', { label });
      if (num(r.ratio) > 100)
        return t('tpsl-label-close-ratio-max-100', { label });
      const cb = num(r.cb);
      if (!(cb > 0)) return t('tpsl-retracement-required');
      /**
       * Ratio pullback has the same bound (0, 100) for both products
       * (schemas' `isValidCallbackPct`, single repo-wide definition, #981):
       * rule-list and option trailing rules are both platform-monitored, so
       * the exchange-native trailing order's 0.1%–30% doesn't apply to them.
       * Spread pullback just needs to be positive (options have no spread
       * basis).
       */
      if (r.cbMode === 'ratio' && !isValidCallbackPct(cb))
        return t('tpsl-retracement-must-greater-than-0-less');
    }
  }

  /**
   * The total isn't blocked here (lib/tpsl-rule-cover.ts): < 100 is allowed
   * for both products and both sides (TP side "剩余不设止盈" (No TP on the
   * remainder), SL side "剩余没有止损线" (No SL line on the remainder), each
   * with a group-header sentence; Discussion #255); > 100 is likewise
   * allowed for both products, executed first come first served (perp #695,
   * option #729; same basis as the server's checkPerpRules /
   * option-list check), with the group header explaining
   * how it executes.
   */
  if (rules.some((r) => r.kind === 'breakeven')) {
    const blocker = perpRulesBreakevenBlocker(rules);
    if (blocker) return BREAKEVEN_BLOCKER_TEXT[blocker];
    if (rules.some((r) => r.kind === 'breakeven' && r.ladder)) {
      const ladder = perpRulesLadderBlocker(rules);
      if (ladder) return LADDER_BLOCKER_TEXT[ladder];
    }
  }
  return null;
}

// ---------- Edit refill ----------

/**
 * Existing strategy → form initial values. The rule list refills as is.
 * A template without one (the retired single-leg format) opens as an empty
 * form with a sentence at the top of the dialog (templateEditableInV3):
 * the refill that raised single legs back into rules went with the format
 * in #1619 — the phase ③ backfill converted every stored template, so none
 * reaches here in production.
 */
export function initialRules(editing: TpslTemplate | null): {
  rules: Rule[];
  triggerPriceType: PerpTriggerPriceType;
  tpTriggerPriceType: PerpTriggerPriceType;
  slTriggerPriceType: PerpTriggerPriceType;
  triggerPriceSource: OptionTriggerPriceSource;
} {
  /**
   * #1629: a new strategy starts on the new-rule defaults per side (fixed TP
   * last, fixed SL mark) with trailing on the rule-list default (last); an
   * existing one shows what it plans on today (`perpRuleTriggerSources`: an
   * old row has both sides on its `triggerPriceType`), so saving it
   * untouched writes the same legs.
   */
  const perp = editing?.rules
    ? perpRuleTriggerSources(editing)
    : editing
      ? perpRuleTriggerSources({
          triggerPriceType: PERP_SINGLE_LEG_TRIGGER_SOURCE,
        })
      : {
          strategy: PERP_RULES_DEFAULT_TRIGGER_SOURCE,
          tp: PERP_NEW_RULE_DEFAULTS.tp.fixed.src,
          sl: PERP_NEW_RULE_DEFAULTS.sl.fixed.src,
        };
  const types = {
    triggerPriceType: perp.strategy,
    tpTriggerPriceType: perp.tp,
    slTriggerPriceType: perp.sl,
  };
  if (!editing) return { rules: [], ...types, triggerPriceSource: 'premium' };
  if (editing.rules)
    return {
      rules: editing.rules.map(fromStored),
      ...types,
      triggerPriceSource: 'premium',
    };
  /**
   * Option rule list (#1491 phase ②): the source lives on each rule; this
   * form has one strategy-level source, so only a single-source list refills
   * (a per-side mix, e.g. converted from a legacy template, opens empty like
   * before — see templateEditableInV3)
   */
  if (editing.optionRules) {
    const source = optionListSource(editing.optionRules);
    if (!source) return { rules: [], ...types, triggerPriceSource: 'premium' };
    return {
      rules: editing.optionRules.map(fromStored),
      ...types,
      triggerPriceSource: foldLegacyOptionSource(source),
    };
  }
  return { rules: [], ...types, triggerPriceSource: 'premium' };
}

/**
 * Whether this existing strategy can be refilled as is: a rule list, and
 * for options one using a single source. Ones that can't (different sources
 * on the two sides, or no rule list at all) **still open in this form**,
 * just as an empty form with a sentence at the top: the v1 form was deleted
 * (2026-09-20; see the management page's file header), so there's no
 * second form to fall back to.
 */
function templateEditableInV3(tpl: TpslTemplate): boolean {
  if (tpl.optionRules) return optionListSource(tpl.optionRules) !== undefined;
  return Boolean(tpl.rules);
}

/**
 * The one source an option rule list uses (breakeven carries none), or
 * undefined when sides differ — this form can't show that
 */
function optionListSource(
  rules: readonly OptionTpslRule[],
): OptionTriggerPriceSource | undefined {
  const sources = new Set(
    rules
      .filter((r) => r.kind !== 'breakeven')
      .map((r) => r.source ?? 'premium'),
  );
  if (sources.size > 1) return undefined;
  return [...sources][0] ?? 'premium';
}

/**
 * Option strategy rules → what's saved (#1491 phase ②): the rule list itself,
 * each rule carrying the strategy's one source. The schema's verdict is the
 * save gate (its reason is the message the user sees). A stop-side trailing
 * rule tracks from entry, so a leftover activation is dropped like on perps.
 */
export function optionTemplateRules(
  rules: readonly PerpTpslRule[],
  source: OptionTriggerPriceSource,
):
  | { ok: true; optionRules: OptionTpslRule[] }
  | { ok: false; message: string } {
  const gate = optionRulesGate({ rules, sourceOf: () => source });
  if (!gate.ok)
    return {
      ok: false,
      message: OPTION_RULES_LOWER_REASON_TEXT[gate.reason],
    };
  return {
    ok: true,
    optionRules: rules.map((r): OptionTpslRule => {
      if (r.kind === 'breakeven') return r;
      if (r.kind === 'trailing' && r.side === 'sl') {
        const { act: _drop, ...rest } = r;
        return { ...rest, source };
      }
      return { ...r, source };
    }),
  };
}

// ---------- Dialog ----------

export function TemplateFormV3Sheet(props: {
  /** Edit mode: refill this strategy; null/absent = create new */
  editing?: TpslTemplate | null;
  onClose: () => void;
}) {
  const editing = props.editing ?? null;
  const [name, setName] = useState(editing?.name ?? '');
  /**
   * The product can't change after creation: the default strategy is unique
   * per product, the order panel fetches lists per product, and in-flight
   * orders are attributed per product, so changing the product means a
   * different strategy. The dropdown is disabled in edit mode; see
   * DisabledHint below.
   */
  const [scope, setScope] = useState<FormScope>(editing?.scope ?? 'option');
  const [init] = useState(() => initialRules(editing));
  const [trigger, setTrigger] = useState<PerpTriggerPriceType>(
    init.triggerPriceType,
  );
  const [tpTrigger, setTpTrigger] = useState<PerpTriggerPriceType>(
    init.tpTriggerPriceType,
  );
  const [slTrigger, setSlTrigger] = useState<PerpTriggerPriceType>(
    init.slTriggerPriceType,
  );
  const [source, setSource] = useState<OptionTriggerPriceSource>(
    init.triggerPriceSource,
  );
  const [isDefault, setIsDefault] = useState(editing?.isDefault ?? false);
  const [rules, setRules] = useState<Rule[]>(init.rules);
  const create = useCreateTpslTemplate();
  const update = useUpdateTpslTemplate();
  const saving = create.isPending || update.isPending;
  /**
   * Edit mode: in-flight order count (same criterion as the old form; see
   * the onSave comment below)
   */
  const inflightQ = useTemplateInflight(editing?.id);
  const [propagating, setPropagating] = useState<TpslTemplateUpsert | null>(
    null,
  );
  const [runId, setRunId] = useState<string>();

  const patchRule = (id: string, patch: Partial<Rule>) =>
    setRules((rs) =>
      rs.map((r) => (r.id === id ? patchFormRule(scope, r, patch) : r)),
    );
  const addRule = (side: PerpRuleSide, kind: RuleKind) =>
    setRules((rs) => [...rs, newFormRule(scope, side, kind)]);
  const removeRule = (id: string) =>
    setRules((rs) => rs.filter((r) => r.id !== id));

  /**
   * Submit uses the list **sorted by execution order**: storage order =
   * display order = firing order, so "each side's first fixed rule is sent
   * with the order" means the nearest one, and reopening doesn't reorder.
   */
  const stored = useMemo(() => sortByDistance(rules).map(toStored), [rules]);

  const buildPayload = (): TpslTemplateUpsert | string => {
    const err = validate(name, rules, scope);
    if (err) return err;
    // Staged SL is already locked to market in the UI; write it into the data
    // before submit (#926)
    const normalized = marketSlStages(stored);
    if (scope === 'perp') {
      // Leftover activation conditions on SL-side trailing rules of legacy
      // templates: the server ignores them under the new semantics anyway
      // (#698); clear them here so no invisible, ineffective value is saved
      const perpRules = normalized.map((r) => {
        if (r.kind !== 'trailing' || r.side !== 'sl') return r;
        const { act: _drop, ...rest } = r;
        return rest;
      });
      /**
       * Save gate (#926): if the whole rule set can't be placed at order
       * time, it can't be saved — the same check as the server's
       * tpslTemplateUpsert, stated here first so the user doesn't see a 422
       * only after clicking save.
       */
      const rejection = perpRulesSaveRejection(perpRules);
      if (rejection) return PERP_RULES_LOWER_REASON_TEXT[rejection];
      return {
        name: name.trim(),
        scope: 'perp',
        mode: 'all',
        breakevenAfterTp: false,
        isDefault,
        triggerPriceType: trigger,
        tpTriggerPriceType: tpTrigger,
        slTriggerPriceType: slTrigger,
        rules: perpRules,
      };
    }
    const list = optionTemplateRules(normalized, source);
    if (!list.ok) return list.message;
    return {
      name: name.trim(),
      scope: 'option',
      mode: 'all',
      isDefault,
      breakevenAfterTp: false,
      optionRules: list.optionRules,
    };
  };

  const onSave = () => {
    const payload = buildPayload();
    if (typeof payload === 'string') {
      toast.error(payload);
      return;
    }
    if (editing) {
      /**
       * Same basis as the old form: an in-flight count **not yet fetched** ≠
       * 0 orders — neither "still fetching" nor "fetch failed" may silently
       * skip to a direct PUT. With in-flight orders, let the user choose
       * first (new orders only / sync / cancel) rather than deciding for them
       * "whether the edited strategy applies to existing protection". Perp
       * strategies' in-flight orders can't enter the sync list (propagation
       * only plans options, audit W-L3), so count is always 0 and no
       * three-way prompt appears; but after a successful save, "N in-flight
       * perp orders won't change accordingly" must be stated.
       */
      if (inflightQ.isPending) {
        toast.info(t('tpsl-checking-orders-flight'));
        return;
      }
      if (inflightQ.isError) {
        toast.error(t('tpsl-could-not-check-orders-flight-try'));
        void inflightQ.refetch();
        return;
      }
      if ((inflightQ.data?.count ?? 0) > 0) {
        setPropagating(payload);
        return;
      }
      const perpInflight = inflightQ.data?.excluded.perpUnsupported ?? 0;
      update.mutate(
        { id: editing.id, input: payload, expectedVersion: editing.version },
        {
          // Server errors are toasted too (#979 / review C3): the red line
          // below is at the end of the scroll area, and with overflowing
          // content clicking save looks like "nothing happened"
          onError: (e: Error) => toast.error(e.message),
          onSuccess: () => {
            if (perpInflight > 0) {
              toast.warn(
                t('tpsl-perpinflight-perp-order-flight-not-updated', {
                  perpInflight,
                }),
              );
            }
            props.onClose();
          },
        },
      );
    } else {
      create.mutate(payload, {
        onSuccess: props.onClose,
        onError: (e: Error) => toast.error(e.message),
      });
    }
  };
  const mutationError = editing ? update.error : create.error;

  if (propagating && editing && inflightQ.data) {
    return (
      <PropagateDialog
        templateId={editing.id}
        templateVersion={editing.version}
        inflight={inflightQ.data}
        payload={propagating}
        {...(runId ? { runId } : {})}
        onRunStarted={setRunId}
        // "仅新订单生效" (New orders only) is a plain PUT whose errors nobody
        // else displays at this point (the form was replaced by this early
        // return), so failures must be stated on the spot
        saving={update.isPending}
        onOnlyNew={() => {
          update.mutate(
            {
              id: editing.id,
              input: propagating,
              expectedVersion: editing.version,
            },
            {
              onSuccess: props.onClose,
              onError: (e: Error) => toast.error(e.message),
            },
          );
        }}
        onClose={() => {
          setPropagating(null);
          setRunId(undefined);
          if (runId) props.onClose();
        }}
      />
    );
  }

  const isOption = scope === 'option';
  /**
   * #1643: one value per group, edited from any rule of the group — see
   * `perpTriggerGroup`. Saved as before, so a group with no rule still writes
   * the value it opened with
   */
  const perpTriggers: PerpRuleTriggers | undefined = isOption
    ? undefined
    : {
        tp: { value: tpTrigger, onChange: setTpTrigger },
        sl: { value: slTrigger, onChange: setSlTrigger },
        trailing: { value: trigger, onChange: setTrigger },
      };
  const selectTriggerCls =
    'h-11 w-full rounded-md border-input bg-background px-3.5 text-[13px] hover:border-primary';

  return (
    /**
     * Height: fixed panel height, scrolling middle. With five or six rules on
     * each side content can exceed 900px; wide screens get 84% of the
     * viewport (capped at 880px), small screens 80svh — slightly below the
     * default 88svh cap, leaving a strip of background on top so it reads as
     * a popped-up Sheet.
     */
    <ModalSheet
      onClose={props.onClose}
      closable={!saving}
      className='h-[80svh] md:h-[min(84svh,880px)] md:w-155'
    >
      <div className='shrink-0 px-6 pt-2 pb-4 md:pt-7.5'>
        <div className='font-bold text-base'>
          {editing
            ? t('tpsl-edit-name', { name: editing.name })
            : t('tpsl-new-tp-sl-strategy')}
        </div>
        <div className='mt-1 text-[12px] text-muted-foreground leading-relaxed'>
          {isOption
            ? t('tpsl-one-rule-one-sentence-scale-out')
            : t('tpsl-one-rule-one-sentence-scale-out-add')}
        </div>
        {editing && !templateEditableInV3(editing) && (
          <div className='mt-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning'>
            {t('tpsl-strategy-uses-settings-form-no-longer')}
          </div>
        )}
        {editing && (
          <div className='mt-0.5 text-[11px] text-faint'>
            {tNodes('tpsl-saving-moves-from-v-v0-v', {
              v0: editing.version,
              v1: editing.version + 1,
            })}
          </div>
        )}
      </div>

      <div className='scrollbar-styled min-h-0 flex-1 overflow-y-auto px-6 [scrollbar-gutter:stable]'>
        <div className='flex flex-col gap-4.5 pb-7.5'>
          <div>
            <div className='mb-2 text-[12px] text-muted-foreground'>
              {t('tpsl-strategy-name')}
            </div>
            <div className='flex h-11 items-center rounded-md border border-input bg-background px-3.5 focus-within:border-primary hover:border-primary'>
              <input
                type='text'
                value={name}
                maxLength={32}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('tpsl-e-g-swing-40-30-30')}
                aria-label={t('tpsl-strategy-name')}
                className='w-full min-w-0 bg-transparent text-[13px] outline-none placeholder:text-faint'
              />
            </div>
          </div>

          <div className={isOption ? 'grid grid-cols-2 gap-3' : undefined}>
            <div>
              {/* Labels of both columns aligned at the same height: the right
                  column's label is wrapped in Hint, whose line height differs
                  from bare text */}
              <div className='mb-2 flex h-4.5 items-center text-[12px] text-muted-foreground'>
                {t('tpsl-strategy-type')}
              </div>
              <DisabledHint
                text={
                  editing
                    ? t('tpsl-strategys-market-cannot-changed-after-creation')
                    : ''
                }
                className='w-full'
              >
                <Select
                  value={scope}
                  disabled={Boolean(editing)}
                  onValueChange={(v) => {
                    const next = v as FormScope;
                    setScope(next);
                    const n = normalizeRulesForScope(rules, next);
                    if (n.cleared > 0) {
                      setRules(n.rules);
                      toast.info(
                        t('tpsl-scope-switch-basis-cleared', { n: n.cleared }),
                      );
                    }
                  }}
                >
                  <SelectTrigger
                    aria-label={t('tpsl-strategy-type')}
                    className={selectTriggerCls}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SCOPE_OPTIONS.map((o) => (
                      <SelectItem
                        key={o.value}
                        value={o.value}
                        className='text-[12px]'
                      >
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </DisabledHint>
            </div>
            <div>
              {isOption && (
                <>
                  {/* Option: strategy-level trigger price source, shared by
                      both legs (breakeven requires the premium source).
                      Perp rules pick their trigger price in the sentence
                      (#1643) */}
                  <Hint
                    text={t('tpsl-whole-strategy-shares-one-trigger-price')}
                    side='bottom'
                    // Hint's trigger is an inline-block button whose baseline
                    // gap pushes the label down 4px; block aligns it with the
                    // left column's bare text label
                    className='mb-2 block'
                  >
                    <div className='flex h-4.5 items-center text-[12px] text-muted-foreground underline decoration-faint decoration-dotted underline-offset-2'>
                      {t('tpsl-trigger-price-source')}
                    </div>
                  </Hint>
                  {/* The selected source's description goes into ⓘ (#295);
                      the Hint on the label above explains "what this field
                      is", so the two don't repeat */}
                  <TriggerSourceSelect
                    value={source}
                    options={sourceOptionsFor(source)}
                    onChange={setSource}
                    ariaLabel={t('tpsl-trigger-price-source')}
                    className='w-full'
                    triggerClassName={cn(selectTriggerCls, 'min-w-0 flex-1')}
                    itemClassName='text-[12px]'
                  />
                </>
              )}
            </div>
          </div>

          {(['tp', 'sl'] as const).map((side) => (
            <SideGroup
              key={side}
              scope={scope}
              side={side}
              all={rules}
              triggers={perpTriggers}
              onChange={patchRule}
              onAdd={(kind) => addRule(side, kind)}
              onRemove={removeRule}
            />
          ))}

          <label className='flex items-center gap-2 text-[12px] text-muted-foreground'>
            <input
              type='checkbox'
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className='accent-primary'
            />
            <span>
              {isOption
                ? t('tpsl-use-default-strategy-options-orders')
                : t('tpsl-use-default-strategy-futures-orders')}
            </span>
          </label>

          {mutationError && (
            <div className='text-[12px] text-destructive'>
              {mutationError.message}
            </div>
          )}
        </div>
      </div>

      <div className='shrink-0 border-input border-t px-6 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))]'>
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={props.onClose}
            disabled={saving}
            className='flex-1 rounded-md border border-input py-2.75 text-[13px] text-muted-foreground hover:border-primary disabled:opacity-50'
          >
            {t('order-cancel')}
          </button>
          <button
            type='button'
            onClick={onSave}
            disabled={saving}
            className='flex-2 rounded-md bg-primary py-2.75 font-bold text-[13px] text-primary-foreground hover:brightness-108 disabled:opacity-50'
          >
            {saving ? t('tpsl-saving') : t('tpsl-save-strategy')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
