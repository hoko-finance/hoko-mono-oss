import { DAYS_MS, type ExchangeCapabilities } from '../../core/capabilities';
import type {
  PrivateTradingClient,
  PublicMarketClient,
} from '../../core/clients';
import type {
  AdapterConfig,
  ExchangeAdapterFactory,
  ExchangeCredentials,
} from '../../core/registry';
import { createBitgetPrivateClient } from './private-client';
import { BitgetPublicMarketClient } from './rest';

const bitgetCapabilities: ExchangeCapabilities = {
  marketTypes: ['spot', 'perp'],
  orders: {
    timeInForce: ['gtc', 'ioc', 'fok', 'postOnly'],
    // v3 /trade/modify-order: price and size of not fully filled orders can
    // be amended
    amend: true,
    // This exchange has no options (marketTypes is spot/perp only), so option
    // is always false
    attachedTpSl: { perp: true, option: false },
    // Amending attached protection on resting orders: OKX amend-order
    // attachAlgoOrds / Bitget modify-order preset fields; add/change/remove
    // all worked in demo trading tests on 2026-09-09/10
    amendAttachedTpSl: true,
    optionReduceOnly: false,
  },
  conditional: {
    stopMarket: true,
    stopLimit: true,
    // v3 strategy orders have only tpsl / trigger types, no counterpart of
    // v2's track_plan
    trailingStop: false,
    triggerPriceSources: ['last', 'mark', 'index'],
    /**
     * Plan orders can't carry attached TP/SL.
     *
     * **Official answer (2026-09-13, Bitget support relaying tech): UTA plan
     * orders (strategy orders) don't support tpsl parameters yet; the feature
     * is in the backlog with no committed release date.**
     *
     * Observed behavior matches, in the worst possible form:
     * `place-strategy-order type=trigger` and `modify-strategy-order` with
     * takeProfit/stopLoss **always return `00000` success**, while in resting
     * strategy-order readback those two keys are present but always empty,
     * and nothing shows in the app either
     * (scripts/probe-bitget-strategy-attach{,2}.ts). Four variants were tried
     * (without tpTriggerBy/tpOrderType, v2's presetStopSurplusPrice name,
     * with posSide+tradeSide, both limit/market execution); in the same run,
     * **regular orders** with presets worked (control group), ruling out
     * permissions/account/environment.
     *
     * So fail-closed must stay: silently dropping costs far more than an
     * error — users think protection is in place. Once upstream supports it,
     * rerun those two probes and flip these two switches.
     *
     * Rechecked 2026-10-22 (scripts/probe-bitget-plan-tpsl-recheck.ts, demo):
     * unchanged — place (limit / market execution, with posSide + tradeSide)
     * and modify all return success and read back empty, while the control
     * regular order registers both; the docs' `trigger` variant still lists
     * no TP/SL fields.
     */
    attachedTpSl: false,
    /**
     * Can't even be placed (see above; in the same probe round modify also
     * accepted and dropped), so naturally can't be amended
     */
    amendAttachedTpSl: false,
    // v3 /trade/modify-strategy-order: both tpsl and trigger types are
    // amendable (qty required)
    amend: true,
  },
  perp: {
    marginModes: ['cross', 'isolated'],
    hedgeMode: true,
  },
  // Official Broker attribution goes in the X-CHANNEL-API-CODE request header
  // (not a clientOid prefix)
  broker: { mechanism: 'header' },
  copyTrading: { nativeApi: true },
  accountStream: { orders: true, fills: true, positions: true, balances: true },
  /**
   * v3 fills and order history share **the same window**: the docs say in
   * both places "query within 90 days" and "each query supports only 30 days
   * of data within 90 days". So there are no deep/shallow tiers
   * (`fillsDeepWindowMs` omitted), but there is `querySpanMs` — callers must
   * slice by 30 days themselves; querying 90 days at once is rejected
   * outright by the exchange.
   */
  history: {
    fillsWindowMs: 90 * DAYS_MS,
    querySpanMs: 30 * DAYS_MS,
    orderHistory: true,
    orderHistoryWindowMs: 90 * DAYS_MS,
  },
};

/**
 * Bitget adapter (native implementation, no ccxt dependency).
 * Implemented:
 * - private REST: credential verification + total assets (v2/v3 routed by
 *   account mode); **trading goes through v3 UTA only** (place/cancel/
 *   amend/positions/leverage/plan orders); classic accounts are rejected
 *   fail-closed on trading methods (ACCOUNT_MODE_UNSUPPORTED) — the v2 mix
 *   API isn't wired.
 * - public market-data REST: USDT-margined perp instruments / ticker / book
 *   / funding rate (rest.ts).
 * - public WS: ticker / book (`books` incremental local book) / connection
 *   status (ws-public.ts). Subscription args are `{instType, topic, symbol}`
 *   with lowercase instType, not the same literals as REST's uppercase
 *   category — details and rate limits in the ws-public.ts header comment.
 * TODO: private WS.
 *
 * ⚠️ Demo trading switches differently on REST and WS; don't copy either
 * side's approach to the other:
 *   REST: same domain api.bitget.com, distinguished by the paptrading: 1
 *         request header (see bitgetAuthHeaders)
 *   WS  : different host — wss://wspap.bitget.com/v3/ws/public and
 *         /v3/ws/private, no paptrading header
 * Both switching criteria are registered in core/market-env's DEMO_PUBLIC
 * (public side); for the private side see rest-private.ts.
 * Public REST **also honors** the paptrading header: tested 2026-08-29,
 * BTCUSDT at the same moment 77816 without the header / 77797.5 with it;
 * demo trading is a separate matching book, not a copy of live.
 * Both require a "demo-only API key" (created separately after switching to
 * demo trading in Bitget, not interchangeable with live keys).
 * Demo UTA v3 trading has been smoke-tested on a real account (2026-08-25,
 * conformance/bitget-demo-smoke.ts): the demo key is detected as uta, v3
 * instruments use regular symbols like BTCUSDT (v2's S-prefixed productType
 * doesn't apply to v3), and the place-list-cancel loop for limit and plan
 * orders all works.
 */
export const bitgetAdapter: ExchangeAdapterFactory = {
  id: 'bitget',
  capabilities: bitgetCapabilities,

  createPublicClient(config?: AdapterConfig): PublicMarketClient {
    return new BitgetPublicMarketClient(config);
  },

  createPrivateClient(
    credentials: ExchangeCredentials,
    config?: AdapterConfig,
  ): PrivateTradingClient {
    if (credentials.exchange !== 'bitget') {
      throw new Error(
        `bitget adapter received credentials for ${credentials.exchange}`,
      );
    }
    return createBitgetPrivateClient(credentials, config);
  },
};
