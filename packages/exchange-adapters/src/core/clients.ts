import type {
  AccountModeBlocker,
  ApiKeyCheckResult,
  Balance,
  Candle,
  CandleInterval,
  ChartInterval,
  Decimal,
  ExchangeId,
  Fill,
  FundingRate,
  InstrumentMeta,
  InstrumentRef,
  MarketType,
  OptionChain,
  OptionQuote,
  OptionSettle,
  OptionUnderlying,
  Order,
  OrderBook,
  Position,
  PositionTpsl,
  ReferenceCandleType,
  Ticker,
} from '@hoko/schemas';
import type {
  AmendAttachedTpslRequest,
  AmendConditionalAttachedTpslRequest,
  AmendConditionalOrderRequest,
  AmendOrderRequest,
  AmendPositionTpslRequest,
  CancelPositionTpslRequest,
  ConditionalOrder,
  PlaceConditionalOrderRequest,
  PlaceOrderRequest,
} from './requests';
import type { ConnectionStatus, Subscription } from './subscription';

/**
 * Index price push: market input for cross-instrument trigger price sources
 * (spot / underlying price).
 * OKX: the {UND}-USD index (same basis as idxPx in the option chain REST);
 * Deribit: the {und}_usd price index.
 */
export interface IndexPrice {
  underlying: OptionUnderlying;
  price: Decimal;
  ts: number;
}

/**
 * The exchange's price band (price band / price limit): the range of order
 * prices **allowed to be placed** at this moment.
 *
 * Unlike tick / min size in instrument metadata, it is a dynamic range that
 * rolls with the mark price, and a hard constraint — out of range is
 * rejected (OKX 51006, Deribit 10005, Bitget 25205 / 25206). Close pricing
 * must clamp into it first: a market close's slippage buffer easily pushes
 * the price outside the band, so **the whole close is rejected**, though it
 * would have filled
 * inside the band (audit T3, reproduced on OKX options).
 *
 * Empty means the instrument currently has no band (or the exchange doesn't
 * provide one); callers treat it as unconstrained.
 */
export interface PriceLimit {
  /** Highest allowed buy price (buy limit); omitted = no ceiling */
  maxBuy?: Decimal;
  /** Lowest allowed sell price (sell limit); omitted = no floor */
  minSell?: Decimal;
}

/**
 * Public market-data client: engine holds one instance per exchange; market
 * data fans out via Redis pub/sub.
 */
export interface PublicMarketClient {
  readonly exchange: ExchangeId;

  // —— REST ——
  getInstruments(type: MarketType): Promise<InstrumentMeta[]>;
  getTicker(ref: InstrumentRef): Promise<Ticker>;
  // Contract market browse page
  getTickers(type: MarketType): Promise<Ticker[]>;
  getOrderBook(ref: InstrumentRef, depth?: number): Promise<OrderBook>;
  /**
   * Candles (for charts). Intervals use unified literals (schemas'
   * `chartInterval`; perps only ever pass the six of `candleInterval`, the
   * option chart passes what `optionCandleIntervals` lists for its
   * exchange); each exchange's bar parameter format is mapped by the
   * adapter, and an interval the exchange doesn't serve throws
   * UnsupportedError. Returned **in ascending time order**; upstreams are commonly
   * descending (OKX newest first), so sorting is done once in the adapter,
   * otherwise every caller would check the direction again.
   *
   * `before` (ms): backward pagination cursor; returns only the `limit`
   * candles whose **open time is strictly earlier** than it (for
   * TradingView's getBars when dragging left into history). Strictly-less is
   * a convention, not an arbitrary pick: callers pass the ts of the earliest
   * candle they hold, and including the bound would duplicate one candle per
   * page. Upstream bound semantics differ by exchange (OKX `after` is
   * exclusive; Bitget's two endpoints go by open and close time
   * respectively); conversion is done in the adapter. Omitted = the most
   * recent stretch (including the current unclosed candle).
   *
   * With `before`, **fewer than limit may be returned** (per-page caps and
   * time windows differ: Bitget gives at most 100 per page and covers only 90
   * days) — still a normal page; **only an empty array means the end**.
   * Callers must not treat "short page" as the termination condition.
   */
  getCandles(
    ref: InstrumentRef,
    interval: ChartInterval,
    limit?: number,
    opts?: { before?: number },
  ): Promise<Candle[]>;
  /**
   * Mark-price / index-price candles (#1054, capability-gated: present only
   * when implemented; list in schemas' `REFERENCE_CANDLE_EXCHANGES`). Same
   * basis as getCandles (ascending, `before` strictly-less, only an empty
   * array means the end), only the price is the mark price or the
   * instrument's index price. **Neither has volume**: volume is always '0'
   * (OKX's column there is confirm, Bitget returns "0" in both) — don't read
   * it as "no trades".
   */
  getReferenceCandles?(
    type: ReferenceCandleType,
    ref: InstrumentRef,
    interval: ChartInterval,
    limit?: number,
    opts?: { before?: number },
  ): Promise<Candle[]>;
  getFundingRate(ref: InstrumentRef): Promise<FundingRate>;
  /**
   * Current price band (capability-gated: present only when implemented).
   * **Not implemented = no band** — callers must not reject orders for lack
   * of it; that would escalate "no extra info available" into "no close
   * allowed".
   */
  getPriceLimit?(ref: InstrumentRef): Promise<PriceLimit>;
  /**
   * Underlying USD index price (creation-time reference for cross-instrument
   * trigger sources; same basis as watchIndexPrices)
   */
  getIndexPrice(underlying: OptionUnderlying): Promise<Decimal>;
  /**
   * USD index price at the moment of **a specific historical fill**, via
   * public endpoints only (for the #775 backfill: fills stored before
   * `fills.index_price` went live lack that column, so coin-margined option
   * PnL couldn't be converted to USD).
   *
   * capability-gated: present only when implemented. Each exchange uses the
   * most accurate source it can get, at different precision, which the
   * implementation must state — Deribit fetches **the same trade** from
   * public trades by trade_id, an exact value; OKX has no public endpoint for
   * index by fill, so it uses the index candle of the fill's minute, a
   * minute-level approximation. Returns undefined when not found (callers
   * keep unknown); **never substitutes a price from another moment**.
   */
  getFillIndexPrice?(args: {
    symbol: string;
    fillId: string;
    ts: number;
  }): Promise<Decimal | undefined>;
  /**
   * The venue's published **delivery price** of an expired option: the
   * underlying's USD settlement price the venue exercised it at (epic
   * #1997: the paper venue settles expired options on it).
   *
   * capability-gated: present only when implemented. Returns undefined while
   * the venue has not published it yet (just after expiry) or when the
   * record cannot be found — **never substitutes** a mark, an index or a
   * neighbouring expiry's price: settling on the wrong number is worse than
   * settling a minute later.
   */
  getOptionDeliveryPrice?(
    ref: InstrumentRef,
    expiryTs: number,
  ): Promise<Decimal | undefined>;
  // Omitted settle = coin-margined (inverse family), matching the behavior of
  // the initial integration
  getOptionExpiries(
    underlying: OptionUnderlying,
    settle?: OptionSettle,
  ): Promise<number[]>; // Input to the expiry mapping
  getOptionChain(
    underlying: OptionUnderlying,
    expiryTs: number,
    settle?: OptionSettle,
  ): Promise<OptionChain>;

  // —— WebSocket subscriptions ——
  watchTickers(refs: InstrumentRef[]): Subscription<Ticker>;
  watchOrderBook(ref: InstrumentRef, depth?: number): Subscription<OrderBook>;
  /**
   * Live candle stream (#601): the current (unclosed) candle is pushed as
   * trades happen; after it closes, the next one follows. Same Candle basis
   * as getCandles (ts = open time, volume in base).
   * **Optional**: for exchanges without it (Deribit), callers fall back to
   * REST polling.
   */
  watchCandles?(
    ref: InstrumentRef,
    interval: CandleInterval,
  ): Subscription<Candle>;
  watchOptionQuotes(
    underlying: OptionUnderlying,
    expiryTs: number,
  ): Subscription<OptionQuote>;
  /**
   * Index prices (input for cross-instrument trigger sources
   * spot/underlying; consumed by conditional-order monitoring)
   */
  watchIndexPrices(underlyings: OptionUnderlying[]): Subscription<IndexPrice>;
  watchStatus(): Subscription<ConnectionStatus>;
  /**
   * Status of the connection carrying the candle stream — **implemented only
   * when it is not the same connection as watchStatus** (OKX candles are on
   * `/ws/v5/business`, #632). Not implemented = candles share the ticker
   * connection (Bitget) or there is no candle stream (Deribit), already
   * covered by watchStatus.
   * Deliberately not merged into watchStatus: that stream feeds the
   * circuit-breaker flag, and candles have a REST fallback, so they shouldn't
   * trip ordering.
   */
  watchCandleStatus?(): Subscription<ConnectionStatus>;

  close(): Promise<void>;
}

/**
 * Account and trading client: one instance per (user × exchange), created and
 * reclaimed on demand by engine's connection manager.
 */
/**
 * Account-level trading eligibility: for some market types it's neither "the
 * key lacks permission" nor "bad parameters" — the **account mode** itself
 * doesn't do this business. OKX spot mode (acctLv=1) does only spot and
 * option buying, no perps; Bitget classic accounts can't use UTA trading
 * endpoints. Only the account owner can lift such gates, and how is up to
 * the exchange, so it must be made clear **before** ordering rather than
 * waiting for the exchange to return a vague reject code.
 */
export interface TradingEligibility {
  /** Whether this market type is tradable right now */
  eligible: boolean;
  /**
   * Readable label of the current account mode (exchange's wording, e.g.
   * "现货模式" (spot mode))
   */
  mode?: string;
  /**
   * Whether the platform can switch it on the user's behalf (the exchange
   * exposes an API and the pre-check passed)
   */
  switchable?: boolean;
  /**
   * When switchable=false, the exchange's verbatim reason (goes into
   * analytics; users see blockedCodes)
   */
  blockedReason?: string;
  /**
   * When switchable=false, the reason category (normalized; the frontend
   * offers a concrete action per category, #218)
   */
  blockedCodes?: AccountModeBlocker[];
}

/**
 * Account-level margin basis (capability-gated, see getAccountMargin).
 *
 * Why it can't be derived from Balance[]'s per-currency details: in
 * multi-currency / portfolio margin accounts, collateral like BTC and ETH
 * counts toward opening capacity at haircut rates, so available margin is an
 * **account-level** number. Looking only at the settlement currency row, an
 * account full of BTC with 0 USDT balance would compute as "available margin
 * 0" and the order panel would lock up entirely — judging a position that
 * can clearly be opened as impossible.
 */
export interface AccountMarginSummary {
  /**
   * Account-level available margin (USD-denominated). Omitted when the
   * account mode has no account-level basis; callers fall back to
   * per-currency details
   */
  available?: Decimal;
  /** Total account equity (USD). Omitted when unavailable */
  equityUsd?: Decimal;
  /**
   * Settlement-currency wallet balance, separate from available (see
   * Balance.walletBalance). Omitted when unavailable
   */
  walletBalance?: Decimal;
}

/**
 * The instrument's current **settlement-currency amount available for
 * ordering** (exchange's basis, capability-gated, see `getMaxAvailable`).
 *
 * Why the exchange must be asked rather than deriving from balance rows: in
 * a unified account, "holding this coin" and "this coin can buy this
 * instrument" are different things. Tested on OKX: an acctLv=2 account with
 * 4983 USDT available reports `availBuy=0` for the USDT-margined option
 * `BTC-USD_UM-…-C` (it doesn't accept USDT as margin for that family), while
 * the same account reports `availBuy=0.99596587` for the coin-margined
 * `BTC-USD-…-C`, matching the BTC balance row exactly. Looking only at
 * balance rows would count the former as "affordable".
 *
 * Basis: **in the instrument's settlement currency** (BTC/ETH for
 * coin-margined, the exchange's stablecoin for USDT-margined), the same
 * currency as "premium per contract = quote × contract multiplier", so
 * `buy / premium per contract` is the number of contracts affordable.
 * Tested consistent with the exchange's own contract count:
 * availBuy=0.99596587, 0.000926056994 per contract → 1075 contracts; OKX
 * `max-size.maxBuy` reports 1072 (the gap is its reserved fee margin).
 */
export interface MaxAvailableSize {
  /**
   * Available amount for the buy side (in settlement currency). Omitted when
   * upstream doesn't give this side
   */
  buy?: Decimal;
  /** Available amount for the sell side (in settlement currency). As above */
  sell?: Decimal;
}

/**
 * Query conditions for a perp's **max openable size** (see
 * `getPerpMaxOpen`).
 *
 * Leverage is passed per side: under "isolated + hedge mode" long and short
 * are two independent settings, and when the user has changed the
 * multiplier on the order panel but not yet ordered, the exchange still
 * stores the old value — a max openable size computed from the exchange's
 * current setting means nothing for the panel's new multiplier.
 */
export interface PerpMaxOpenQuery {
  marginMode: 'cross' | 'isolated';
  /**
   * Limit orders carry price: for buys above market / sells below market
   * the exchange reserves extra for the floating loss
   */
  orderType: 'market' | 'limit';
  price?: Decimal;
  leverage: { long: number; short: number };
}

/**
 * A perp's **max openable size** (**in base**, exchange's basis).
 *
 * Why the exchange must be asked (#460): the local estimate "available ÷
 * (price/leverage + price × fee rate)" is systematically too large, and
 * tapping 100% returns insufficient margin. Testing shows three extra
 * deductions by the exchange, none of them in the balance: reserved fees for
 * both open and close (Bitget freezes = margin + notional × 0.12%), the
 * risk-limit tier's cap on max position at high leverage (Bitget LINK 20x
 * capped at 57% of the local estimate), and extra holds for market orders
 * per the price band / for adverse-direction limit orders per floating loss.
 *
 * A side omitted = the exchange can't answer for **this set of conditions**
 * (e.g. Bitget computes only with the cross row's leverage); callers fall
 * back to the local estimate and **must not** substitute a number from other
 * conditions.
 *
 * **In net mode it includes the "close the opposite position first" part**
 * (#472, tested on both exchanges' demo trading 2026-09-27,
 * `apps/api/scripts/probe-472-max-open-net-mode.ts`): holding long X, the
 * sell-side number is **larger** than with no position, not smaller — OKX
 * by exactly X (while the buy side shrinks by the margin held), Bitget by
 * about 0.65 X; a limit sell at sell × 0.99 near market was accepted on both.
 * This is the exchange's own definition: in net mode a sell is inherently
 * "close the long, open short with the remainder", and it reports how big
 * that one order can be. Callers **must not** subtract the opposite position
 * before displaying: that would be smaller than the number in the
 * exchange's app, and the exchange would accept that order anyway.
 * The panel's percentage buttons take the smaller of the two sides, and the
 * position's side is already the smaller one (see perp-order-panel's
 * maxQty).
 */
export interface PerpMaxOpenSize {
  /** Max openable long (base) */
  buy?: Decimal;
  /** Max openable short (base) */
  sell?: Decimal;
}

/**
 * One settlement record for option expiry delivery / exercise (unified
 * model, stored in option_settlements).
 *
 * The source is the **exchange-side settlement records** (OKX bill
 * delivery/exercise categories, Deribit settlement history), with no local
 * derivation — settlement price, PnL and currency follow the exchange's
 * booking. Every field except pnl may be missing: exchange records don't
 * guarantee completeness; missing means empty, never filled with a derived
 * value.
 */
export interface OptionSettlementRecord {
  /** Unified-format symbol (InstrumentRef.symbol basis) */
  symbol: string;
  /**
   * Position side at settlement; omitted when the record can't tell (e.g.
   * OKX expired worthless)
   */
  side?: 'long' | 'short';
  /**
   * Delivered quantity (in base, same basis as Fill.quantity); omitted when
   * the multiplier is unavailable — no fallback to 1
   */
  quantity?: Decimal;
  /** Delivery settlement price (exchange's basis); omitted if not given */
  settlementPrice?: Decimal;
  /**
   * The underlying's **USD index price** at delivery (#774): coin-margined
   * option delivery PnL is booked in BTC/ETH, and stats convert it to USD
   * with this. Separate from `settlementPrice` because the latter's basis
   * differs by exchange — Deribit's `price` comes with `price_currency`, and
   * on options it is a coin-denominated price that can't serve as an
   * exchange rate. Omitted if the record doesn't give it, leaving that
   * delivery PnL unknown.
   */
  indexPrice?: Decimal;
  /**
   * Settlement PnL (signed, the exchange's booked raw value) — the reason
   * this record exists; may not be missing
   */
  pnl: Decimal;
  /**
   * Currency of pnl (BTC/ETH for coin-margined, USDC/USDT for
   * USDT-margined, per the exchange's booking)
   */
  pnlCurrency: string;
  /**
   * Exchange-side record id (dedupe key for idempotent sync). OKX uses
   * billId; Deribit has no separate record id, so it is deterministically
   * built from instrument+timestamp (same convention as the
   * option_settlements table comment).
   */
  exchangeRecordId: string;
  /** Settlement time (exchange ms timestamp) */
  ts: number;
  /** Raw exchange record (troubleshooting / reconciliation) */
  raw?: unknown;
}

/**
 * One funding fee that **has occurred** (the transfer a perp settles every 8
 * hours).
 *
 * A different thing from `FundingRate` (current rate); mixing them up is the
 * easiest mistake here: the rate reprices every settlement period and may
 * flip sign several times while a position is held. **Estimating funding
 * paid as current rate × holding time is wrong** — so when this endpoint's
 * data is unavailable, the review page honestly labels it "不含资金费"
 * (excludes funding) rather than showing a precise-looking estimate.
 */
export interface FundingPayment {
  ref: InstrumentRef;
  /** Exchange-side record id (dedupe key) */
  recordId: string;
  /**
   * Amount, **signed and the booked raw value**: negative = we paid,
   * positive = we received.
   * Don't take the absolute value in the adapter — longs pay, shorts receive
   * is all the information this data carries.
   */
  amount: string;
  /** Currency of amount */
  currency: string;
  /** Settlement time (exchange ms timestamp) */
  ts: number;
}

/**
 * One perp position **lifecycle** as the exchange books it (#1283: OKX
 * `positions-history`, Bitget `history-position`).
 *
 * Exists for one reason: the exchange already totals funding **per
 * position**, while funding bills (`FundingPayment`) carry no position side —
 * with both sides of one symbol open, bills can only be told apart by sign.
 * The review page groups positions from the local lot ledger and takes
 * funding from here; it never uses these records as review rows themselves
 * (exchanges without this endpoint, and history beyond its retention, would
 * vanish).
 *
 * Money fields are the exchange's **raw booked values, signed**: negative =
 * we paid, positive = we received — the same convention as FundingPayment.
 * No absolute values, no recomputation.
 */
export interface PositionHistoryRecord {
  ref: InstrumentRef;
  /**
   * Exchange-side record key, unique per lifecycle within an account.
   * OKX: `${posId}:${cTime}` — **posId is reused across lifecycles**
   * (measured 2026-10-28: 27 records under one posId), so posId alone
   * collides. Bitget: `positionId`, unique per lifecycle.
   */
  recordKey: string;
  side: 'long' | 'short';
  marginMode: 'cross' | 'isolated';
  /**
   * Whether the lifecycle has ended (OKX type 2/3/6; 4 is a forced
   * reduction, not a close). OKX shows a still-open position after
   * a partial close as `type=1` and **later rewrites the same record** (same
   * posId and cTime) to `type=2` — so a record can flip from false to true,
   * and storage must upsert on `updatedAt`. Bitget only lists ended ones.
   */
  closed: boolean;
  /** Lifecycle start (OKX `cTime`, Bitget `createdTime`), ms */
  openedAt: number;
  /**
   * Last update (OKX `uTime`, Bitget `updatedTime`), ms; for a closed
   * record this is the close time. Newer wins on upsert.
   */
  updatedAt: number;
  /**
   * Open quantity in base. OKX: `openMaxPos` (peak size, contracts →
   * base); Bitget: `openTotalPos` (cumulative opened). Equal for a position
   * that was only added to, never trimmed mid-life. Omitted when the
   * contract multiplier is unknown — never a fallback of 1.
   */
  openQuantity?: Decimal;
  /** Cumulative closed quantity in base; omitted like openQuantity */
  closedQuantity?: Decimal;
  openAvgPrice?: Decimal;
  closeAvgPrice?: Decimal;
  /** Price PnL, **excluding** fees and funding */
  pnl: Decimal;
  /** Total trading fees (open + close), signed */
  fee: Decimal;
  /**
   * Total funding over the lifecycle, signed. Bitget leaves `totalFunding`
   * empty until the first settlement — that is 0, not unknown.
   */
  funding: Decimal;
  /** Liquidation penalty (OKX `liqPenalty`, negative when charged) */
  liquidationPenalty?: Decimal;
  /**
   * The exchange's own net result (OKX `realizedPnl` = pnl + fee + funding +
   * liqPenalty; Bitget `netProfit`), kept for reconciliation only
   */
  netPnl?: Decimal;
  /** Currency of the money fields (margin currency) */
  currency: string;
}

/**
 * Funds moving in or out of **the account the equity basis lives in** (#230:
 * deposit/withdrawal correction for today's PnL).
 *
 * "The account the equity basis lives in" is the key: today's PnL = current
 * equity − day-boundary equity − net transfers in, and equity is the account
 * `getBalances()` reads — on OKX the trading account (excluding the funding
 * account), so an on-chain deposit landing in the funding account doesn't
 * move equity and shouldn't count; equity rises only when funds move from
 * the funding account into the trading account, and **that transfer** is
 * what must be deducted. Each exchange picks categories per its own
 * getBalances basis.
 *
 * Only "principal moves": deposits, withdrawals, inter-account transfers,
 * transfers to/from copy trading and strategy bots. Earn interest, staking
 * rewards, funding fees and delivery PnL are **income**, part of today's PnL
 * itself, and excluded here.
 */
export interface AccountTransfer {
  /** Exchange-side record id */
  recordId: string;
  /**
   * Signed booked raw value: positive = in, negative = out (no absolute
   * value; the direction is all the information)
   */
  amount: string;
  /**
   * Currency of amount (may be non-stablecoins like BTC/ETH; the caller
   * converts to USD)
   */
  currency: string;
  /** Booking time (exchange ms timestamp) */
  ts: number;
  /**
   * USD value of this transfer (signed), **given only when the adapter can
   * convert it on the spot** (#800).
   *
   * When omitted, callers derive the rate from the same `getBalances` call
   * (usdValue / total). It exists because some exchanges' `getBalances`
   * don't give per-currency valuations: Bitget aggregates the unified
   * account into a single USDT row, so non-USDT transfers can't be priced on
   * the caller's side and the whole amount ends up "未扣除" (not deducted).
   */
  usdValue?: string;
}

/**
 * Plan order terminal state: live = still resting; triggered = triggered
 * (child order sent); canceled = cancelled
 */
export type ConditionalOrderState =
  | 'live'
  | 'triggered'
  | 'canceled'
  | 'unknown';

/**
 * **Which child orders were placed on our behalf** after a plan order
 * triggered.
 *
 * Returned separately from `ConditionalOrderState` rather than stuffing ids
 * into that union: that one answers "is this order still resting" (needed by
 * OCO reaping), this one answers "are there child orders, and which" — the
 * two questions have different criteria. **Go by `childOrderIds` being
 * non-empty; don't re-derive it from state**: OKX's `partially_effective`
 * (partially triggered) maps to `live` in `ConditionalOrderState` (OCO
 * reaping's basis: not done yet, don't cancel the sibling leg), but by then
 * the child orders **already exist**, and waiting only leaves it unprotected
 * for one more cycle for nothing.
 */
export interface ConditionalOrderChildren {
  state: ConditionalOrderState;
  /**
   * Ids of the **regular orders** placed on our behalf after triggering.
   * Market orders split into several; empty array when not triggered.
   * Empty array = "no child orders at this moment", not the same as
   * "unreadable" — unreadable always throws, and callers treat it as "wait
   * for the next round" (never treat a read failure as not triggered).
   */
  childOrderIds: string[];
}

/**
 * Current state of instrument-level leverage. **Per-side settings exist only
 * under "isolated + hedge mode"**: in other modes (cross, net mode) the
 * exchange stores a single multiplier, so long === short and
 * perSide=false.
 *
 * Both sides are given rather than one number: collapsing them into one
 * (previously the smaller) hides the difference for an account with "long
 * 20x, short 10x" on the panel, and the setLeverage before ordering then
 * writes the displayed number back to both sides — silently changing the
 * side the user never touched.
 *
 * **`perSide` and long/short are two different things and can't be omitted
 * together**: the former is the account's position mode × margin mode
 * (known by asking the account once), the latter is whether this instrument
 * has been set individually. An instrument never set before on a hedge
 * isolated account **can** still be set per side — once "multiplier not
 * found" was also treated as "can't separate", so the dialog for such
 * instruments showed a single block, with a note saying "当前是单向持仓"
 * (currently net mode).
 */
export interface PerpLeverageSetting {
  /**
   * Long multiplier; omitted = this instrument hasn't been set individually
   * (uses the exchange's default tier, which we can't know)
   */
  long?: number;
  short?: number;
  /**
   * Whether this account can set long and short separately under this
   * margin mode
   */
  perSide: boolean;
  /**
   * Whether this account can place **reduce-only** orders right now. Rides
   * along on the same account-config fetch as `perSide`, but answers a
   * different question, and the rules **differ per exchange**, so the
   * adapter decides rather than handing raw fields to callers to assemble:
   *
   * - OKX: buy/sell mode (`net_mode`) **and** an account mode of futures mode
   *   / multi-currency margin mode. In open/close mode the exchange ignores
   *   this parameter (close orders are inherently reduce-only, direction
   *   expressed by posSide); portfolio margin mode doesn't apply at all (OKX
   *   docs: "only applicable to futures mode and multi-currency margin
   *   mode").
   * - Bitget: net mode (`holdMode !== 'hedge_mode'`).
   *
   * Omitted = **not read** (config fetch failed, upstream didn't give these
   * fields), neither false nor true: treating it as true offers an option on
   * hedge accounts the exchange doesn't recognize at all; treating it as
   * false blocks the close path over one jittery read. Callers should treat
   * omitted as "don't offer this option" — reduce-only was never the only
   * way to close (the close path always carries reduceOnly itself).
   */
  reduceOnlySupported?: boolean;
  /**
   * Whether this account can place **reduce-only plan orders** right now
   * (#718); see `PrivateTradingClient.planReduceOnlySupported`. Separate from
   * the above: regular orders being reduce-only capable doesn't mean plan
   * orders are — under OKX net mode the former works, the latter returns
   * 51205. Omitted = not read, or the exchange makes no distinction.
   */
  planReduceOnlySupported?: boolean;
}

/** Perp position mode; see PrivateTradingClient.getPerpPositionMode */
export type PerpPositionMode = 'one_way' | 'hedge';

/**
 * One frame of the private WS positions channel; see
 * PrivateTradingClient.watchPositionChanges
 */
export type PositionChange =
  | {
      kind: 'update';
      ref: InstrumentRef;
      /** Exchange-side event time (ms) */
      ts: number;
      /**
       * Position size after the change, passed through in the exchange's
       * **native units** ('0' = closed out); for logging only
       */
      quantity: string;
    }
  | { kind: 'resync'; ts: number };

export interface PrivateTradingClient {
  readonly exchange: ExchangeId;

  // —— Credential verification (binding flow P0) ——
  verifyCredentials(): Promise<ApiKeyCheckResult>;

  // —— Account ——
  getBalances(): Promise<Balance[]>;
  /**
   * Account-level margin summary (**optional**). When implemented it is
   * authoritative: available margin of multi-currency / portfolio margin
   * accounts can't be derived from per-currency balances (see
   * AccountMarginSummary).
   * Not implemented = the exchange's getBalances already has an
   * account-level basis (e.g. the single aggregated row of Bitget UTA).
   */
  getAccountMargin?(): Promise<AccountMarginSummary>;
  getPositions(type?: MarketType): Promise<Position[]>;
  /**
   * Set this instrument's leverage.
   *
   * `posSide` only matters under **isolated + hedge mode** (where the
   * exchange stores long and short multipliers as two independent settings;
   * see PerpLeverageSetting.perSide): when given, only that side changes and
   * the other is kept as is. In other modes (cross, net mode) the exchange
   * has a single multiplier, and implementations must ignore this parameter
   * — otherwise "change only the long side" becomes a write overwriting both
   * sides.
   *
   * No posSide = write this value to both sides (that's how the mandatory
   * call before ordering uses it; see perp-order.ts).
   */
  setLeverage(
    ref: InstrumentRef,
    leverage: number,
    marginMode: 'cross' | 'isolated',
    posSide?: 'long' | 'short',
  ): Promise<void>;
  /**
   * Adjust the margin of an **isolated** position (**optional**): adding
   * moves funds from the account's available balance into the position,
   * reducing moves them back.
   *
   * Only meaningful for isolated positions — cross positions' margin is
   * shared by the whole account, and the exchange has no such operation
   * (Bitget rejects with 40875, OKX accepts isolated only). Callers
   * guarantee it is only initiated on isolated rows; implementations needn't
   * re-check the position mode.
   *
   * `positionSide` is the side of the position as the caller sees it. In
   * hedge mode it is directly the exchange's position side; in net mode the
   * exchanges differ (OKX buy/sell mode only accepts `net`, Bitget's net-mode
   * position rows still carry long/short), so implementations translate it —
   * callers shouldn't be forced to understand that difference.
   *
   * `amount` is a positive numeric string in the margin currency, passed
   * through as is with no precision snapping — the exchange itself rejects
   * per currency precision, and truncating again on the platform side only
   * shows the user a number different from what they typed.
   *
   * Not implemented = the exchange has no isolated-margin concept (Deribit
   * perps are cross only).
   */
  adjustPositionMargin?(
    ref: InstrumentRef,
    params: {
      positionSide: 'long' | 'short';
      type: 'add' | 'reduce';
      amount: string;
    },
  ): Promise<void>;
  /**
   * Read back this instrument's current leverage setting (**optional**; an
   * instrument-level setting like setLeverage). Used for the order panel's
   * default: hard-coding 10x would overwrite the multiplier set on the
   * exchange the moment the user hits open long (setLeverage is a mandatory
   * step before ordering); only by reading it back can we follow it.
   *
   * `long`/`short` omitted = **upstream really didn't give it**, not "an
   * error": under OKX portfolio margin, cross lever for futures/perps can't
   * be queried, and likewise for pairs absent from Bitget's settings table.
   * Callers should then fall back to their own default multiplier — but
   * `perSide` is still valid (see above).
   * Transport / auth failures throw as usual, and the caller decides how to
   * report — swallowing them silently would make an invalid key look like
   * "the exchange is just 10x".
   *
   * Not implemented = the exchange has no readable instrument-level leverage
   * (Deribit has no such concept).
   */
  getLeverage?(
    ref: InstrumentRef,
    marginMode: 'cross' | 'isolated',
  ): Promise<PerpLeverageSetting>;
  /**
   * The account's **perp position mode** (**optional**): `one_way` = net
   * mode (OKX `net_mode` / Bitget `one_way_mode`; one net position per
   * instrument, an opposite order offsets it first); `hedge` = hedge mode
   * (OKX `long_short_mode` / Bitget `hedge_mode`; long and short positions
   * coexist, an opposite order opens the other one).
   *
   * Reads the same config the adapter already reads before ordering (same
   * cache), no separate path. Returns undefined when unreadable, **no
   * guessing**: callers use it for attribution like "is this order a close";
   * guessing net mode would exclude a hedge account's open orders as offsets
   * (see api's claim-orders `refreshPerpPositionMode`).
   *
   * Not implemented = the exchange has no such dimension (Deribit perps are
   * always net, but nothing in this repo depends on it).
   */
  getPerpPositionMode?(): Promise<PerpPositionMode | undefined>;
  /**
   * Whether perps can take **reduce-only plan orders** (optional, #718).
   *
   * TP/SL on the native carrier (the per-batch ones placed by position
   * re-attach) are reduce-only plan orders; if this answers false, callers
   * must switch to the platform carrier and **must not** drop reduce-only and
   * place anyway — that order would open a reverse position once the
   * position is gone.
   *
   * - `false`: definitely can't (OKX net mode: plan orders don't accept
   *   reduceOnly, tested 51205);
   * - `true`: can;
   * - `undefined`: not read, or the exchange makes no distinction (not
   *   implemented = always can). Callers take the original path; if it
   *   really can't be placed the exchange rejects it (already mapped to
   *   REDUCE_ONLY_UNSUPPORTED) — no guessing here.
   */
  planReduceOnlySupported?(): Promise<boolean | undefined>;
  /**
   * This instrument's current settlement-currency amount available for
   * ordering (**optional**, see MaxAvailableSize).
   *
   * When implemented it is authoritative — the only basis that can answer
   * "how much of this instrument can actually be bought": cross-currency
   * collateral, account-mode limits and margin already in use are all
   * included, none of which are in the balance rows.
   * Not implemented = the exchange has no such endpoint (Deribit doesn't);
   * callers fall back to the "settlement-currency balance row"
   * approximation, and **must not** treat the fallback as the exchange's
   * basis for terminal decisions.
   *
   * Returns `undefined` = **upstream really didn't give it** (e.g. it can't
   * be queried for this instrument under the account mode), not an error;
   * transport / auth failures throw as usual. Callers always fail-open on
   * `undefined`: better to let the exchange reject the order than to kill
   * an order that would have gone through just because the question had no
   * answer.
   */
  getMaxAvailable?(
    ref: InstrumentRef,
    opts?: { marginMode?: 'cross' | 'isolated' | 'cash' },
  ): Promise<MaxAvailableSize | undefined>;
  /**
   * A perp's max openable size under given conditions (**optional**, see
   * PerpMaxOpenSize).
   *
   * Returns `undefined` / a side omitted = can't be answered for these
   * conditions; callers fall back to the local estimate (fail-open, same
   * basis as getMaxAvailable); transport / auth failures throw as usual.
   */
  getPerpMaxOpen?(
    ref: InstrumentRef,
    query: PerpMaxOpenQuery,
  ): Promise<PerpMaxOpenSize | undefined>;

  // —— Orders ——
  placeOrder(req: PlaceOrderRequest): Promise<Order>;
  /**
   * Amend (capability-gated). Ack semantics like cancelOrder: returns once
   * the exchange accepts; the amended order state is synced via order
   * queries / the private stream (amend responses from OKX and others don't
   * contain the full order).
   */
  amendOrder(req: AmendOrderRequest): Promise<void>;
  /**
   * Amend a resting order's attached TP/SL (capability:
   * `orders.amendAttachedTpSl`). Ack semantics like amendOrder; callers must
   * read back `getAttachedTpslState` to verify.
   * **When not implemented, callers must not degrade to cancel-and-replace**
   * (see AmendAttachedTpslRequest).
   */
  amendAttachedTpsl?(req: AmendAttachedTpslRequest): Promise<void>;
  cancelOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<void>;
  getOrder(
    ref: InstrumentRef,
    id: { orderId?: string; clientOrderId?: string },
  ): Promise<Order>;
  getOpenOrders(type?: MarketType): Promise<Order[]>;
  /**
   * Incremental fill fetch (compensating fetch after WS disconnects, and the
   * sole upstream of the lot ledger).
   *
   * `deep` = use the exchange's **deep** fill-history endpoint (longer
   * retention, tighter rate limits; see
   * `capabilities.history.fillsDeepWindowMs`). Exchanges without a deep tier
   * just ignore this parameter — it's a switch for "can we backfill further
   * back", not two sets of semantics.
   *
   * `until` = upper bound of fill time (ms). Only needed to reach an **old**
   * window: list endpoints page from the newest row and stop at a page cap,
   * so `since` alone never gets back two months on a busy account. Exchanges
   * that can't bound the query upstream ignore it — callers filter by `ts`
   * either way.
   */
  getFills(params: {
    since: number;
    until?: number;
    type?: MarketType;
    deep?: boolean;
  }): Promise<Fill[]>;
  /**
   * Order history (terminal orders, capability: `history.orderHistory`).
   *
   * **It is not for the panel list** (the panel reads the local table). Its
   * only reason to exist is claiming back "child orders the exchange placed
   * on our behalf": when the attached TP/SL / plan orders Hoko placed on the
   * exchange trigger, the exchange generates its own execution order with no
   * matching local order row, so its fills get marked as filled-elsewhere —
   * the stop-loss the user set in Hoko took out the position, and nothing
   * shows up in the app.
   *
   * The claim key is `algoClientOrderId` (OKX's `algoClOrdId`) or
   * `clientOrderId` on the returned rows; **the fills endpoint doesn't
   * return these**, hence this extra query.
   *
   * Not implemented = such child orders can't be claimed on this exchange;
   * callers must degrade honestly (never fabricate attribution).
   */
  getOrderHistory?(params: {
    since: number;
    type?: MarketType;
    deep?: boolean;
  }): Promise<Order[]>;
  /**
   * Settlement records for option expiry delivery / exercise
   * (capability-gated, optional — handled like getAccountMargin: **not
   * implemented = the exchange doesn't do this business**, e.g. Bitget has
   * no options).
   * `since` is the lookback window start (ms); callers repeatedly look back
   * over a fixed window and converge by unique-key dedupe, so the adapter
   * needn't maintain a cursor. Upstream retention is limited (OKX bills: 7
   * days); anything older can't be retrieved.
   */
  getOptionSettlements?(params: {
    since: number;
  }): Promise<OptionSettlementRecord[]>;
  /**
   * History of funding fees paid/received (capability-gated, optional —
   * **not implemented = the exchange's funding history isn't integrated
   * yet**; callers must honestly label it "不含资金费" (excludes funding) to
   * the user, and never estimate from `getFundingRate`'s current rate; see
   * FundingPayment's comment).
   *
   * `since` is the lookback window start (ms); handled like
   * `getOptionSettlements`: callers repeatedly look back over a fixed window
   * and converge by unique-key dedupe; the adapter keeps no cursor. Upstream
   * retention is limited (OKX bills: 7 days); anything older can't be
   * retrieved.
   */
  getFundingHistory?(params: {
    since: number;
    type?: MarketType;
    /**
     * Throw `ExchangeUnavailableError` instead of returning a read that
     * isn't whole (#1285): raw.code `funding_truncated` on a page cap,
     * `funding_unmappable` when a funding row couldn't be mapped and would
     * otherwise be skipped. The review only sums bills over a span the
     * ledger is known to cover completely; a caller recording that coverage
     * needs to know the read was whole — a silently skipped bill would read
     * as "paid none" at that settlement.
     */
    strict?: boolean;
  }): Promise<FundingPayment[]>;
  /**
   * Perp position lifecycles **updated** at or after `since` (#1283,
   * optional — not implemented = the exchange has no such endpoint; callers
   * skip silently and fall back to funding bills, see
   * PositionHistoryRecord).
   *
   * Perps only: funding — the reason this exists — only accrues on perps.
   * Filtered by update time on both exchanges (Bitget measured 2026-10-28:
   * a record created before the window but closed inside it is returned),
   * so a short recent window still catches long-lived positions that just
   * closed. Retention: OKX 3 months, Bitget 90 days; `since` older than that
   * is clamped. Callers converge by upsert on recordKey. **Throws when a
   * page cap is hit** rather than returning a short read: the oldest records
   * are the ones dropped, and a caller that took the short read as complete
   * would never ask for them again.
   *
   * `signal`: checked before every page; aborting stops the walk (the
   * caller's timeout has already given up on the result, and the remaining
   * requests would only spend the account's rate-limit budget).
   */
  getPositionHistory?(params: {
    since: number;
    signal?: AbortSignal;
  }): Promise<PositionHistoryRecord[]>;
  /**
   * Funds moving in or out of the equity-basis account since `since` (#230,
   * optional — **not implemented = the exchange's transfer records aren't
   * integrated yet**; callers must honestly label it "未扣除当日充提" (today's
   * deposits/withdrawals not deducted) to the user, never count it as 0).
   *
   * A **different** contract from the two lookback endpoints above: those
   * are deduped on storage, and a missed page is recovered next round; here
   * the result feeds directly into a subtraction, and **one missing record is
   * a wrong number** — so hitting the pagination cap or any currency query
   * failing always throws; partial results are not allowed.
   *
   * `currencies`: for exchanges queried per currency (Deribit), a hint of
   * which currencies to query. The adapter also merges in currencies with a
   * current balance; callers pass those "with a balance at the day boundary",
   * covering the case "withdrew a whole currency today, balance now 0".
   * Exchanges not queried per currency ignore it.
   */
  getAccountTransfers?(params: {
    since: number;
    currencies?: readonly string[];
  }): Promise<AccountTransfer[]>;

  // —— Conditional orders (native) ——
  placeConditionalOrder(
    req: PlaceConditionalOrderRequest,
  ): Promise<ConditionalOrder>;
  cancelConditionalOrder(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<void>;
  /**
   * Amend a resting plan order (capability: `conditional.amend`).
   *
   * **When not implemented, callers must not degrade to "cancel and
   * re-place"**: some of these orders are a position's stop-loss; between
   * cancel and re-place the position is naked, whereas if an amend fails the
   * user at least keeps the original order.
   * Without this capability, reject honestly and let the user decide.
   */
  amendConditionalOrder?(req: AmendConditionalOrderRequest): Promise<void>;
  /**
   * Amend the TP/SL **attached** to a resting plan order (capability:
   * `conditional.amendAttachedTpSl`).
   *
   * Two field sets of the same endpoint as the one above (OKX `amend-algos`:
   * that one is newTriggerPx / newOrdPx, this one attachAlgoOrds); split for
   * the same reason as `amendPositionTpsl`.
   *
   * Not implemented = the exchange's plan orders can't carry attached
   * protection at all (on Bitget v3 UTA presets are **accepted and dropped**,
   * tested 2026-09-13; see the capability comment in bitget/index.ts);
   * callers reject honestly and must not degrade to cancel-and-replace.
   */
  amendConditionalAttachedTpsl?(
    req: AmendConditionalAttachedTpslRequest,
  ): Promise<void>;
  /**
   * Amend a set of resting position-level protection legs (capability:
   * `conditional.amend`).
   * Separate from the one above because both exchanges treat them as two
   * kinds of order: OKX's fields are newTpTriggerPx/newSlTriggerPx, Bitget's
   * takeProfit/stopLoss, while plan orders use newTriggerPx / triggerPrice.
   */
  amendPositionTpsl?(req: AmendPositionTpslRequest): Promise<void>;
  /**
   * Cancel a set of resting position-level protection legs
   * (capability-gated, optional).
   *
   * **Not implemented = cancel the order with `cancelConditionalOrder`**
   * (that's Bitget: protection legs and plan orders share
   * cancel-strategy-order). Implemented means the exchange has a
   * **dedicated** way to cancel: OKX protection legs go through amend with
   * `0` (see CancelPositionTpslRequest's comment) — a different endpoint and
   * parameter set from cancelling plan orders.
   */
  cancelPositionTpsl?(req: CancelPositionTpslRequest): Promise<void>;
  getOpenConditionalOrders(type?: MarketType): Promise<ConditionalOrder[]>;
  /**
   * How a plan order that is **no longer resting** actually ended
   * (capability-gated, optional).
   *
   * Why it exists: OCO reaping (api perp-plan.reapSpentOcoGroups) sees one
   * leg vanish from the resting list and must decide whether to cancel the
   * sibling — "left by triggering" must cancel it, "was cancelled" must keep
   * it, and on the resting-list dimension the two look identical. The
   * position snapshot can only give positive evidence when "that side's
   * position goes to zero"; with other batches on the same side it can't
   * answer. This asks the exchange for the terminal state directly:
   * OKX `GET /trade/order-algo?algoId`, Bitget `history-strategy-orders`.
   *
   * When `unknown` is returned (unreadable, unrecognized state, outside the
   * history window), callers fall back to position evidence; **must not**
   * treat unknown as canceled.
   */
  getConditionalOrderState?(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<ConditionalOrderState>;
  /**
   * **Which child orders were placed on our behalf** after this plan order
   * triggered (capability-gated, optional).
   *
   * It exists because of **the protection gap**: the platform-side TP/SL legs
   * a plan order carries only activate once "the triggered child order has a
   * fill", while the claim that links that child order back into the local DB
   * runs in api's sync (every 60s). A market-execution plan order is a full
   * position the moment it triggers, so from fill to leg activation takes up
   * to one or two sync cycles at worst — with no stop-loss on the position
   * meanwhile. On exchanges implementing this method, engine can ask once
   * itself and claim on the spot.
   *
   * **Not implemented = the exchange can't answer**; callers patiently wait
   * for the sync path to claim (never cobble it together from other fields:
   * Bitget's `strategy-sub-orders` tested unreliable on 2026-09-10 — better
   * to wait one more round).
   */
  getConditionalOrderChildren?(
    ref: InstrumentRef,
    conditionalOrderId: string,
  ): Promise<ConditionalOrderChildren>;
  /**
   * **Position-level TP/SL** resting on the exchange right now
   * (capability-gated, optional).
   *
   * Separate from `getOpenConditionalOrders` because they are two kinds of
   * order, two queries: that one is plan orders used for entry (OKX
   * ordType=trigger / Bitget type=trigger), this one protection legs (OKX
   * oco+conditional / Bitget type=tpsl). Each side's reads come as a pair —
   * existing implementations explicitly filter out the other's rows (see the
   * tpsl row check in mapBitgetStrategyOrder).
   *
   * **Not implemented ≠ the position has no protection**; it means "can't be
   * read back". Callers must store the two cases separately (see
   * perp_positions.tpsl's three states); showing unknown as "no protection"
   * makes users stack another one on a position that already has a
   * stop-loss.
   */
  getPositionTpsl?(type?: MarketType): Promise<PositionTpsl[]>;
  /**
   * Read back an **order already placed** to confirm whether the attached
   * TP/SL it declared was really registered by the exchange
   * (capability-gated, optional).
   *
   * Why this step is required: on options, OKX was observed to **silently
   * drop** attachAlgoOrds — the order returns sCode=0 and the tp/sl fields
   * in the order details are all empty. Claiming "stop-loss placed" based on
   * "order succeeded" is a fund-safety problem, not a display problem.
   *
   * The return value is **three-state per leg**; omitted = "can't tell", not
   * "not placed": mismatched field names, the exchange not having this
   * readback yet, and the readback itself failing all land on omitted.
   * Callers must not alert on omitted as "not registered" — a false alarm
   * pushes users to re-attach manually, stacking a second leg on an order
   * that is already protected.
   *
   * Division of labor with getPositionTpsl: this answers "was the protection
   * declared by this **order** registered", answerable even before the main
   * order fills; that one answers "what is resting on this **position**
   * now".
   */
  getAttachedTpslState?(
    ref: InstrumentRef,
    orderId: string,
  ): Promise<{ takeProfit?: boolean; stopLoss?: boolean }>;

  // —— Fee rates (capability-gated, optional) ——
  /**
   * This account's **taker** fee rate on the instrument, as a decimal,
   * **positive = fee charged** (0.0005 = 5 bps). The two exchanges use
   * opposite sign conventions (OKX `feeGroup[].taker` negative means a
   * charge, Bitget `takerFeeRate` positive means a charge); unified in the
   * adapter — callers shouldn't need to know.
   *
   * Use: the close-side fee in the breakeven price (Issue #697; previously a
   * hard-coded constant at the worst-case two-sided taker rate, so VIP-tier
   * users' breakeven prices were too high). Perps only; other market types,
   * unreadable fields, or non-finite values all return undefined — callers
   * fall back to the conservative constant, **never treating "unreadable" as
   * a 0 rate** (that would make the breakeven price too low and the close a
   * loss). Fee kickbacks (negative fees) count as 0.
   * Not implemented = the exchange isn't wired up yet; callers fall back
   * likewise.
   */
  getTakerFeeRate?(ref: InstrumentRef): Promise<number | undefined>;

  // —— Account mode (capability-gated, optional) ——
  /**
   * Account-level trading eligibility for the market type. **Not implemented
   * = the exchange has no such gates**; callers treat it as "tradable" (if a
   * gate really exists the exchange still rejects the order, so optimism
   * here never drops protection).
   */
  getTradingEligibility?(type: MarketType): Promise<TradingEligibility>;
  /**
   * Switch the account mode to the lowest tier that can trade this market
   * type. **Callable only when getTradingEligibility reports
   * switchable=true**; which tier to switch to is up to the adapter, and
   * callers shouldn't know the exchange's tier numbers. This is an
   * account-level settings change; callers must confirm with the user first.
   */
  switchAccountMode?(type: MarketType): Promise<void>;

  // —— Private streams ——
  watchOrders(): Subscription<Order>;
  // Copy-trading leader listening / real-time fee-share attribution booking
  watchFills(): Subscription<Fill>;
  watchPositions(): Subscription<Position>;
  watchBalances(): Subscription<Balance>;
  watchStatus(): Subscription<ConnectionStatus>;
  /**
   * Position **change notifications** (private WS positions channel,
   * capability-gated, Issue #353).
   *
   * Division of labor with `watchPositions`: that stream promises complete
   * Positions (with contract-value conversion, protection legs, etc.); this
   * method only says "this account's positions just changed" — the consumer
   * (engine account-stream) triggers a fast read-only getPositions sync on
   * notification, the snapshot remains the sole authority, and WS frames
   * themselves aren't stored. So quantities in frames are passed through in
   * native units, and closed-out positions must notify too (the frame with
   * `quantity` 0 matters most: a stop-loss taking out the position is that
   * frame), which the Position contract of `watchPositions` can't express at
   * all.
   *
   * `resync`: one frame is sent after the connection is (re)established,
   * logged in and subscribed, so the consumer re-checks the whole account —
   * changes missed during disconnection are recovered by this frame, not by
   * WS replay.
   *
   * Not implemented = the exchange has no private position stream;
   * consumers fall back to pure polling. Fatal errors (login rejected,
   * subscribe ack timeout, etc.) end the iteration by **throwing** (#420):
   * rejections genuinely about the key itself are AuthError (usable for
   * recording the account fault window), the rest are
   * ExchangeUnavailableError; consumers retry with backoff. Normal
   * completion (done) only means someone called unsubscribe.
   */
  watchPositionChanges?(): Subscription<PositionChange>;

  close(): Promise<void>;
}
