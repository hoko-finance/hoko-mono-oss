import type {
  Candle,
  ChartInterval,
  Fill,
  NormalizedRejectReason,
  Order,
  Position,
} from '@hoko/schemas';
import { optionTickStepIndex } from '@hoko/schemas';
import type {
  AccountTransfer,
  OptionSettlementRecord,
} from '../../core/clients';
import {
  InvalidOrderError,
  OrderGoneError,
  UnsupportedError,
} from '../../core/errors';
import type { PlaceOrderRequest } from '../../core/requests';

/**
 * Deribit field mapping: pure functions, no IO.
 * Deribit native IDs: coin-margined BTC-8AUG25-100000-C (day not
 * zero-padded) / USD-margined BTC_USDC-8AUG25-100000-C
 * Unified symbol: coin-margined BTC-08AUG25-100000-C / USD-margined
 * BTC_USDC-08AUG25-100000-C
 * (same convention as OKX's BTC_USD: an underscore in the first segment =
 * linear / USD-margined)
 *
 * For fractional strikes Deribit uses `d` as the decimal point
 * (`XRP_USDC-30SEP26-1d3-C` = 1.3; overview.md's example is `0d625`); the
 * unified symbol always writes `.`. `d` must not leak into the unified
 * symbol: api's optionSymbol regex and tpsl-domain's OPTION_SYMBOL_RE both
 * reject it, and every `Number(split('-')[2])` strike extraction yields
 * NaN, dropping the whole row (#753).
 */

/**
 * Deribit JSON number → decimal string (the decimal schema rejects
 * scientific notation)
 */
export function dec(n: number): string {
  const s = n
    .toFixed(8)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

/**
 * Deribit date segment D?DMMMYY (8AUG25) → unified date segment DDMMMYY
 * (08AUG25)
 */
export function deribitDateToUnified(date: string): string {
  return date.length === 6 ? `0${date}` : date;
}

/**
 * Deribit instrument_name → unified symbol (date zero-padded, strike `d` →
 * `.`)
 */
export function deribitOptionNameToSymbol(name: string): string {
  const [base, date, strike, cp] = name.split('-');
  if (!base || !date || !strike || !cp)
    throw new Error(`invalid deribit option name: ${name}`);
  return `${base}-${deribitDateToUnified(date)}-${strike.replace('d', '.')}-${cp}`;
}

/**
 * Unified symbol → Deribit instrument_name (date padding removed 08AUG25 →
 * 8AUG25, strike `.` → `d`)
 */
export function symbolToDeribitOptionName(symbol: string): string {
  const [base, date, strike, cp] = symbol.split('-');
  if (!base || !date || !strike || !cp)
    throw new Error(`invalid option symbol: ${symbol}`);
  return `${base}-${date.replace(/^0/, '')}-${strike.replace('.', 'd')}-${cp}`;
}

/**
 * Unified ref → Deribit instrument_name (shared by WS / market data).
 * Options use the date segment mapping; perps: BTC-USD-PERP →
 * BTC-PERPETUAL (coin-margined), BTC-USDC-PERP → BTC_USDC-PERPETUAL
 * (linear), consistent with the first-segment underscore convention.
 */
export function refToDeribitInstrumentName(ref: {
  marketType: string;
  symbol: string;
}): string {
  if (ref.marketType === 'option') return symbolToDeribitOptionName(ref.symbol);
  if (ref.marketType === 'perp') {
    const m = /^([A-Z]+)-(USD|USDC|USDT)-PERP$/.exec(ref.symbol);
    if (!m?.[1] || !m[2]) {
      throw new Error(`invalid deribit perp symbol: ${ref.symbol}`);
    }
    return m[2] === 'USD' ? `${m[1]}-PERPETUAL` : `${m[1]}_${m[2]}-PERPETUAL`;
  }
  throw new Error(`deribit instrument mapping: ${ref.marketType} unsupported`);
}

/**
 * Inverse of the perp branch above: BTC-PERPETUAL → BTC-USD-PERP,
 * BTC_USDC-PERPETUAL → BTC-USDC-PERP. Kept beside its forward twin so the
 * two can't drift; the public-data catalog's round-trip test (#2188) pins
 * them against each other.
 */
export function deribitPerpNameToSymbol(name: string): string {
  const m = /^([A-Z]+)(?:_(USDC|USDT))?-PERPETUAL$/.exec(name);
  if (!m?.[1]) throw new Error(`invalid deribit perpetual name: ${name}`);
  return `${m[1]}-${m[2] ?? 'USD'}-PERP`;
}

/**
 * Currency → Deribit USD index name. **Only BTC and ETH have `<ccy>_usd`**
 * (they're the only two `index_name` enum values ending in `_usd`; see
 * references/market-data.md#public-get-index-price); everything else is
 * `<ccy>_usdc` — the `price_index` of SOL / XRP / HYPE options is exactly
 * `sol_usdc` / `xrp_usdc` / `hype_usdc`. Underlying index price (REST and
 * WS) and balance-to-USD conversion share this one table: the three call
 * sites used to each build `_usd`, and the balance one had already once
 * made USDC permanently unconvertible to USD because of it.
 */
export function deribitIndexName(currency: string): string {
  const ccy = currency.toLowerCase();
  return ccy === 'btc' || ccy === 'eth' ? `${ccy}_usd` : `${ccy}_usdc`;
}

/**
 * Unified symbol → the currency parameter of Deribit private endpoints
 * (by_currency / by_label family).
 * Coin-margined contracts belong to the underlying coin (BTC/ETH);
 * USD-margined (first segment BTC_USDC) all belong to USDC.
 */
export function deribitCurrencyForSymbol(symbol: string): string {
  const head = symbol.split('-')[0] ?? '';
  const [base, linear] = head.split('_');
  return linear ?? base ?? '';
}

// ---------- Contract metadata (for place-time validation) ----------

/**
 * Fields of public/get_instrument relevant to place-time validation. Option
 * amount is in base (same unit as contract_size: 1 for BTC/ETH, 10 for
 * SOL/HYPE, 1000 for XRP); min_trade_amount is also the quantity step (see
 * the basis comment in rest.ts).
 * tick_size_steps: coarser steps in high price ranges (common on USDC
 * options); the higher the quote, the bigger the tick.
 */
export interface DeribitInstMeta {
  tickSize: number;
  tickSizeSteps: { above_price: number; tick_size: number }[];
  /**
   * Minimum order size, **also used as the step**.
   *
   * `schemas.md#schema-instrument` also has a `qty_tick_size` ("Minimum
   * quantity change (step size) for order amounts"), and an audit once
   * proposed "the step should come from it". Full measurement on 2026-09-09:
   * of BTC + ETH's **1782 listed option contracts, not one returned
   * `qty_tick_size`** (neither `public/get_instruments` nor
   * `public/get_instrument` has the key). I.e. the field doesn't exist on
   * options at all; taking the step from it is effectively hard-coding.
   * On options the step and the minimum are the same `min_trade_amount`.
   * Re-measure when wiring up perps/spot later.
   */
  minTradeAmount: number;
}

/**
 * The price step applicable at this price: the highest matching
 * above_price band in tick_size_steps, otherwise the base tick.
 *
 * Banding goes through @hoko/schemas' `optionTickStepIndex` — the same
 * thing has other consumers in api (optionPriceTick), web
 * (optionPriceStep) and okx (priceTickSz); before #180 there were four twin
 * implementations, now they share one source.
 */
export function deribitTickFor(meta: DeribitInstMeta, price: number): number {
  const steps = meta.tickSizeSteps.map((s) => ({
    abovePrice: s.above_price,
    tickSize: s.tick_size,
  }));
  const i = optionTickStepIndex(steps, price, meta.tickSize);
  return i < 0
    ? meta.tickSize
    : (meta.tickSizeSteps[i]?.tick_size ?? meta.tickSize);
}

/**
 * Aligns the order price to the tick applicable at that price; returns as
 * is when the tick is invalid.
 *
 * `mode` (audit R4-11): nearest by default; `down`/`up` are for **limit
 * prices typed by the user** — floor for buys, ceil for sells, so the fill
 * price never crosses the number the user wrote. Same semantics as OKX's
 * roundPriceToStep / Bitget's roundBitgetPriceToStep; **changing one means
 * checking the other two**.
 */
export function roundToDeribitTick(
  price: string,
  meta: DeribitInstMeta,
  mode: 'nearest' | 'down' | 'up' = 'nearest',
): string {
  const v = Number(price);
  const tick = deribitTickFor(meta, v);
  if (!(tick > 0) || !Number.isFinite(v)) return price;
  // Snap the quotient to 9 decimals before rounding: avoids binary floating
  // point turning an x.5 boundary into x.4999…
  const steps = Number((v / tick).toFixed(9));
  const rounded =
    mode === 'nearest'
      ? Math.round(steps)
      : mode === 'up'
        ? Math.ceil(steps)
        : Math.floor(steps);
  return dec(rounded * tick);
}

/**
 * base quantity validation (shared by place / amend): must be on the
 * min_trade_amount grid and not below the minimum.
 * Obviously illegal quantities are stopped locally instead of hitting the
 * exchange for a bare error code.
 * On options step and minimum are the same field; reason in
 * {@link DeribitInstMeta.minTradeAmount}.
 */
export function validateDeribitAmount(
  quantity: string,
  meta: DeribitInstMeta,
): string {
  const amount = Number(quantity);
  const step = meta.minTradeAmount;
  const onGrid =
    step > 0 && Math.abs(amount / step - Math.round(amount / step)) < 1e-6;
  if (!(amount > 0) || !onGrid) {
    throw new InvalidOrderError(
      'deribit',
      'QTY_NOT_REPRESENTABLE',
      `quantity ${quantity} is not representable (step=${step})`,
    );
  }
  if (amount < step) {
    throw new InvalidOrderError(
      'deribit',
      'MIN_SIZE_NOT_MET',
      `quantity ${quantity} below min trade amount ${step}`,
    );
  }
  return dec(amount);
}

const TIF_TO_DERIBIT: Record<string, string> = {
  gtc: 'good_til_cancelled',
  ioc: 'immediate_or_cancel',
  fok: 'fill_or_kill',
  // post_only is a separate parameter; TIF stays GTC
  postOnly: 'good_til_cancelled',
};

/**
 * Unified place request → private/buy|sell query parameters. Pure function,
 * exported for unit tests.
 * - Option amount is in the base coin (same unit as contract_size), the same
 *   basis as the unified model; no conversion needed;
 * - label = business clientOrderId (Deribit Broker attribution is an
 *   account-level mechanism; no prefix injection);
 * - attached TP/SL: the capability declares both product types unsupported
 *   (orders.attachedTpSl); callers must downgrade first, and passing it here
 *   throws as a backstop.
 */
export function buildDeribitOrderParams(
  req: PlaceOrderRequest,
  instrumentName: string,
  meta: DeribitInstMeta,
): Record<string, string> {
  if (req.attached?.takeProfit || req.attached?.stopLoss) {
    throw new InvalidOrderError(
      'deribit',
      'UNKNOWN',
      'deribit does not support attached tp/sl on orders',
    );
  }
  const amount = validateDeribitAmount(req.quantity, meta);
  const tif = TIF_TO_DERIBIT[req.timeInForce ?? 'gtc'] ?? 'good_til_cancelled';
  if (req.type === 'limit' && !(Number(req.price) > 0)) {
    throw new InvalidOrderError(
      'deribit',
      'PRICE_OUT_OF_RANGE',
      `limit order requires positive price, got ${req.price}`,
    );
  }
  return {
    instrument_name: instrumentName,
    amount,
    type: req.type,
    label: req.clientOrderId,
    ...(req.type === 'limit'
      ? {
          price: roundToDeribitTick(
            req.price as string,
            meta,
            req.priceRounding,
          ),
          time_in_force: tif,
        }
      : {}),
    /**
     * `post_only` must be paired with `reject_post_only` (audit 2026-09-09
     * M-D1).
     *
     * With only `post_only`, Deribit **reprices** rather than rejects: "If the
     * new price would cause the order to be filled immediately (as taker),
     * the price will be changed to be just below the spread". So a
     * crossing postOnly order rests at a price we never agreed to with an
     * open ack, while local `orders.price` still holds the user's number
     * until the next reconciliation overwrites it; and the
     * `11054 post_only_reject → PRICE_OUT_OF_RANGE` mapping can never be
     * hit. OKX / Bitget postOnly both "reject/cancel on crossing";
     * `reject_post_only:true` is what matches their semantics.
     */
    ...(req.timeInForce === 'postOnly'
      ? { post_only: 'true', reject_post_only: 'true' }
      : {}),
    ...(req.reduceOnly ? { reduce_only: 'true' } : {}),
  };
}

// ---------- Error translation ----------

/**
 * Deribit place/amend business rejection codes → unified rejection reason
 * (the basis for dispatching hints in the PRD's edge cases).
 * Codes and meanings follow the error code table at
 * https://docs.deribit.com/articles/errors entry by entry; **only codes with
 * a traceable source are registered** (adding one from memory turns an
 * unknown rejection into a confidently wrong category).
 *
 * Balance: 10009 not_enough_funds | 10039 not_enough_funds_in_currency
 *   (insufficient spot reserves / negative portfolio margin)
 * Quantity: 10002 qty_too_low | 10021 invalid_amount |
 *   10027 non_integer_contract_amount | 10032 whole_cost_too_low (notional
 *   minimum; the user's action is likewise "increase size")
 * Price: 10005 price_too_low | 10006 price_too_low4idx | 10007
 *   price_too_high | 10011 price_not_allowed | 10026
 *   price_precision_exceeded | 10043 price_wrong_tick | 11054
 *   post_only_reject (the resting price would fill immediately; essentially
 *   a price problem)
 * Contract not tradable: 10041 settlement_in_progress | 10012 book_closed |
 *   13019 orderbook_closed | 10019 locked_by_admin |
 *   11037 outdated_instrument_for_IV_order | 11046 outdated_instrument |
 *   10020 invalid_or_unsupported_instrument, 13020 not_found — these two
 *   literally mean "invalid instrument name", but we build the name
 *   ourselves from the unified symbol, so in practice they're only hit after
 *   the contract expires and is delisted; same basis as instMeta mapping
 *   get_instrument business failures to INSTRUMENT_SUSPENDED.
 *
 * The docs have **no** dedicated codes for "reduce_only conflict" or
 * "duplicate label": Deribit doesn't validate label uniqueness on placing
 * (13032 non_unique_order_label is about a by_label lookup hitting multiple
 * orders, not a rejected placement), so don't treat it as
 * DUPLICATE_CLIENT_ORDER_ID — that would send a query ambiguity into the
 * "first order may be in flight" reconciliation flow.
 *
 * The trigger price family (10034/10035/10044/11036 →
 * TRIGGER_PRICE_INVALID) is deliberately left out: Deribit's
 * placeConditionalOrder is still TODO, so these four codes can't be
 * triggered now, and the option-side frontend copy table has no
 * TRIGGER_PRICE_INVALID entry yet — both go together with conditional
 * orders.
 */
export const DERIBIT_ORDER_REJECT_REASONS: Record<
  string,
  NormalizedRejectReason
> = {
  '10009': 'INSUFFICIENT_BALANCE',
  '10039': 'INSUFFICIENT_BALANCE',
  '10002': 'MIN_SIZE_NOT_MET',
  '10032': 'MIN_SIZE_NOT_MET',
  '10021': 'QTY_NOT_REPRESENTABLE',
  '10027': 'QTY_NOT_REPRESENTABLE',
  '10005': 'PRICE_OUT_OF_RANGE',
  '10006': 'PRICE_OUT_OF_RANGE',
  '10007': 'PRICE_OUT_OF_RANGE',
  '10011': 'PRICE_OUT_OF_RANGE',
  '10026': 'PRICE_OUT_OF_RANGE',
  '10043': 'PRICE_OUT_OF_RANGE',
  '11054': 'PRICE_OUT_OF_RANGE',
  '10012': 'INSTRUMENT_SUSPENDED',
  '10019': 'INSTRUMENT_SUSPENDED',
  '10020': 'INSTRUMENT_SUSPENDED',
  '10041': 'INSTRUMENT_SUSPENDED',
  '11037': 'INSTRUMENT_SUSPENDED',
  '11046': 'INSTRUMENT_SUSPENDED',
  '13019': 'INSTRUMENT_SUSPENDED',
  '13020': 'INSTRUMENT_SUSPENDED',
};

/**
 * **Place exit only**: even with an error envelope carrying a business code,
 * these codes aren't enough to conclude "this order never entered matching"
 * — they always stay ExchangeUnavailableError, and upstream leaves them
 * pending as ack_unknown for reconciliation (executeOptionOrder's catch).
 *
 * The criterion is that the docs' wording describes **a processing / server
 * problem**, not **this order failing validation**:
 *   10001 error (general failure, no public information available)
 *   10040 retry ("can't be processed right now and should be retried")
 *   10047 matching_engine_queue_full (the request was already queued at the
 *     matching engine)
 *   11031 other_error (catch-all category for rare errors; semantics
 *     unknown)
 *   11051 system_maintenance, 13025 method_switched_off_by_admin, 13503
 *     unavailable
 *   11094 internal_server_error (unhandled server exception, possibly after
 *     acceptance)
 *   13008 request_failed ("invalid input **or internal failure**"; either is
 *     possible)
 *   13028 temporarily_unavailable ("not responding or processing takes too
 *     long")
 *   13888 timed_out ("did not manage to process request **when it was
 *     valid**")
 *
 * The cost of misjudging is asymmetric: a miss (a should-be-rejected order
 * left pending) gets settled by reconcileOrders via a label lookup; a false
 * positive (a really placed order written as rejected) makes the user
 * re-place after the "failure", doubling the position. So anything
 * uncertain goes in this table.
 */
export const DERIBIT_ACK_UNKNOWN_CODES = new Set([
  '10001',
  '10040',
  '10047',
  '11031',
  '11051',
  '11094',
  '13008',
  '13025',
  '13028',
  '13503',
  '13888',
]);

/**
 * Error codes for a cancel/amend/query target no longer live: 10004
 * order_not_found, 10010 already_closed, 11044 not_open_order. Not a
 * failure to the panel user; refreshing the list is enough (same basis as
 * OKX's OrderGoneError).
 */
export const DERIBIT_ORDER_GONE_CODES = new Set(['10004', '10010', '11044']);

/**
 * Trading JSON-RPC error → the error to throw (exported for unit tests).
 * null means the code isn't recognized, and the caller keeps the original
 * error (ExchangeUnavailable fallback).
 *
 * ## `opts.placement`: only the place exit settles unmapped codes
 *
 * This function hangs off `tradeCall`, which is shared by 8 call sites
 * (positions / order query / by_label lookup / cancel / place / fetch fills
 * / fetch deliveries). It **must not**, like OKX's `okxPlaceRejectError`,
 * blanket-classify unmapped codes as `InvalidOrderError('UNKNOWN')` — that
 * OKX function is only called on the row-level sCode of a place response,
 * so it's inherently "the verdict on this order"; blanket handling here
 * would also call "an unknown business error while querying positions" an
 * "order rejected".
 *
 * So the caller names the exit: `placement: true` means this request is
 * **private/buy|sell** (and future conditional order placement), and an
 * error envelope with a business code then equals "the exchange received
 * and explicitly rejected this order"; unmapped codes become
 * `reason='UNKNOWN'` with the exchange's original message kept. Previously
 * everything returned null → kept `ExchangeUnavailableError` → api's
 * `executeOptionOrder` handled it as ack_unknown: the pending row could
 * never be settled, the idempotency key was occupied forever, and the
 * reverse flow falsely reported "may have opened a position" (= OKX's
 * behavior before f2c08e2).
 *
 * Two exceptions **must** stay ExchangeUnavailable — those are the truly
 * "unknown outcome" cases:
 * 1. `raw.code` missing (HTTP-layer failure / non-JSON / response without
 *    error.code) — this function returns null on its first line;
 * 2. the code is in {@link DERIBIT_ACK_UNKNOWN_CODES} (a server-side
 *    processing problem).
 *
 * ## Measured on Deribit Test (2026-09-07, `scripts/smoke-deribit-reject.ts`
 * 7/7)
 * Unmapped codes **really exist and are common** on the real place path,
 * and all used to fall into ack_unknown:
 * - `11030 other_reject invalid_reduce_only_order` (reduce_only buy with no
 *   position) — 11030 is the docs' catch-all for "rare rejections", with
 *   the real reason in message;
 * - `-32602 Invalid params` (market order with post_only; placing on an
 *   **expired** contract — expired contracts on Deribit are
 *   `state=archivized`, still found by public/get_instrument, so instMeta
 *   can't stop them, and the rejection lands on this exit).
 * The same `-32602` on the order query exit (invalid order_id) was measured
 * to still be ExchangeUnavailableError — exactly the line this function's
 * per-exit split protects.
 */
export function deribitTradeRejectError(
  raw: {
    code?: string;
    message?: string;
    reason?: string;
  },
  opts?: { placement?: boolean },
): Error | null {
  if (!raw.code) return null;
  // The real cause is in reason (see deribitErrorRaw); fold it into the
  // message so logs aren't left with only a generic message
  const detail = `${raw.code}: ${raw.message ?? ''}${raw.reason ? ` — ${raw.reason}` : ''}`;
  if (DERIBIT_ORDER_GONE_CODES.has(raw.code)) {
    return new OrderGoneError('deribit', `deribit order gone ${detail}`, raw);
  }
  const reason = DERIBIT_ORDER_REJECT_REASONS[raw.code];
  if (reason) {
    return new InvalidOrderError(
      'deribit',
      reason,
      `deribit order rejected ${detail}`,
      raw,
    );
  }
  if (opts?.placement && !DERIBIT_ACK_UNKNOWN_CODES.has(raw.code)) {
    return new InvalidOrderError(
      'deribit',
      'UNKNOWN',
      `deribit order rejected ${detail}`,
      raw,
    );
  }
  return null;
}

/**
 * Deribit JSON-RPC error object. The real rejection reason is in `data`,
 * not in `message`.
 */
export interface DeribitRawError {
  code: number;
  message: string;
  data?: { reason?: string; param?: string; params?: string[] };
}

/**
 * Exchange error → unified `raw`.
 *
 * **`message` often carries no information**: `-32602` is always
 * `"Invalid params"`, `-32000` always `"Missing params"`; what's actually
 * wrong is in `data.reason` and `data.param(s)` (measured:
 * `must conform to tick size` / `param: price`,
 * `at least one of required parameters is missing` /
 * `params: [amount, contracts]`).
 * Previously only `code` and `message` were taken, and production debugging
 * saw nothing useful — checking one `-32602` required temporarily adding a
 * raw fetch to see the real cause.
 *
 * `message` keeps the upstream original untouched (normalized mapping goes
 * by `code`, not by text); the rejection reason goes separately in `reason`,
 * and the caller decides how to fold it into logs.
 */
export function deribitErrorRaw(error: DeribitRawError): {
  code: string;
  message: string;
  reason?: string;
} {
  const params =
    error.data?.params ?? (error.data?.param ? [error.data.param] : []);
  const bits = [
    error.data?.reason,
    params.length ? `(${params.join(', ')})` : undefined,
  ].filter(Boolean);
  return {
    code: String(error.code),
    message: error.message,
    ...(bits.length ? { reason: bits.join(' ') } : {}),
  };
}

// ---------- Order / position mapping ----------

/**
 * Order fields shared by private/buy|sell responses and get_order_state /
 * get_open_orders
 */
export interface DeribitOrderRaw {
  order_id: string;
  instrument_name: string;
  /**
   * Business clientOrderId (the label from placement echoed as is; may be
   * absent on orders placed elsewhere)
   */
  label?: string;
  direction: 'buy' | 'sell';
  /**
   * Market orders have no order price (older versions echo the string
   * "market_price"); only numbers are accepted
   */
  price?: number | string;
  amount: number;
  filled_amount?: number;
  average_price?: number;
  /** open | filled | rejected | cancelled | untriggered */
  order_state: string;
  order_type: string;
  reduce_only?: boolean;
  post_only?: boolean;
  creation_timestamp: number;
  last_update_timestamp: number;
}

const ORDER_STATUS: Record<string, Order['status']> = {
  open: 'open',
  filled: 'filled',
  cancelled: 'canceled',
  rejected: 'rejected',
};

/**
 * Deribit order → unified Order (exported for unit tests). Option amount is
 * base quantity; no conversion needed.
 * untriggered (conditional order not yet triggered) and non-option
 * instruments return null, to be dropped by the caller.
 */
export function mapDeribitOrder(raw: DeribitOrderRaw): Order | null {
  if (raw.instrument_name.split('-').length !== 4) return null; // non-option
  const status = ORDER_STATUS[raw.order_state];
  if (!status) return null;
  const filled = raw.filled_amount ?? 0;
  return {
    ref: {
      exchange: 'deribit',
      marketType: 'option',
      symbol: deribitOptionNameToSymbol(raw.instrument_name),
    },
    orderId: raw.order_id,
    clientOrderId: raw.label ?? '',
    side: raw.direction === 'sell' ? 'sell' : 'buy',
    type: raw.order_type === 'market' ? 'market' : 'limit',
    ...(typeof raw.price === 'number' && raw.price > 0
      ? { price: dec(raw.price) }
      : {}),
    quantity: dec(raw.amount),
    filledQuantity: dec(filled),
    ...(raw.average_price ? { avgFillPrice: dec(raw.average_price) } : {}),
    status: status === 'open' && filled > 0 ? 'partiallyFilled' : status,
    reduceOnly: raw.reduce_only ?? false,
    createdTs: raw.creation_timestamp,
    updatedTs: raw.last_update_timestamp,
  };
}

/**
 * One fill from private/get_user_trades_by_currency_and_time (only the
 * fields unified Fill uses).
 *
 * ✅ Field names and values checked against **real Deribit Test fills**
 * (2026-08-31, all 10 fields matched one by one; see
 * `apps/api/scripts/smoke-deribit-fills.ts`).
 *
 * The sign convention matches the unified model, **no negation needed**:
 * Deribit's `fee` is positive for a charge (measured: a taker charge of
 * 0.00003 BTC is positive) and negative for a maker fee kickback — exactly
 * the unified "charge positive, kickback negative" (Bitget the same way,
 * OKX the opposite — the three exchanges' differences are in the
 * mapBitgetFill comment, where fees once got booked as kickbacks).
 *
 * ⚠️ The date segment of `instrument_name` is **not zero-padded** (measured
 * `BTC-4SEP26-78000-C`), while the unified symbol pads it to
 * `BTC-04SEP26-…`. Don't use the contract name as an upstream/downstream
 * pairing key; use `trade_id`.
 */
export interface DeribitTradeRaw {
  trade_id: string;
  order_id: string;
  instrument_name: string;
  /**
   * The label from placement echoed as is; may be absent on orders placed
   * elsewhere
   */
  label?: string;
  direction: 'buy' | 'sell';
  price: number;
  /**
   * Fill quantity: options in base (not contracts), no conversion needed;
   * same basis as mapDeribitOrder
   */
  amount: number;
  /**
   * Fee (charge positive, kickback negative); the deduction currency is in
   * fee_currency
   */
  fee?: number;
  fee_currency?: string;
  /** M = maker, T = taker */
  liquidity?: string;
  timestamp: number;
  /**
   * **Only fills caused by liquidation have this field** (`trading.md`:
   * `"M"` maker side liquidated, `"T"` taker side liquidated, `"MT"` both
   * sides liquidated).
   *
   * Note it says "which side of this fill is being liquidated", and one side
   * may be **the counterparty** — we can only be sure "this fill relates to
   * a liquidation", not that this account was the one liquidated.
   * Normalization still lands as `liquidation`: to the user, "this row isn't
   * something you clicked" is the point, and the cost of mislabeling is far
   * smaller than drawing a real liquidation as a normal close (the user
   * would never find the cause).
   */
  liquidation?: string;
  /** limit | market | liquidation — liquidations leave a trace here too */
  order_type?: string;
  /**
   * Index price at the moment of the fill (`trading.md`: Index Price at the
   * moment of trade). Coin-margined option PnL is converted to USD with it
   * (#774).
   */
  index_price?: number;
}

/**
 * Deribit fill → unified Fill (pure function, exported for unit tests).
 *
 * Non-option instruments (anything other than four segments) return null to
 * be dropped by the caller, same basis as mapDeribitOrder.
 * A missing `fee` records 0 rather than dropping the whole row: **the fill
 * itself is certain**, and a missing fee only affects the broker fee-share
 * attribution item; dropping the row would make the lot ledger lose an open
 * / close out of nowhere, which is the unrecoverable error.
 */
export function mapDeribitTrade(raw: DeribitTradeRaw): Fill | null {
  if (raw.instrument_name.split('-').length !== 4) return null; // non-option
  if (!raw.trade_id || !Number.isFinite(raw.timestamp)) return null;
  const fee = Number(raw.fee);
  return {
    ref: {
      exchange: 'deribit',
      marketType: 'option',
      symbol: deribitOptionNameToSymbol(raw.instrument_name),
    },
    fillId: raw.trade_id,
    orderId: raw.order_id,
    ...(raw.label ? { clientOrderId: raw.label } : {}),
    side: raw.direction === 'sell' ? 'sell' : 'buy',
    price: dec(raw.price),
    quantity: dec(raw.amount),
    fee: Number.isFinite(fee) ? dec(fee) : '0',
    // The fee currency is the contract's settlement currency (coin-margined
    // BTC/ETH, USD-margined USDC), same source as deribitCurrencyForSymbol;
    // upstream wins when it gives one
    feeCurrency:
      raw.fee_currency ||
      deribitCurrencyForSymbol(deribitOptionNameToSymbol(raw.instrument_name)),
    liquidity: raw.liquidity === 'M' ? 'maker' : 'taker',
    // Set only when upstream really flagged a liquidation. **Normal fills
    // don't get normal**: Deribit fill rows have no open/close semantics
    // (`effect` is therefore always absent), and forcing a normal would make
    // the panel call "unknown" a "normal fill" (same basis as OKX's handling
    // of unmapped subTypes)
    ...(raw.liquidation || raw.order_type === 'liquidation'
      ? { kind: 'liquidation' as const }
      : {}),
    ...(Number(raw.index_price) > 0
      ? { indexPrice: dec(raw.index_price as number) }
      : {}),
    ts: raw.timestamp,
  };
}

/**
 * One `private/get_transaction_log` entry (only fields used for option
 * expiry).
 *
 * ## Why not `private/get_settlement_history_by_currency`
 * That endpoint looks like a better fit, but fails on both ends (measured on
 * Deribit Test 2026-09-09, `apps/api/scripts/probe-deribit-settlement.ts`;
 * criteria in `gotchas.md`):
 * 1. Option expiry there has `type` **`exercise`**, not the docs' enum
 *    value `delivery`; and `exercise` **can't** be passed as a request
 *    filter (`11043 bad_argument "type"`). Fetching with `type=delivery`
 *    always returns 0 rows — not a single expiry PnL, and no error.
 * 2. Its `profit_loss` / `session_profit_loss` are **platform-wide
 *    aggregates**, not this account's PnL (measured: that row's
 *    `session_profit_loss=634.18 BTC`, while account equity was only
 *    100.008 — 634 > 100, impossible for this account). The docs say so
 *    verbatim too.
 *
 * So per-account delivery bookings can only come from the transaction log.
 * The fields here were all checked in the same measurement round.
 */
export interface DeribitSettlementRaw {
  /**
   * Unique entry number (this adapter doesn't use it as the dedupe key;
   * reason in mapDeribitSettlement)
   */
  id?: number;
  /**
   * `expiry` (option expiry) / `delivery` (delivery) / `trade` /
   * `settlement` …
   */
  type: string;
  timestamp: number;
  /**
   * null on daily summary rows (`options_settlement_summary`); used to
   * filter them out
   */
  instrument_name?: string | null;
  /**
   * Booking currency, per the exchange (coin-margined BTC/ETH, USD-margined
   * USDC)
   */
  currency?: string;
  /**
   * Cash balance change = the exchange's raw booked value, i.e. this
   * account's PnL on this delivery
   */
  change?: number;
  /**
   * Delivered quantity (options in base); `position` is the post-trade
   * position, always 0 at expiry — don't use it
   */
  amount?: number;
  contracts?: number;
  /** Delivery / settlement price (0 for options expiring OTM) */
  price?: number;
  mark_price?: number;
  /**
   * `close sell` / `close buy` for deliveries; used to restore the position
   * direction at expiry
   */
  side?: string;
  position?: number;
  cashflow?: number;
  index_price?: number;
  settlement_price?: number;
}

/**
 * transaction_log categories that count as "principal movement" (#230).
 *
 * Matches `type` **exactly** rather than filtering server-side with the
 * `query` keyword: `query=transfer` is full-text matching and would also
 * pull in `LSP transfer` / `ADL transfer` / `liquidation transfer`
 * (position transfers between accounts on liquidation, which are PnL).
 *
 * The `deposit` shape was measured on Deribit Test (2026-10-06:
 * `type:"deposit"`, `change:100`, `currency:"BTC"`); `withdrawal` /
 * `transfer` can't be produced on testnet, so per the docs "`change` =
 * Change in cash balance" the signed raw value is taken — negative for
 * outflows, the same field as deposit, without re-deriving the sign from
 * the category name. `stake_reward` (STETH staking income, observed) and
 * `swap` (in-account currency swap) are income or internal conversions,
 * not included.
 */
const DERIBIT_TRANSFER_TYPES = new Set(['deposit', 'withdrawal', 'transfer']);

/**
 * transaction_log row → transfer. Wrong category or `change` missing / 0
 * returns null
 */
export function mapDeribitTransfer(
  raw: DeribitSettlementRaw,
): AccountTransfer | null {
  if (!DERIBIT_TRANSFER_TYPES.has(raw.type)) return null;
  const change = raw.change;
  if (typeof change !== 'number' || !Number.isFinite(change) || change === 0)
    return null;
  if (raw.id === undefined || !raw.currency) return null;
  if (!Number.isFinite(raw.timestamp) || raw.timestamp <= 0) return null;
  return {
    recordId: String(raw.id),
    amount: dec(change),
    currency: raw.currency,
    ts: raw.timestamp,
  };
}

/** transaction_log categories that count as "option expiry delivery" */
const DERIBIT_SETTLEMENT_TYPES = new Set(['expiry', 'delivery']);

/**
 * Deribit delivery entry → unified OptionSettlementRecord (pure function,
 * exported for unit tests).
 *
 * Only rows that are options (`instrument_name` with four segments) and
 * whose category is in {@link DERIBIT_SETTLEMENT_TYPES}; when `change` can't
 * be read, returns null (pnl is a required field of this table), and the
 * caller warns and skips. Note `change: 0` is **a legal value** (OTM expiry
 * has no cash change), so the check must use `Number.isFinite`, not
 * truthiness.
 *
 * Direction is restored from `side`: `close sell` = was long (closed by
 * selling), `close buy` = was short.
 * Not `position` — that's the **post-trade** position, always 0 at expiry.
 *
 * `exchangeRecordId` is still built as `instrument:timestamp` (the
 * convention stated in the option_settlements table comment). The entry's
 * own `id` would actually make a better dedupe key, but changing the format
 * would make **already synced** rows unrecognizable on the
 * `(exchange_account_id, exchange_record_id)` unique key and turn them into
 * duplicate inserts; the gain isn't worth that risk. A contract delivers
 * only once at a given moment, so the current format is naturally unique.
 */
export function mapDeribitSettlement(
  raw: DeribitSettlementRaw,
): OptionSettlementRecord | null {
  if (!DERIBIT_SETTLEMENT_TYPES.has(raw.type)) return null;
  const name = raw.instrument_name;
  // Non-option / daily summary row (name is null)
  if (name?.split('-').length !== 4) return null;
  if (!Number.isFinite(raw.timestamp) || raw.timestamp <= 0) return null;
  if (raw.change === undefined || !Number.isFinite(raw.change)) return null;

  const symbol = deribitOptionNameToSymbol(name);
  const qty = raw.amount ?? raw.contracts;
  const side =
    raw.side === 'close sell'
      ? ('long' as const)
      : raw.side === 'close buy'
        ? ('short' as const)
        : undefined;
  const settlePrice = raw.price ?? raw.mark_price;
  return {
    symbol,
    ...(side ? { side } : {}),
    // Option amount is base quantity (not contracts); same basis as
    // mapDeribitTrade
    ...(qty !== undefined && Number.isFinite(qty) && qty !== 0
      ? { quantity: dec(Math.abs(qty)) }
      : {}),
    ...(settlePrice !== undefined && Number.isFinite(settlePrice)
      ? { settlementPrice: dec(settlePrice) }
      : {}),
    // Index price during delivery (`get_transaction_log`'s index_price);
    // coin-margined delivery PnL is converted to USD with it (#774). Don't
    // substitute the price above: it carries price_currency and is in coin
    // for options
    ...(Number(raw.index_price) > 0
      ? { indexPrice: dec(raw.index_price as number) }
      : {}),
    pnl: dec(raw.change),
    // Booking currency per the entry; if absent, derived from the contract's
    // settlement currency (coin-margined: underlying coin / USD-margined: USDC)
    pnlCurrency: raw.currency || deribitCurrencyForSymbol(symbol),
    exchangeRecordId: `${name}:${raw.timestamp}`,
    ts: raw.timestamp,
    raw,
  };
}

/** Fields of interest from private/get_positions */
export interface DeribitPositionRaw {
  instrument_name: string;
  /** option | future | spot… */
  kind?: string;
  direction: 'buy' | 'sell' | 'zero';
  /** Options in base; positive for long, negative for short */
  size: number;
  average_price?: number;
  mark_price?: number;
  /**
   * Floating PnL, in the settlement currency (coin-margined = underlying
   * coin, USD-margined = USDC)
   */
  floating_profit_loss?: number;
  /**
   * Realized PnL, also in the settlement currency. The docs list it as an
   * always-present field.
   *
   * **The basis differs from OKX and isn't flattened** (same convention as
   * Position.realizedPnl): measured on Test, a just-bought position has `0`
   * here, while OKX gives `-opening fee` at the same moment; only after
   * closing does the fee-inclusive number appear here (-0.00004). Each
   * exchange shows only the number from its own app; computing one on the
   * platform side would just create a third number that matches neither.
   */
  realized_profit_loss?: number;
  index_price?: number;
}

/**
 * Deribit position → unified Position (exported for unit tests). Empty /
 * non-option positions return null.
 * Deribit accounts use cross margin, so marginMode reports cross.
 * PnL to USD: USD-margined (underscore in the first segment) settles in
 * USDC ≈ USD, taken as is; coin-margined is converted at the underlying
 * index price; ts is supplied by the caller (the positions response has no
 * timestamp).
 *
 * `contractSize`: how much base 1 contract of this instrument is
 * (`public/get_contract_size`). `size` is in base (account.md: "for options
 * size is in base currency"), contracts = size / contractSize. BTC/ETH
 * options are exactly 1, so using size directly as contracts never showed;
 * SOL/HYPE are 10 and XRP 1000, which would show 1 SOL contract as "10
 * 张" (10 contracts), and the multiplier the frontend derives from
 * quantity/contracts would become 1 (#753). If unavailable, contracts is
 * **not given**; the frontend shows the base quantity rather than guessing
 * a 1.
 */
export function mapDeribitPosition(
  raw: DeribitPositionRaw,
  ts: number,
  contractSize?: number,
): Position | null {
  if (raw.kind && raw.kind !== 'option') return null;
  if (raw.instrument_name.split('-').length !== 4) return null;
  const size = raw.size;
  if (!Number.isFinite(size) || size === 0) return null;

  const symbol = deribitOptionNameToSymbol(raw.instrument_name);
  const linear = (symbol.split('-')[0] ?? '').includes('_');
  const pnl = raw.floating_profit_loss ?? 0;
  const idx = raw.index_price ?? 0;
  const uplUsd = linear
    ? dec(pnl)
    : idx > 0
      ? (pnl * idx).toFixed(2)
      : undefined;
  // Realized PnL: the USD conversion check is word for word the same as upl
  // (same settlement currency, same index price). Absent (old payloads,
  // non-options) is treated as "not given", not 0 — the panel would show
  // "this exchange didn't give it" as a hard 0, and 0 has a meaning in this
  // column (the position hasn't been closed or charged yet)
  const realized = raw.realized_profit_loss;
  const realizedOk = realized !== undefined && Number.isFinite(realized);
  const realizedUsd = !realizedOk
    ? undefined
    : linear
      ? dec(realized)
      : idx > 0
        ? (realized * idx).toFixed(2)
        : undefined;

  return {
    ref: { exchange: 'deribit', marketType: 'option', symbol },
    side: raw.direction === 'sell' || size < 0 ? 'short' : 'long',
    quantity: dec(Math.abs(size)),
    ...(contractSize !== undefined && contractSize > 0
      ? { contracts: dec(Math.abs(size) / contractSize) }
      : {}),
    ...(idx > 0 ? { notionalUsd: (Math.abs(size) * idx).toFixed(2) } : {}),
    entryPrice: dec(raw.average_price ?? 0),
    markPrice: dec(raw.mark_price ?? 0),
    unrealizedPnl: dec(pnl),
    ...(uplUsd !== undefined ? { unrealizedPnlUsd: uplUsd } : {}),
    ...(realizedOk ? { realizedPnl: dec(realized) } : {}),
    ...(realizedUsd !== undefined ? { realizedPnlUsd: realizedUsd } : {}),
    // realizedPnlParts deliberately not given: Deribit's position response
    // only has the total, no close PnL / fee breakdown. The panel then offers
    // no breakdown entry at all (an entry that opens to nothing is worse than
    // no entry), rather than filling a fake breakdown with 0s
    marginMode: 'cross',
    ts,
  };
}

// ---------- Candles ----------

/**
 * Unified interval → `get_tradingview_chart_data` resolution. Deribit's list
 * is `1 3 5 10 15 30 60 120 180 360 720 1D` (docs, #1369): **no 240**, so
 * 4H is fetched as 60 and merged four to one (`group`). Buckets are UTC
 * aligned (0 / 4 / 8 … h), which is the same grid as the UTC+8 one OKX and
 * Bitget use, since 8 is a multiple of 4.
 *
 * `1D` candles open at **08:00 UTC** (Deribit's expiry boundary, measured
 * 2026-11-04), not UTC+8 midnight like OKX / Bitget: passed through as is —
 * `ts` is the exchange's open time on every exchange (the chart's daily date
 * label still lands on the right day in Asia/Shanghai).
 */
export const DERIBIT_CHART_RESOLUTION: Partial<
  Record<ChartInterval, { resolution: string; stepMs: number; group: number }>
> = {
  '1m': { resolution: '1', stepMs: 60_000, group: 1 },
  '3m': { resolution: '3', stepMs: 3 * 60_000, group: 1 },
  '5m': { resolution: '5', stepMs: 5 * 60_000, group: 1 },
  '10m': { resolution: '10', stepMs: 10 * 60_000, group: 1 },
  '15m': { resolution: '15', stepMs: 15 * 60_000, group: 1 },
  '30m': { resolution: '30', stepMs: 30 * 60_000, group: 1 },
  '1H': { resolution: '60', stepMs: 3_600_000, group: 1 },
  '2H': { resolution: '120', stepMs: 2 * 3_600_000, group: 1 },
  '3H': { resolution: '180', stepMs: 3 * 3_600_000, group: 1 },
  '4H': { resolution: '60', stepMs: 3_600_000, group: 4 },
  '6H': { resolution: '360', stepMs: 6 * 3_600_000, group: 1 },
  '12H': { resolution: '720', stepMs: 12 * 3_600_000, group: 1 },
  '1D': { resolution: '1D', stepMs: 86_400_000, group: 1 },
};

/**
 * Resolution entry for an interval; anything above a day (and anything
 * else not in the list above) is a caller bug — schemas'
 * `optionCandleIntervals` keeps it from reaching here
 */
export function deribitChartResolution(interval: ChartInterval): {
  resolution: string;
  stepMs: number;
  group: number;
} {
  const r = DERIBIT_CHART_RESOLUTION[interval];
  if (!r)
    throw new UnsupportedError(
      'deribit',
      'candles',
      `deribit has no chart resolution for ${interval}`,
    );
  return r;
}

/**
 * Request window for `limit` candles strictly before `before` (or up to
 * `now`). The endpoint is **inclusive at both ends** (a 1200-hour window
 * measured 1201 bars), so the end is `before - 1`. For grouped intervals the
 * start is aligned down to a bucket boundary: a window starting mid-bucket
 * would hand back a truncated first 4H candle, and the chart merges by open
 * time — the short one would stay in its cache for good.
 */
export function deribitChartWindow(
  interval: ChartInterval,
  limit: number,
  before: number | undefined,
  now: number,
): { start: number; end: number } {
  const { stepMs, group } = deribitChartResolution(interval);
  const bucket = stepMs * group;
  const end = before === undefined ? now : before - 1;
  const raw = end - limit * bucket;
  return { start: Math.floor(raw / bucket) * bucket, end };
}

/** `get_tradingview_chart_data` result (parallel arrays) */
export interface DeribitChartData {
  status?: string;
  ticks?: number[];
  open?: number[];
  high?: number[];
  low?: number[];
  close?: number[];
  volume?: number[];
}

/**
 * Parallel arrays → ascending unified candles, grouped for 4H, keeping only
 * candles opening strictly before `before`.
 *
 * - `status: 'no_data'` (window entirely before the instrument existed) →
 *   empty array, which is the "reached the start" signal of the candle
 *   contract.
 * - Hours without trades come back as flat bars at the last close with
 *   volume 0 (measured): they're real "no trades" bars and stay.
 * - `volume` is in base currency per the docs (option contracts are base
 *   sized on Deribit), the unified basis.
 */
export function mapDeribitChartData(
  raw: DeribitChartData,
  interval: ChartInterval,
  before: number | undefined,
): Candle[] {
  if (raw.status !== 'ok' || !raw.ticks) return [];
  const { stepMs, group } = deribitChartResolution(interval);
  const bucket = stepMs * group;
  const out: {
    ts: number;
    o: number;
    h: number;
    l: number;
    c: number;
    v: number;
  }[] = [];
  raw.ticks.forEach((t, i) => {
    const o = raw.open?.[i];
    const h = raw.high?.[i];
    const l = raw.low?.[i];
    const c = raw.close?.[i];
    if (
      o === undefined ||
      h === undefined ||
      l === undefined ||
      c === undefined
    )
      return;
    const v = raw.volume?.[i] ?? 0;
    const ts = group > 1 ? Math.floor(t / bucket) * bucket : t;
    if (before !== undefined && ts >= before) return;
    const last = out[out.length - 1];
    if (last && last.ts === ts) {
      last.h = Math.max(last.h, h);
      last.l = Math.min(last.l, l);
      last.c = c;
      last.v += v;
    } else {
      out.push({ ts, o, h, l, c, v });
    }
  });
  return out.map((b) => ({
    ts: b.ts,
    open: dec(b.o),
    high: dec(b.h),
    low: dec(b.l),
    close: dec(b.c),
    volume: dec(b.v),
  }));
}
