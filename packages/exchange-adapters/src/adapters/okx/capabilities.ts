import { optionUnderlyingsOf } from '@hoko/schemas';
import { DAYS_MS, type ExchangeCapabilities } from '../../core/capabilities';

// TODO: verify each item against the OKX docs / Broker BD before going live
// (especially broker.mechanism and the broker fee-share data basis)
export const okxCapabilities: ExchangeCapabilities = {
  marketTypes: ['spot', 'perp', 'option'],
  // The single source of the underlying list is in schemas
  // (OPTION_SETTLES_BY_EXCHANGE); only referenced here
  optionUnderlyings: optionUnderlyingsOf('okx'),
  orders: {
    timeInForce: ['gtc', 'ioc', 'fok', 'postOnly'],
    amend: true,
    /**
     * Perp: `attachAlgoOrds` really takes effect (read-back returns the
     * generated `attachAlgoId`, and the exchange clears the legs itself after
     * close).
     * Option: **the whole field is not parsed** (measured on demo 2026-09-02;
     * see the field comment on ExchangeCapabilities). This used to be a single
     * `true`, so every option order with a template sent a wasted attach,
     * only to find via post-place read-back that it was dropped, and then fell
     * back to the platform side — one extra round trip plus a "what if the
     * read-back fails" branch, for a result that is always empty.
     */
    attachedTpSl: { perp: true, option: false },
    // Amending attached protection on a resting order: OKX amend-order
    // attachAlgoOrds / Bitget modify-order preset fields; add/amend/delete
    // all measured working on demo 2026-09-09/10
    amendAttachedTpSl: true,
    /**
     * OKX reduceOnly only applies to MARGIN / net-mode FUTURES/SWAP (official
     * docs), not to options. Measured on demo 2026-09-28 (#222,
     * scripts/probe-okx-option-reduce-only.ts): under both acctLv=1 and
     * acctLv=2, an option buy with `reduceOnly=true` and no position is
     * **accepted as normal** and reads back `reduceOnly=false` — the
     * parameter is silently dropped, neither rejected nor enforced.
     * So there is no exchange-side reduce-only guarantee; preventing a naked
     * short on close relies solely on api's real-time position clamp +
     * in-flight reservations + the close lock. Don't flip this to true just
     * because "sending it doesn't error". acctLv=3/4 untested (no accounts).
     */
    optionReduceOnly: false,
  },
  conditional: {
    stopMarket: true,
    stopLimit: true,
    /**
     * OKX natively has trailing orders (separate ordType=move_order_stop), but
     * the adapter **does not wire them up**: buildOkxAlgoOrderBody
     * unconditionally throws InvalidOrderError on trailingOffset. Declaring
     * true here used to be a lie — any caller that allowed trailing based on
     * the capability would crash inside the adapter. The product's trailing
     * TP/SL goes through engine platform-side conditional orders (the sole
     * carrier; see internal plan "Perp Staged & Trailing Tpsl Plan" §1.3);
     * no plan to wire up the native one.
     */
    trailingStop: false,
    triggerPriceSources: ['last', 'mark', 'index'],
    /**
     * Note: **the oco generated as an attachment of a parent order has its own
     * cancel path** — not cancel-algos, but amend with the trigger price set
     * to `0` (the documented delete semantics; measured on 2026-09-09 both
     * while resting and after fill; see the adapter's `cancelPositionTpsl`).
     * On 2026-09-04 it was judged "uncancelable" from 51412; a rerun couldn't
     * reproduce it — that was an environment timeout.
     * The fact "does the button show up" lives in schemas'
     * `canCancelAttachedPositionTpsl` (the frontend reads it too, and web
     * only depends on @hoko/schemas).
     */
    // order-algo trigger supports attachAlgoOrds (TP/SL placed with the child
    // order once it triggers and fills)
    attachedTpSl: true,
    // /trade/amend-algos: trigger uses newTriggerPx/newOrdPx, oco/conditional
    // use newTpTriggerPx/newSlTriggerPx; both can be amended in place
    amend: true,
    /**
     * The same /trade/amend-algos `attachAlgoOrds`: amends the TP/SL attached
     * to a plan order (trigger price + trigger source + order price); trigger
     * price and order price are sent as a pair.
     */
    amendAttachedTpSl: true,
  },
  perp: {
    marginModes: ['cross', 'isolated'],
    hedgeMode: true,
  },
  broker: { mechanism: 'clientOrderIdPrefix' },
  copyTrading: { nativeApi: true },
  accountStream: { orders: true, fills: true, positions: true, balances: true },
  /**
   * All four windows come from the official docs' endpoint titles:
   * `/trade/fills` "last 3 days", `/trade/fills-history` "last 3 months",
   * `/trade/orders-history` "last 7 days", `/trade/orders-history-archive`
   * "last 3 months". Three months is taken as 90 days (the docs give no exact
   * count; rounding errs conservative — better to query one day less than
   * ask for a range the exchange won't serve, e.g. 92 days).
   *
   * ⚠️ **Deep-tier order history does not return `algoClOrdId`** (measured
   * on demo 2026-09-12, though the docs say both do). It is the only key for
   * "claiming exchange-placed child orders", so the deep tier serves only
   * for coverage and claiming must always also hit the shallow tier — the
   * check lives in api/lib/history-window.ts.
   */
  history: {
    fillsWindowMs: 3 * DAYS_MS,
    fillsDeepWindowMs: 90 * DAYS_MS,
    orderHistory: true,
    orderHistoryWindowMs: 7 * DAYS_MS,
    orderHistoryDeepWindowMs: 90 * DAYS_MS,
  },
};
