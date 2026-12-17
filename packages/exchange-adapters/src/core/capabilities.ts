import type { MarketType, OptionUnderlying } from '@hoko/schemas';

/**
 * Price sources for native conditional-order triggers.
 * Of the PRD's four option trigger price sources: premium price ≈ the
 * option's own last/mark; underlying price ≈ index; spot/perp price are
 * cross-instrument sources → no exchange supports them natively; always
 * implemented by engine.
 */
export type NativeTriggerPriceSource = 'last' | 'mark' | 'index';

/**
 * Capability description: queried by the template adaptation layer,
 * capability detection at binding, and pre-order risk checks.
 * Two levels, static declaration + per-instrument metadata: exchange-level
 * capabilities live here, instrument-level limits in InstrumentMeta.
 */
export interface ExchangeCapabilities {
  marketTypes: MarketType[];
  // Take from schemas' optionUnderlyingsOf; don't hand-write
  optionUnderlyings?: OptionUnderlying[];

  orders: {
    timeInForce: Array<'gtc' | 'ioc' | 'fok' | 'postOnly'>;
    // Amend supported (order chasing depends on it; otherwise engine cancels
    // the old order and places a new one)
    amend: boolean;
    /**
     * Attach TP/SL to the main order at placement (OKX attachAlgoOrds /
     * Bitget presetTp-Sl).
     *
     * **Declared per market type** (changed from a single boolean after
     * testing on 2026-09-02): one exchange can support it for perps but not
     * options. OKX is exactly that — on perps attach is live (readback shows
     * the generated `attachAlgoId`), on options it is **not parsed at all**:
     * illegal values (`tpTriggerPx:"abc"` / negative numbers / missing
     * required fields) all return `sCode=0 Order placed`, while on the same
     * path `ordType:"bogus"` immediately returns `51000` — validation is live,
     * this field just never reaches it. Verified on unfilled and filled
     * orders, and on acctLv=1(cash) and acctLv=2(isolated/cross), all with the
     * same result, so the difference is the **market type**, not account mode
     * or fill state.
     *
     * One boolean can't express this: declare true and every templated
     * option order wastes an attach plus a readback (8s timeout) just to learn
     * it was dropped; declare false and native protection on perps gets
     * switched off too.
     *
     * Only perp / option are listed: spot has no TP/SL in this product.
     */
    attachedTpSl: { perp: boolean; option: boolean };
    /**
     * Whether attached TP/SL on a resting order can be added/changed/removed
     * by **amending the main order** (OKX amend-order's attachAlgoOrds,
     * Bitget modify-order's takeProfit/stopLoss; tested on both exchanges'
     * demo trading 2026-09-09/10). Default false: callers reject and **must
     * not** degrade to cancel-and-replace — that loses queue priority, and
     * when the parent order is cancelled the attached legs are dropped with
     * it, so protection silently disappears.
     */
    amendAttachedTpSl?: boolean;
    /**
     * Whether option orders accept reduceOnly (exchange-side reduce-only
     * guarantee for the close path).
     * OKX's parameter only applies to MARGIN and net-mode FUTURES/SWAP;
     * passing it on options risks rejection → false. Deribit's official docs
     * support reduce_only on all instrument types (options included) → true.
     */
    optionReduceOnly: boolean;
  };

  /**
   * Native conditional order (plan order / position protection leg)
   * capabilities.
   *
   * **This whole section holds for perps only** (tested on both exchanges
   * 2026-09-02): options have no exchange-side conditional orders on either
   * OKX or Deribit — OKX's `order-algo` returns `51287 This bot doesn't
   * support current instrument` for OPTION (conditional/oco even return
   * `51000 Parameter instId error`); Deribit's `stop_market` / `stop_limit` /
   * `take_market` / `linked_order_type` all return `not supported for
   * instrument`, while the same account at the same moment gets a
   * `stop_market` on `BTC-PERPETUAL` accepted immediately.
   *
   * So option TP/SL can **only** go platform-side (engine conditional
   * orders); that is not a fallback but the only carrier. The fields below
   * have no market-type dimension because their consumer (perp-plan.ts) only
   * uses them for perps; to wire native conditional orders for options, the
   * first step is adding that dimension here, not reading these directly.
   */
  conditional: {
    /** Perps only. Both exchanges reject it on options; see section header */
    stopMarket: boolean;
    /** Perps only. As above */
    stopLimit: boolean;
    trailingStop: boolean;
    triggerPriceSources: NativeTriggerPriceSource[];
    /**
     * Whether a native trigger order (plan order) can carry attached TP/SL:
     * OKX's order-algo trigger supports attachAlgoOrds; for Bitget v3's
     * place-strategy-order it is unconfirmed whether the trigger type can
     * carry TP/SL presets → fail-closed, declared false, and the API layer
     * rejects the whole order before placement based on this.
     * Missing = false.
     */
    attachedTpSl?: boolean;
    /**
     * Whether a resting conditional order can be **amended in place**
     * (trigger price / order price / size) rather than cancelled and
     * re-placed. Missing = false — callers reject on that basis and **must
     * not** degrade to cancel-and-replace on their own: that leaves the
     * position unprotected between cancel and re-place, while the user thinks
     * they only changed a price.
     */
    amend?: boolean;
    /**
     * Whether the **attached TP/SL** of a resting plan order can be amended
     * in place (OKX `amend-algos`'s `attachAlgoOrds`). Missing = false.
     *
     * A different thing from `attachedTpSl`, but in practice the latter is a
     * prerequisite for this one: attached legs that can't even be placed
     * can't be amended (Bitget is exactly that — v3 UTA's
     * place-strategy-order and modify-strategy-order both **accept and drop**
     * presets on trigger orders, tested 2026-09-13; see the passage in that
     * exchange's capabilities).
     */
    amendAttachedTpSl?: boolean;
    // Laddered / staged TP: no native concept; engine implements it by
    // splitting into multiple conditional orders, so not declared here
  };

  perp?: {
    marginModes: Array<'cross' | 'isolated'>;
    hedgeMode: boolean;
  };

  broker: {
    mechanism:
      | 'clientOrderIdPrefix'
      | 'orderParam'
      | 'header'
      | 'accountLevel'
      | 'none';
  };

  // Availability of same-exchange native copy trading
  copyTrading?: { nativeApi: boolean };

  accountStream: {
    orders: boolean;
    fills: boolean;
    positions: boolean;
    balances: boolean;
  };

  /**
   * **Lookback window** for history records (the reconciliation path uses it
   * to decide "how far back can we still fill in the books").
   *
   * Why declare it rather than hard-code a constant in the sync layer: the
   * fill lookback window used to be a hard-coded 3 days — OKX
   * `/trade/fills`'s retention — while Bitget's fills endpoint itself keeps
   * **90 days**. One constant pins every exchange to the shortest; a user who
   * doesn't open the app for a few days has fills that were still retrievable
   * treated as "out of window, permanently lost", and the lot ledger can only
   * backfill a genesis / force-settle them as `pnl_basis=unknown`.
   *
   * All times in milliseconds; the meaning of each omitted field is written
   * on the field. **Don't** use 0 to mean "unlimited".
   */
  history: {
    /** Retention of the incremental fills endpoint (used every sync round) */
    fillsWindowMs: number;
    /**
     * Retention of the deep fills endpoint (used for the first-round
     * lookback / when the cursor has fallen too far behind).
     * Missing = **no deep tier**: the exchange has a single fills endpoint and
     * the most it can backfill is `fillsWindowMs`.
     */
    fillsDeepWindowMs?: number;
    /**
     * Maximum time span per query (Bitget states explicitly "startTime and
     * endTime must be no more than 30 days apart"). Missing = unlimited; the
     * caller queries the whole range at once. When set, the caller must
     * slice.
     */
    querySpanMs?: number;
    /**
     * Implements `getOrderHistory`. **This is the prerequisite for "claiming
     * child orders the exchange places on our behalf"**: on exchanges without
     * it, those child orders stay as filled-elsewhere and can't be claimed
     * back on the panel.
     */
    orderHistory: boolean;
    /**
     * Retention of the incremental order-history endpoint; required when
     * `orderHistory` is true
     */
    orderHistoryWindowMs?: number;
    /** Retention of the deep order-history endpoint; missing = no deep tier */
    orderHistoryDeepWindowMs?: number;
  };
}

/**
 * Common window literal (days read better than a string of milliseconds, and
 * it's harder to drop a zero)
 */
export const DAYS_MS = 86_400_000;
