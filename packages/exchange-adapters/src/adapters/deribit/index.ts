import { optionUnderlyingsOf } from '@hoko/schemas';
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
import { createDeribitPrivateClient } from './private-client';
import { DeribitPublicMarketClient } from './rest';

/**
 * **This table declares "what this adapter can actually do now", not "what
 * Deribit the exchange supports".**
 * It was originally filled in per the latter (plus a TODO saying "verify
 * each item before going live"), and several entries contradicted the
 * implementation: all four `accountStream` items were true while all five
 * `watch*` were `throw TODO`, `conditional.stopMarket/stopLimit` were true
 * while `placeConditionalOrder` was `throw TODO`, and `marketTypes` included
 * `perp` while the private side throws on anything non-option.
 * Only the conformance tests read these fields today, so nothing blew up —
 * but the whole point of capabilities is to let callers decide **before
 * calling** whether they can call; over-declaring will sooner or later turn
 * into a `throw` in production.
 * Flip an item back to true when the capability is wired up; don't declare
 * first and implement later.
 */
const deribitCapabilities: ExchangeCapabilities = {
  // The private side only implements options (optionInstrumentName throws on
  // non-options); public market data does have perp ticker / book, but there
  // is no trading path, so perp isn't declared.
  marketTypes: ['option'],
  // The single source of the underlying list is in schemas
  // (OPTION_SETTLES_BY_EXCHANGE); only referenced here
  optionUnderlyings: optionUnderlyingsOf('deribit'),
  orders: {
    timeInForce: ['gtc', 'ioc', 'fok', 'postOnly'],
    amend: true,
    // Neither product type supports it: buildDeribitOrderParams throws on
    // attached as a backstop
    attachedTpSl: { perp: false, option: false },
    optionReduceOnly: true,
  },
  // Deribit itself supports stop_market/stop_limit/trailing_stop (they're in
  // the order type enum), but placeConditionalOrder / cancelConditionalOrder /
  // getOpenConditionalOrders are all TODO — all false until they land. When
  // wiring them up, handle the TODO comment in rest-private.ts at the same
  // time (the place call must carry placement:true and add trigger price
  // rejection mappings).
  conditional: {
    stopMarket: false,
    stopLimit: false,
    trailingStop: false,
    triggerPriceSources: ['last', 'mark', 'index'],
  },
  broker: { mechanism: 'accountLevel' },
  copyTrading: { nativeApi: false },
  // Private WS isn't wired up (ws-private.ts doesn't exist yet; all five
  // watch* are TODO). Account data currently relies on REST polling only.
  accountStream: {
    orders: false,
    fills: false,
    positions: false,
    balances: false,
  },
  /**
   * `private/get_user_trades_by_currency_and_time` has no retention window
   * cap (queries fill history by time range); the 90 days here is **the
   * caller's backfill cap**, not an exchange limit — fills older than that
   * no longer matter to the lot ledger (earlier lots are either long closed
   * or already covered by genesis seeding), and unbounded backfill is just
   * wasted paging.
   *
   * `orderHistory: false` — `private/get_order_history_by_currency` isn't
   * wired up yet. The consequence, stated plainly: exchange-triggered child
   * orders on Deribit can't be claimed back. It also really can't produce
   * such child orders today (`conditional.*` all false; not a single
   * conditional order is wired up for this exchange), so this is "doesn't
   * exist" rather than "missed". Wiring up conditional orders requires wiring
   * this up too.
   */
  history: {
    fillsWindowMs: 90 * DAYS_MS,
    orderHistory: false,
  },
};

/**
 * Deribit adapter (native option implementation, not CCXT).
 * Implemented: private REST credential validation + balances + option
 * trading (place/cancel/amend/query/resting orders/positions,
 * rest-private.ts); public option market data (rest.ts).
 * TODO: spot/perp market data / fill details / WS
 */
export const deribitAdapter: ExchangeAdapterFactory = {
  id: 'deribit',
  capabilities: deribitCapabilities,

  createPublicClient(config?: AdapterConfig): PublicMarketClient {
    return new DeribitPublicMarketClient(config);
  },

  createPrivateClient(
    credentials: ExchangeCredentials,
    config?: AdapterConfig,
  ): PrivateTradingClient {
    if (credentials.exchange !== 'deribit') {
      throw new Error(
        `deribit adapter received credentials for ${credentials.exchange}`,
      );
    }
    return createDeribitPrivateClient(credentials, config);
  },
};
