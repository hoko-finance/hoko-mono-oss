import {
  type NoviceOrderTpslDeferred,
  type OptionTriggerPriceSource,
  optionRuleListVerdict,
  type RulesSideShape,
  type StoredOptionStrategyRead,
} from '@hoko/schemas';

/**
 * TP/SL template → why each leg goes to platform-side legs (option buyer).
 *
 * Options have **one carrier: platform legs** (engine's
 * conditional-orders/monitor.ts). Every option adapter declares
 * `capabilities.orders.attachedTpSl.option: false` (OKX options were measured
 * to silently drop `attachAlgoOrds`; Bitget and Deribit have no attached
 * form), so nothing is ever sent with the parent order. The exchange-native
 * half that used to live here (absolute trigger / limit prices, the
 * capability downgrade in option-order.ts and the OKX read-back after
 * placing) could never run and was deleted in #1481, overturning the
 * 2026-09-02 "keep it as a safety net" decision: nobody could test it, and
 * it made readers think options had two carriers. If an exchange ever
 * supports it, design it anew against measured behavior.
 *
 * What remains is the per-leg **reason** returned to the frontend and frozen
 * in orders.tpsl.deferred (`noviceOrderTpslDeferred`). The codes are
 * user-facing and unchanged: a leg whose shape could have attached natively
 * reports `native_attach_unsupported`, or `carrier_exclusive` /
 * `breakeven_requires_platform` when the whole-set rules (audit M2 / M6)
 * take precedence. Template values that can't form a valid rule still throw
 * (→ 422 template_invalid).
 *
 * Read off the stored rule list's side shapes (#1619; before that off its
 * single-leg view, whose risk-reward branch no rule list can produce).
 */

export interface TpslPlan {
  deferred: NoviceOrderTpslDeferred[];
}

type DeferredReason = NoviceOrderTpslDeferred['reason'];

/**
 * One side's own reason (buyer position: TP = premium up, SL = down), or
 * `undefined` when its shape alone would have allowed a native attached leg
 * (premium trigger source, limit execution, one whole-leg rule).
 */
function legReason(
  leg: 'takeProfit' | 'stopLoss',
  shape: Exclude<RulesSideShape, { mode: 'none' }>,
  source: OptionTriggerPriceSource,
): DeferredReason | undefined {
  /**
   * Deliberately not `isPremiumAxisSource`: `premium_last` (option last
   * price, Discussion #294) is on the premium axis, but no exchange's
   * attached leg triggers on the option's own trade price, so it gets its own
   * code — `cross_instrument_source` would claim the source is on another
   * contract.
   */
  if (source === 'premium_last') return 'premium_last_source';
  if (source !== 'premium') return 'cross_instrument_source';
  if (shape.mode === 'staged') return 'staged_execution';
  if (shape.mode === 'trailing') return 'trailing_execution';
  const rule = shape.rule;
  // A trigger price entered as a price isn't derived from the order price
  // (see the enum comment)
  if (rule.basis === 'price') return 'absolute_trigger_price';
  const pct = Number(rule.value);
  if (!(pct > 0)) throw new Error(`invalid tpsl trigger value: ${rule.value}`);
  // Premium −100% = zero = the buyer's max loss; no order needed
  if (leg === 'stopLoss' && pct >= 100) return 'sl_beyond_max_loss';
  // Audit M2-8: OKX options have no market orders, and a "limit at trigger
  // price" stand-in never fills in a gap; engine's executor sweeps the book
  // with IOC instead
  if (rule.exec === 'market') return 'market_execution';
  return undefined;
}

/**
 * @param strategy the stored option strategy (`optionStrategyOfTemplateRow`
 *   for a template row: a row keeps the list in `rules`, which this type
 *   refuses so the row can't be passed by mistake)
 */
export function planOptionTpsl(
  strategy: StoredOptionStrategyRead,
  entryPremium: string,
): TpslPlan {
  const entry = Number(entryPremium);
  if (!(entry > 0)) throw new Error(`invalid entry premium: ${entryPremium}`);
  if (!strategy.optionRules) return { deferred: [] };
  const verdict = optionRuleListVerdict(strategy.optionRules);
  if (!verdict.ok) {
    // Every write is validated by the same verdict; a stored list failing
    // here is a dirty row. No leg to report — and planning, which reports
    // the reason per leg, fails closed on it too
    console.error(
      `[ALERT][tpsl] stored option rule list refused (${verdict.side}: ${verdict.reason})`,
    );
    return { deferred: [] };
  }

  const planned: { leg: 'takeProfit' | 'stopLoss'; own?: DeferredReason }[] =
    [];
  for (const leg of ['takeProfit', 'stopLoss'] as const) {
    const side = leg === 'takeProfit' ? 'tp' : 'sl';
    const shape = verdict[side];
    if (shape.mode === 'none') continue;
    planned.push({ leg, own: legReason(leg, shape, verdict.sources[side]) });
  }

  /**
   * A leg with no reason of its own says why it still isn't native, in the
   * order the old whole-set rules applied: the breakeven ratchet (audit M6 —
   * it only holds with both legs in engine's hands), then carrier
   * exclusivity (audit M2 — both legs of one template land on one carrier,
   * so a deferred leg pulls the other along), else the exchange simply
   * can't attach it.
   */
  const anyOwn = planned.some((p) => p.own);
  const fallback: DeferredReason = verdict.breakeven
    ? 'breakeven_requires_platform'
    : anyOwn
      ? 'carrier_exclusive'
      : 'native_attach_unsupported';
  return {
    deferred: planned.map((p) => ({ leg: p.leg, reason: p.own ?? fallback })),
  };
}
