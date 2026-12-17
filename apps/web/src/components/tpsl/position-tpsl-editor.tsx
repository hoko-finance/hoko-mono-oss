import { cn } from '@hoko/ui';
import type { ReactNode } from 'react';
import { InfoTip } from '@/components/stat-row';
import {
  PositionTpslRuleCard,
  type QtyField,
  type RuleCarrier,
  type RuleFacts,
  type RuleLocks,
} from '@/components/tpsl/position-tpsl-rule-card';
import { t } from '@/i18n';
import {
  type LimitMode,
  nativeRuleId,
  newRule,
  overAllocated,
  type PositionCtx,
  type PositionRuleDraft,
  patchRuleDraft,
  type RuleExec,
  type RuleKind,
  type RuleScale,
  type RuleSide,
  type RuleSource,
  sortByTriggerOrder,
  usedQty,
} from '@/lib/position-tpsl-rules';

/**
 * 4c editor: a TP group + an SL group, each with "group header (side / N
 * rules / allocated progress bar) + rule cards (sorted by firing order) +
 * add-rule buttons". **Fully controlled**: the rules array lives in the
 * caller.
 *
 * Carrier labels default to the design spec: the first priced fixed rule on
 * a side is the exchange one, the rest are platform-monitored; each entry
 * point can override via `carrierOf` (when amending placed legs the carrier
 * is an established fact and shouldn't be re-judged).
 */
export function PositionTpslEditor({
  rules,
  ctx,
  base,
  quote,
  priceDp,
  exactSummaryPrice,
  fmtPnl,
  refPrice,
  refLabel,
  ctxOf,
  refPriceOf,
  refLabelOf,
  hidePnlOf,
  carrierOf,
  locksOf,
  kinds = ['fixed', 'trailing'],
  addKinds = kinds,
  sources,
  execs,
  limitMode,
  scale = 'absolute',
  allowQtyPct,
  allowHardStop,
  slTrailsFromEntry,
  overAllocation = 'drop',
  factsOf,
  maxPerSide = 10,
  sides = ['tp', 'sl'],
  newRuleInit,
  limitPrefill,
  onChange,
  noteOf,
  footnote,
  sideHelp,
  qtyField,
  qtyAlloc,
  pnlCtx,
}: {
  rules: PositionRuleDraft[];
  ctx: PositionCtx;
  base: string;
  quote: string;
  priceDp: number;
  /** See PositionTpslRuleCard's same-named prop (option callers set it) */
  exactSummaryPrice?: boolean | undefined;
  /**
   * Format of the "预期收益" (Expected PnL) amount (default 2 decimals; see
   * PositionTpslRuleCard's same-named prop)
   */
  fmtPnl?: ((n: number) => string) | undefined;
  refPrice?: number | undefined;
  /**
   * What the reference price is called (default "现价" (Current price); on
   * in-flight orders the anchor is the order price, so the red text mustn't
   * say "现价")
   */
  refLabel?: string | undefined;
  /**
   * Per-rule overrides of ctx / reference price (Discussion #260): in the
   * option dialog, premium legs and cross-contract source legs aren't on the
   * same price track — the former anchors on the average premium fill price,
   * the latter on that source's USD reference price at creation, with the
   * favorable direction also depending on call/put. When absent, the shared
   * ones above are used for all.
   */
  ctxOf?: ((rule: PositionRuleDraft) => PositionCtx) | undefined;
  refPriceOf?: ((rule: PositionRuleDraft) => number | undefined) | undefined;
  /**
   * Per-rule name of that reference price (#1628: a perp TP judged on last
   * and an SL on mark must each say which price they were judged against)
   */
  refLabelOf?: ((rule: PositionRuleDraft) => string | undefined) | undefined;
  /**
   * Which rules skip expected PnL (option cross-contract source legs: the
   * result would be the underlying's PnL, not the option's)
   */
  hidePnlOf?: ((rule: PositionRuleDraft) => boolean) | undefined;
  carrierOf?: (rule: PositionRuleDraft) => RuleCarrier | undefined;
  locksOf?: (rule: PositionRuleDraft) => RuleLocks;
  kinds?: RuleKind[];
  /** Which "+" buttons to show; empty array = can't add */
  addKinds?: RuleKind[];
  sources?: RuleSource[];
  execs?: RuleExec[];
  /**
   * What the limit cell holds (forwarded to `PositionTpslRuleCard`; semantics
   * there). Default 'price' = absolute order price; **entry points whose
   * whole screen is platform-monitored legs must pass 'offsetPct'
   * explicitly** — those store a price-concession magnitude, and displaying
   * and validating it as an order price is wrong both ways: a '1' in the
   * cell is taken as a 1 USDT order price, and legs whose value can't be
   * seeded are judged "还没填完" (Not yet complete).
   */
  limitMode?: LimitMode;
  /**
   * Whether this form takes absolute prices or relative magnitudes (default
   * `absolute`; semantics in `RuleScale`). In `relative` mode "已分配"
   * (Allocated) is scored against **100%** rather than `ctx.qty` — the ratio
   * base there is each opening order's own fill size, and a progress bar
   * with the position size as denominator would draw 50% as full.
   */
  scale?: RuleScale;
  /**
   * Whether the close-size cell shows the "按数量 / 按百分比" (By quantity /
   * By percent) track selector (forwarded to `PositionTpslRuleCard`;
   * semantics and "why it's enabled per entry point" there).
   */
  allowQtyPct?: boolean;
  /**
   * Trailing rules show the "硬止损收益率" (Hard-stop ROE) cell (#225);
   * semantics in the card's same-named prop
   */
  allowHardStop?: boolean;
  /**
   * SL-side trailing tracks from entry (#698); semantics and "enabled per
   * entry point" in the card's same-named prop
   */
  slTrailsFromEntry?: boolean;
  /**
   * Semantics when a side's "已分配" (Allocated) exceeds the cap (default
   * `drop`: the excess won't fill). The perp rule list allows a side's total
   * > 100%, executed first come first served (#695); the two perp entry
   * points that save as a strategy pass `firstCome` — printing
   * "超出的部分不会成交" (The excess won't fill) there would say the opposite
   * (release #721 review).
   */
  overAllocation?: 'drop' | 'firstCome';
  /**
   * Facts on an already-placed leg the draft can't express (basis, trigger
   * direction, activation price). When absent, inferred from the rule with
   * the same basis — new rules should go through inference anyway, but
   * don't make the card guess for placed legs.
   */
  factsOf?: ((rule: PositionRuleDraft) => RuleFacts) | undefined;
  maxPerSide?: number;
  sides?: RuleSide[];
  /**
   * Initial fields for rules created via "+" (the option dialog uses it to
   * default the source to premium, rather than the perp mark price)
   */
  /**
   * The limit cell's value when a rule is switched to limit with it empty
   * (#1631: options prefill a 2% max slippage, so a stop switched to limit
   * isn't placed at the trigger price and left resting in a fast drop)
   */
  limitPrefill?: string | undefined;
  newRuleInit?:
    | Partial<PositionRuleDraft>
    // Per side × kind (#1629: the order panel's "自定义" (Custom) dialog
    // joins a new rule to its own group's source)
    | ((side: RuleSide, kind: RuleKind) => Partial<PositionRuleDraft>)
    | undefined;
  onChange: (rules: PositionRuleDraft[]) => void;
  noteOf?: (rule: PositionRuleDraft) => ReactNode;
  /**
   * Footnote under the list: shown only when content is passed; absent /
   * `false` = none (the carrier explanation is in the badge's hover)
   */
  footnote?: ReactNode | false;
  /**
   * Per-side rule note behind a ? right after that side's "N 条" (N rules):
   * one shared footnote mixed TP and SL constraints and read as a wall of
   * text; each side's note now sits next to the rules it governs
   */
  sideHelp?: Partial<Record<RuleSide, string>> | undefined;
  /**
   * Close size in 张 / coin / % (forwarded to every card; see `QtyField`)
   */
  qtyField?: QtyField | undefined;
  /**
   * The group header's "已分配" (Allocated) numbers in the same unit as
   * `qtyField` ("2 / 5 张" rather than "40 / 100 %" or "0.02 / 0.05 BTC").
   * The bar itself stays on the stored sum — the unit only changes the
   * label.
   */
  qtyAlloc?:
    | ((rules: PositionRuleDraft[]) => { used: string; cap: string })
    | undefined;
  /** Expected-PnL-only context (forwarded; see the card's `pnlCtx`) */
  pnlCtx?: PositionCtx | undefined;
}) {
  const set = (id: string, patch: Partial<PositionRuleDraft>) =>
    onChange(
      rules.map((r) =>
        r.id === id ? patchRuleDraft(r, patch, limitPrefill) : r,
      ),
    );
  const remove = (id: string) => onChange(rules.filter((r) => r.id !== id));
  const add = (side: RuleSide, kind: RuleKind) =>
    onChange([
      ...rules,
      newRule(
        side,
        kind,
        typeof newRuleInit === 'function'
          ? newRuleInit(side, kind)
          : (newRuleInit ?? {}),
      ),
    ]);

  return (
    <div className='flex flex-col gap-4'>
      {sides.map((side) => {
        const isTp = side === 'tp';
        const mine = rules.filter((r) => r.side === side);
        const ordered = sortByTriggerOrder(ctx, mine, scale);
        const native = nativeRuleId(ctx, mine);
        const used = usedQty(mine, ctx);
        /**
         * Allocation denominator and unit: a ratio in relative mode (always
         * 100%), position coin size in absolute mode
         */
        const cap = scale === 'relative' ? 100 : ctx.qty;
        const capUnit = scale === 'relative' ? '%' : base;
        const over = overAllocated(used, cap);
        const full = mine.length >= maxPerSide;
        const alloc = qtyAlloc
          ? qtyAlloc(mine)
          : { used: String(used), cap: `${cap} ${capUnit}` };
        return (
          <section key={side} className='flex flex-col gap-2.5'>
            <div className='flex items-center justify-between gap-3'>
              <div className='flex items-center gap-2'>
                <span
                  className={cn(
                    'rounded px-1.75 py-0.75 font-semibold text-[10.5px]',
                    isTp ? 'bg-up-muted text-up' : 'bg-down-muted text-down',
                  )}
                >
                  {isTp ? t('perp-take-profit') : t('perp-stop-loss')}
                </span>
                <span className='font-mono text-[11px] text-faint'>
                  {t('tpsl-n-rule', { n: mine.length })}
                </span>
                {sideHelp?.[side] ? (
                  <InfoTip text={sideHelp[side]} icon='help' />
                ) : null}
              </div>
              <div className='flex min-w-0 flex-1 items-center justify-end gap-2 sm:min-w-50'>
                <span className='whitespace-nowrap text-[11px] text-faint'>
                  {t('tpsl-allocated')}
                </span>
                <div className='h-1 min-w-0 max-w-40 flex-1 overflow-hidden rounded-sm bg-border'>
                  <div
                    className={cn(
                      'h-full rounded-sm',
                      over ? 'bg-warning' : isTp ? 'bg-up' : 'bg-down',
                    )}
                    style={{
                      width: `${cap > 0 ? Math.min(100, (used / cap) * 100) : 0}%`,
                    }}
                  />
                </div>
                <span
                  className={cn(
                    'whitespace-nowrap font-mono text-[11px]',
                    over ? 'text-warning' : 'text-faint',
                  )}
                >
                  {alloc.used} / {alloc.cap}
                </span>
              </div>
            </div>
            {over ? (
              <div className='text-[10.5px] text-warning'>
                {overAllocation === 'firstCome'
                  ? t('tpsl-allocation-exceeds-position-legs-execute-first')
                  : scale === 'relative'
                    ? t('tpsl-allocated-share-exceeds-100-excess-not')
                    : t('tpsl-allocated-size-exceeds-position-excess-not')}
              </div>
            ) : null}

            {mine.length === 0 ? (
              <div className='rounded-lg border border-border border-dashed p-3.5 text-center text-[11.5px] text-faint'>
                {isTp
                  ? t('tpsl-no-take-profit')
                  : t('tpsl-no-stop-loss-position-has-no')}
              </div>
            ) : null}

            {ordered.map((r, i) => (
              <PositionTpslRuleCard
                key={r.id}
                rule={r}
                index={i + 1}
                ctx={ctxOf?.(r) ?? ctx}
                base={base}
                quote={quote}
                priceDp={priceDp}
                {...(exactSummaryPrice ? { exactSummaryPrice } : {})}
                fmtPnl={fmtPnl}
                refPrice={refPriceOf ? refPriceOf(r) : refPrice}
                refLabel={refLabelOf?.(r) ?? refLabel}
                carrier={
                  carrierOf
                    ? carrierOf(r)
                    : r.id === native
                      ? 'exchange'
                      : 'platform'
                }
                locks={locksOf?.(r) ?? {}}
                kinds={kinds}
                {...(sources ? { sources } : {})}
                {...(execs ? { execs } : {})}
                {...(limitMode ? { limitMode } : {})}
                scale={scale}
                {...(allowQtyPct ? { allowQtyPct } : {})}
                {...(allowHardStop ? { allowHardStop } : {})}
                {...(slTrailsFromEntry ? { slTrailsFromEntry } : {})}
                {...factsOf?.(r)}
                note={noteOf?.(r)}
                hidePnl={hidePnlOf?.(r)}
                qtyField={qtyField}
                pnlCtx={pnlCtx}
                onChange={(patch) => set(r.id, patch)}
                onToggle={() => set(r.id, { open: !r.open })}
                onRemove={locksOf?.(r).remove ? undefined : () => remove(r.id)}
              />
            ))}

            {addKinds.length ? (
              <div className='flex gap-2'>
                {addKinds.includes('fixed') ? (
                  <button
                    type='button'
                    disabled={full}
                    onClick={() => add(side, 'fixed')}
                    className={cn(
                      'tap-h min-w-0 flex-1 basis-0 whitespace-nowrap rounded-md border border-input border-dashed py-2 text-[11.5px] disabled:opacity-40',
                      isTp ? 'text-up' : 'text-down',
                    )}
                  >
                    {isTp
                      ? t('tpsl-fixed-take-profit')
                      : t('tpsl-fixed-stop-loss')}
                  </button>
                ) : null}
                {addKinds.includes('trailing') ? (
                  <button
                    type='button'
                    disabled={full}
                    onClick={() => add(side, 'trailing')}
                    className='tap-h min-w-0 flex-1 basis-0 whitespace-nowrap rounded-md border border-input border-dashed py-2 text-[11.5px] text-muted-foreground disabled:opacity-40'
                  >
                    {isTp
                      ? t('tpsl-trailing-take-profit')
                      : t('tpsl-trailing-stop-loss')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}
      {/* `footnote`: shown only when content is passed. Previously, when
          absent, a default "交易所在挂" (Resting on exchange) note showed;
          it has moved into the hover note of the card's carrier badge
          (PositionTpslRuleCard's carrierTip). */}
      {footnote ? (
        <div className='text-[10.5px] text-faint leading-relaxed'>
          {footnote}
        </div>
      ) : null}
    </div>
  );
}
