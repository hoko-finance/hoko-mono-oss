import { z } from 'zod';
import { position } from './account';
import { decimal, positiveDecimal, timestampMs } from './common';
import { exchangeId, tradeAccountId } from './exchange';
import { fill } from './order';
import { CALLBACK_PCT_MESSAGE, isValidCallbackPct } from './rules-schema';
import { type RulesSideShape, sideNeedsPlatform } from './rules-shape';
import { isValidLimitOffset } from './tpsl-template';
import { positionNoteFields, tradeNoteOrderField } from './trade-note';

/**
 * Perpetual trading (request/response shapes shared by the `/perps` routes
 * and the order panel).
 *
 * Differences from the option chain explain why the option-match structure
 * is not reused here:
 * - Perps have no "match audit card" step; the order parameters are exactly
 *   what the user fills in on the panel;
 * - TP/SL always rides with the main order to the exchange, so there are no
 *   deferred legs and no dependency on engine conditional orders.
 *   Note that "reliable" was once only an **assumption**: on the option side
 *   OKX was measured to silently drop attachAlgoOrds, yet the perp side was
 *   never read back to verify — an assumption taken as a guarantee. It is now
 *   read back to the same spec as options (see `perpTpslLeg.registered` and
 *   the verification section of api/lib/perp-order.ts) — live runs on Bitget
 *   demo trading confirmed that attached legs on both the limit and market
 *   paths really are registered.
 *
 * **Panel lists now read locally + reconcile in the background** (same basis
 * as options, see api/lib/perp-activity.ts). Early on every request pulled
 * from the exchange live, a shape that structurally cannot paginate: N
 * exchanges each return everything, with no global order and no shared
 * cursor, so each page re-hits every exchange. Once in a local table,
 * cross-exchange merging becomes a single ORDER BY and cursor pagination
 * becomes possible.
 */

/**
 * Margin mode: cross / isolated (per-exchange support in
 * capabilities.perp.marginModes)
 */
export const perpMarginMode = z.enum(['cross', 'isolated']);
export type PerpMarginMode = z.infer<typeof perpMarginMode>;

/**
 * Unified perp symbol: BTC-USDT-PERP. The length cap stops synthesized keys
 * from blowing up caches (audit M-2)
 */
export const perpSymbol = z
  .string()
  .max(24)
  .regex(/^[A-Z0-9]+-[A-Z]+-PERP$/, 'must be a perp symbol like BTC-USDT-PERP');

/**
 * Display name: the internal key with separators removed, matching what users
 * see on market sites (`BTC-USDT-PERP` → `BTCUSDT`, spot `BTC-USDT` →
 * `BTCUSDT`).
 *
 * Option symbols carry expiry and strike (`BTC-26DEC25-100000-C`) and become
 * unreadable once split, so only the "base-quote[-PERP]" shape is recognized
 * and anything else is returned unchanged — places that mix both kinds of
 * symbol, like notification titles, can apply it blindly.
 *
 * Lives in schemas rather than web: notification titles are assembled and
 * stored on the api / engine side; with a regex on each side, sooner or later
 * you get "BTCUSDT in-app, BTC-USDT-PERP in the push".
 *
 * `keepPerp` keeps the `-PERP` suffix (`BTC-USDT-PERP` → `BTCUSDT-PERP`): for
 * lists that **mix several markets** (the workbench "当前持仓" (Current
 * positions) shows options, perps and spot together; stripping the suffix
 * leaves only the instrument name, and you can't tell spot from perp). The
 * perp panel is all perps, so the suffix is pure noise there and it keeps the
 * default. Spot has no such suffix, so both modes produce the same shape.
 */
export function displaySymbol(
  symbol: string,
  opts?: { keepPerp?: boolean },
): string {
  const m = /^([A-Z0-9]+)-([A-Z]+)(-PERP)?$/.exec(symbol);
  if (!m) return symbol;
  return `${m[1]}${m[2]}${opts?.keepPerp ? (m[3] ?? '') : ''}`;
}

/**
 * One entry of the contract list (GET /perps/contracts): data source for the
 * contract picker dropdown.
 *
 * Kept separate from `ticker` instead of reusing it: the dropdown sorts by
 * **turnover** (defaulting to "the top N by volume on that exchange"), while
 * ticker only has volume24h in base — base volumes of different coins are
 * not comparable. The multiplication into USD must happen exactly once, on
 * the server; otherwise every caller multiplies by the price itself and
 * sooner or later two sorts disagree. tickSize comes along too: looking up
 * contract rules one by one while pulling hundreds of rows would blow the
 * /instruments count limit, and without a tick the dropdown prices can only
 * guess decimals from magnitude.
 */
export const perpContract = z.object({
  symbol: perpSymbol,
  base: z.string().max(24),
  quote: z.string().max(24),
  /**
   * Minimum price increment (single source of price decimals; see web's
   * fmtPrice)
   */
  tickSize: decimal,
  last: decimal,
  change24hPct: decimal,
  /**
   * 24h turnover (USD approximation: base volume × last price); list sort key
   */
  turnover24h: decimal,
});
export type PerpContract = z.infer<typeof perpContract>;

/**
 * Leverage multiple: positive integer, capped at 200.
 *
 * The 200 is only a **sanity gate**, not any exchange's tier: the real cap
 * varies per contract (InstrumentMeta.perp.maxLeverage), and both setting
 * leverage and placing orders clamp against it again. It used to be 125 (then
 * "the highest tier across exchanges"), but in 2026-09 Bitget BTCUSDT live
 * was measured offering 150 — capping at 125 had two consequences, neither as
 * simple as rejecting an out-of-range value: a user's 150x set on the
 * exchange **gets dropped on read-back** (the panel falls back to the default
 * multiple, and the next order overwrites his setting with that default), and
 * submitting 150x hits zod and returns a 400 with no business code.
 */
export const perpLeverage = z.number().int().min(1).max(200);

/**
 * Order request. Quantity is always in base (number of BTC), same basis as
 * InstrumentRef/Position; base→contracts conversion happens inside the
 * adapter (rejected with QTY_NOT_REPRESENTABLE when not evenly divisible).
 *
 * side uses the exchange primitives buy/sell rather than "open long/open
 * short": in net mode a "buy" may open a long or close a short, and
 * direction-named sides would contradict themselves under reduceOnly. The
 * panel's open long / open short buttons map to buy/sell in the frontend.
 */
/**
 * Execution constraint for advanced limit (timeInForce). Of the four
 * categories, "advanced limit" is not its own orderType: request layer =
 * limit + timeInForce, and the tab is only a UI concept (same decision as the
 * option four categories; see the internal plan "Order Types & Tpsl Lifecycle
 * Plan"). gtc is a plain limit, so only the three "advanced" values + gtc
 * (passing it explicitly equals omitting it) are listed here.
 */
export const perpTimeInForce = z.enum(['gtc', 'ioc', 'fok', 'postOnly']);
export type PerpTimeInForce = z.infer<typeof perpTimeInForce>;

/**
 * Upper bound of order time-to-live (minutes) = 30 days.
 *
 * **A sanity gate, not a product tier**: the frontend unit dropdown offers
 * "hours", and a four-digit input can type 9999 hours (1.1 years) — that is
 * no longer a "time-to-live" but "never expires", yet it would make ttlScan
 * scan a never-expiring row every 5 seconds and have SQL compute an absurd
 * interval. The way to express never-expires is to **leave it empty**
 * (omitted = no TTL), not to enter a meaninglessly large number.
 *
 * The option side's `ttlMinutes` still has no cap (`option-match.ts`); that
 * is existing behavior and is not retroactively tightened here.
 */
export const PERP_MAX_TTL_MINUTES = 43_200;

export const perpOrderRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    side: z.enum(['buy', 'sell']),
    type: z.enum(['market', 'limit']),
    /** Required for limit; ignored if passed for market */
    price: positiveDecimal.optional(),
    quantity: positiveDecimal,
    /**
     * Advanced limit: only allowed with type=limit (market has no resting
     * form, so postOnly etc. are meaningless)
     */
    timeInForce: perpTimeInForce.optional(),
    marginMode: perpMarginMode,
    /**
     * Set leverage before placing (on the exchange this is an account/contract
     * setting, not an order parameter). Omitted = keep the exchange's existing
     * setting untouched.
     */
    leverage: perpLeverage.optional(),
    /**
     * Reduce-only: used by close/reduce chains; the exchange guarantees no
     * new position is opened in the opposite direction
     */
    reduceOnly: z.boolean().optional(),
    /**
     * TP/SL strategy (scope='perp'); rides with the main order to the
     * exchange
     */
    templateId: z.uuid().optional(),
    /**
     * Order time-to-live (minutes): any part still unfilled at expiry is
     * canceled automatically by engine (`ttlScan`; stored column
     * `orders.ttl_minutes`; expiry = `created_at + ttl`).
     *
     * **Omitted = no TTL**: rests until filled or canceled manually.
     * Deliberately **not `.nullable()`**: the option side's `null` exists for
     * the sole purpose of countering the server default on the market-limit
     * path (`MARKET_LIMIT_DEFAULT_TTL_MINUTES`); perps set no server default,
     * so `undefined` already uniquely means "no TTL" — adding `null` would give
     * two values one meaning and needlessly create an ambiguity in the
     * idempotency digest (on that chain "omitted" and "explicit" must be
     * distinguishable; see idempotency.ts).
     *
     * Not passed down to the adapter: native GTD support differs between the
     * two exchanges, so engine cancels on a timer uniformly (see the internal
     * plan "Exchange Adapters Design").
     */
    ttlMinutes: z
      .number()
      .int()
      .positive()
      .max(PERP_MAX_TTL_MINUTES)
      .optional(),
    /**
     * The trade reason written with the order (#1981). Not an order
     * parameter: the api takes it off before placing and stores it once the
     * order is accepted; the ack's `noteSaved` says whether that worked
     */
    ...tradeNoteOrderField,
  })
  .refine(
    (v) =>
      v.type === 'limit' ||
      v.timeInForce === undefined ||
      v.timeInForce === 'ioc',
    {
      message: 'timeInForce requires a limit order (market only allows ioc)',
    },
  )
  /**
   * Reduce-only orders must not carry a TP/SL strategy.
   *
   * Strategy conversion only has side: when opening, buy=long holds, but for
   * reduce-only, buy means **closing a short** — the same buy yields exactly
   * opposite directions, so TP gets computed as SL and SL as TP, triggering
   * as soon as they're placed. Converting by the real direction of the
   * position being reduced requires a live position lookup, which is the job
   * of the close chain (closePerpPosition); the open chain here rejects the
   * combination fail-closed.
   */
  .refine((v) => !(v.reduceOnly && v.templateId !== undefined), {
    message: 'reduceOnly orders cannot carry a tpsl template',
    path: ['templateId'],
  })
  /**
   * TTL only applies to orders that **rest on the book**.
   *
   * - Market orders: perps use a **true market order** (the adapter passes
   *   `type:'market'` straight through), which completes on matching with no
   *   unfilled remainder to cancel — unlike option "market", which is really
   *   a limit at the best ask, so the option market path in fact must have a
   *   TTL.
   * - IOC / FOK: terminate immediately by definition, so TTL is meaningless
   *   (same as that refine in option-match).
   *
   * **Hiding this field in the frontend must be paired with rejecting it
   * here**: switching order type on the panel doesn't reset the form, and
   * calls bypassing the UI (idempotent replays, a future public API, old
   * clients) will still send it. Accepting and ignoring it means the user
   * chose it and it silently didn't take effect.
   */
  .refine(
    (v) =>
      v.ttlMinutes === undefined ||
      (v.type === 'limit' &&
        (v.timeInForce === undefined ||
          v.timeInForce === 'gtc' ||
          v.timeInForce === 'postOnly')),
    {
      message: 'ttlMinutes requires a resting limit order (not market/IOC/FOK)',
      path: ['ttlMinutes'],
    },
  );
export type PerpOrderRequest = z.infer<typeof perpOrderRequest>;

/**
 * TP/SL legs placed with the order (for ack display; prices on the same
 * basis as contract quotes)
 */
export const perpTpslLeg = z.object({
  leg: z.enum(['takeProfit', 'stopLoss']),
  triggerPrice: decimal,
  /** Omitted for market execution (OKX side ordPx=-1) */
  orderPrice: decimal.optional(),
  /** Trigger price type: contract last price / mark price / index price */
  source: z.enum(['last', 'mark', 'index']),
  /**
   * Did the exchange **really** register this leg — the result of reading back
   * after placing.
   *
   * Three states, none can be dropped:
   * - `true`  read back; protection holds on the exchange side;
   * - `false` main order accepted but this leg was **not** registered. Perps
   *           have no deferred fallback (engine's conditional-order executor
   *           only implements options), so this is **missing protection** and
   *           the user must see it — on the option side OKX was measured to
   *           silently drop attachAlgoOrds (order accepted, sCode=0, tp/sl all
   *           empty in order details); perps can't assume it won't happen just
   *           because "nobody has seen it";
   * - omitted **unverified**, not "not placed". Read-back failures, exchanges
   *           without read-back yet, and historical orders from before this
   *           column all land here. The UI must treat it differently from
   *           `false`: showing unknown as "missing protection" raises false
   *           alarms, while showing it as "placed" gives false security.
   *
   * Legs on the platform carrier: `true` = conditional order persisted (engine
   * takes over monitoring), `false` = persisting failed (missing protection,
   * ALERT sent). Same semantics carried over: both answer "does protection
   * hold on its carrier".
   */
  registered: z.boolean().optional(),
  /**
   * Carrier: native = exchange-native attached order (default, existing rows);
   * platform = engine platform-side conditional order (the only carrier for
   * staged/trailing/breakeven shapes; see the carrier-exclusivity invariant —
   * one order's rules go to exactly one carrier, never mixed).
   */
  carrier: z.enum(['native', 'platform']).optional(),
  /**
   * Platform staged leg: stage index and that stage's close ratio % (always
   * omitted on native legs)
   */
  stageIndex: z.number().int().nonnegative().optional(),
  ratioPct: decimal.optional(),
  /**
   * Platform trailing leg: triggerPrice expresses the **activation price**;
   * callback parameters live here
   */
  trailing: z
    .object({
      activationPrice: decimal,
      callbackPct: decimal.optional(),
      callbackAbs: decimal.optional(),
      /**
       * Hard stop line (#225). Legs built from a template have only one
       * source: a trailing stop that tracks from entry is derived by the
       * planner (= anchor × (1 ∓ retracement), Issue #698) — it is the line
       * this SL leg actually guards at the start, and the display leg frozen
       * into the ack must carry it; otherwise all there is to see is
       * "activation price = entry price".
       */
      hardStopPrice: decimal.optional(),
    })
    .optional(),
  /** Conditional-order row id of a platform leg (panel cancel/amend entry) */
  conditionalId: z.uuid().optional(),
});
export type PerpTpslLeg = z.infer<typeof perpTpslLeg>;

/**
 * Position-level TP/SL **actually resting on the exchange right now** (read
 * from in-flight algo orders, not the local ledger).
 *
 * Why the position side can't read locally: positions are a full mirror
 * (including positions the user opened in the exchange app, positions from
 * before a rebind, and protection legs added from other clients), while the
 * local `orders.raw.tpsl` only covers "what the opening order placed through
 * this platform declared at the time". The two drift over the position's
 * life — the user changes a trigger price on the exchange, cancels the SL
 * manually, or adds one — and the local ledger knows none of it. So position
 * rows trust only the exchange's reading.
 *
 * The difference from order rows is intentional, on the same dividing line
 * as "positions mirror everything / orders mirror only platform orders":
 * order rows answer "what protection did this order declare", position rows
 * answer "is this position protected right now".
 */
export const positionTpslLeg = z.object({
  leg: z.enum(['takeProfit', 'stopLoss']),
  /**
   * Exchange-side algo order id. OKX two-sided TP/SL is **one oco order with
   * two legs**, both sharing the same algoId — canceling cancels the whole
   * order (both legs go), and the UI must not let users think they can cancel
   * just one.
   */
  orderId: z.string(),
  triggerPrice: decimal,
  source: z.enum(['last', 'mark', 'index']),
  execution: z.enum(['market', 'limit']),
  /** Order price after trigger; omitted for market execution */
  orderPrice: decimal.optional(),
  /**
   * Quantity covered by this leg (in base); omitted when the exchange
   * expresses it as "whole position"
   */
  quantity: decimal.optional(),
  /**
   * This protection order's own **client order id** (Broker prefix stripped),
   * used to look up which order it was placed with — positions are netted, and
   * when one position is built from several orders, this is the only key on
   * the exchange side for "which order brought this SL".
   *
   * **Only OKX has it** (measured on demo trading 2026-09-04, see
   * scripts/diag-tpsl-attribution.ts): when placing, we pass the main order's
   * clOrdId verbatim into `attachAlgoOrds[].attachAlgoClOrdId`, and the
   * exchange echoes it as `algoClOrdId` on orders-algo-pending rows; an
   * equality match gives the attribution. Bitget's preset-style tpsl rows also
   * have a `clientOid`, but measured it is a copy of **its own orderId**, not
   * the main order's clientOid — not a key, so it is always omitted on Bitget.
   *
   * Omitted = **we don't know which order this leg belongs to**, never "it
   * belongs to no order": legs the user placed in the exchange app, legs placed
   * before a rebind, and all of Bitget's attached legs land here. The display
   * layer must show "—" rather than "no attribution".
   */
  clientOrderId: z.string().optional(),
  /**
   * **Placement time** (ms) of this protection order on the exchange. Both
   * legs of one order share the same value.
   *
   * Omitted = the exchange didn't return it (or the snapshot predates this
   * field), and the panel shows "—" — **never substitute the local persist
   * time**: the leg may have been placed by the user in the exchange app, and
   * locally there is no time for it at all.
   */
  createdTs: z.number().optional(),
  /**
   * The exchange marked this protection order as **paused** (OKX algo
   * `state='pause'`). Semantics are identical to `PerpPlanOrder.paused`: it's
   * still in the in-flight list but won't trigger right now, and the panel must
   * flag it explicitly — shown among normal rows, users would think this
   * position's protection is in effect.
   */
  paused: z.boolean().optional(),
  /**
   * Whether this protection order governs a **fixed quantity** (`order`:
   * generated after an attached order fills, or a partial-position TP/SL the
   * user placed; doesn't grow with adds), the **whole position** (`position`:
   * follows position size, closing that whole side on trigger), or can't be
   * determined (`unknown`). Omitted is the same as `unknown` (other exchanges,
   * and snapshots from before this field).
   *
   * The platform carrier's exclusivity gate relies on it to let the per-order
   * kind through (#1016, `perp-tpsl-carrier-gate.ts`): misjudgment may only
   * lean toward `unknown` / `position` blocking more, never reporting a
   * whole-position order as `order`.
   * - OKX: `closeFraction=1` → `position`; has `sz` and no `closeFraction` →
   *   `order` (§8.1).
   * - Bitget: read-back has no tpslMode (measured 2026-10-16: a whole-position
   *   order and a partial order of the same size are identical field by field
   *   except id / price), and a whole-position order's `qty` changes **in
   *   sync** with the position (on both add and reduce), so only "qty ≠
   *   current position size → `order`" is recognized; when equal the two
   *   can't be told apart, so it reports `unknown`, never `position`.
   */
  scope: z.enum(['order', 'position', 'unknown']).optional(),
});
export type PositionTpslLeg = z.infer<typeof positionTpslLeg>;

/**
 * All protection legs resting on one position side (raw grouping read back by
 * the adapter)
 */
export const positionTpsl = z.object({
  symbol: perpSymbol,
  /**
   * Which side's position these legs protect. **In net mode the exchange gives
   * no side** (there is only one position, no need to identify it), so it is
   * omitted and the caller claims it as "the only position on this contract".
   * In hedge mode it is always present — attributing the wrong side would draw
   * a long's SL onto the short position.
   */
  positionSide: z.enum(['long', 'short']).optional(),
  legs: z.array(positionTpslLeg),
});
export type PositionTpsl = z.infer<typeof positionTpsl>;

/**
 * Protection leg **triggered, with the close order it placed still resting
 * unfilled on the book** (Issue #421).
 *
 * As soon as a limit-execution TP/SL triggers, that protection disappears from
 * the exchange's position-level list (`tpsl` becomes empty), replaced by a
 * reduce-only limit order placed by the exchange. It wasn't placed through
 * Hoko, and under the "don't backfill orders from other clients" rule it
 * doesn't enter open orders either — so between trigger and fill the
 * position row shows blank TP/SL, and the user sees "price hit, not filled,
 * and the protection vanished" (2026-09-24 production case: Bitget WLD, after
 * TP triggered the placed order rested 6 minutes before filling).
 *
 * The check only recognizes orders where **the exchange itself can name the
 * leg** (Bitget `delegateType`: `stop_profit_limit` /
 * `position_stop_loss_limit`…, see the adapter's bitgetTriggerLeg), with no
 * price matching: the leg kind is a fact labeled by the exchange, while
 * guessing by price would also paint ordinary limit close orders the user
 * placed in the app as "TP triggered". OKX child orders carry no leg kind;
 * the api names them from their `algoId` against the legs it saw resting
 * on that position (api's `algoTriggerLegs`, 2026-12-19), and leaves them
 * out when that can't tell.
 *
 * Display only: canceling/amending this order goes through no protection-leg
 * chain (it is already an ordinary order).
 */
export const triggeredTpslOrder = z.object({
  leg: z.enum(['takeProfit', 'stopLoss']),
  /** Exchange-side id of the placed order */
  orderId: z.string(),
  /**
   * Order price; omitted for market-executed placed orders (those usually
   * fill on the spot, so this section rarely appears)
   */
  price: decimal.optional(),
  quantity: decimal,
  filledQuantity: decimal,
  /**
   * Creation time of the placed order (≈ trigger time, ms); omitted when the
   * exchange doesn't provide it
   */
  createdTs: z.number().optional(),
});
export type TriggeredTpslOrder = z.infer<typeof triggeredTpslOrder>;

export const perpOrderResult = z.object({
  /** Platform-side order row id (orders table) */
  orderId: z.uuid(),
  clientOrderId: z.string(),
  exchangeOrderId: z.string(),
  exchange: exchangeId,
  symbol: perpSymbol,
  side: z.enum(['buy', 'sell']),
  type: z.enum(['market', 'limit']),
  price: decimal.optional(),
  quantity: decimal,
  status: z.string(),
  /**
   * Filled quantity (in base). **Only acks that went through terminal-state
   * lookup have it**: market close uses IOC and completes on matching, but
   * "accepted" ≠ "filled" — without this field callers must not assume it
   * filled. Omitted for resting limit orders (resting is the goal; fill
   * progress converges via the order list / reconciliation).
   */
  filledQuantity: decimal.optional(),
  /**
   * Average fill price; likewise, only present after terminal-state lookup
   * with filled quantity > 0
   */
  avgFillPrice: decimal.optional(),
  reduceOnly: z.boolean(),
  marginMode: perpMarginMode,
  leverage: z.number().optional(),
  simulated: z.boolean(),
  /**
   * Order time-to-live (minutes), echoing the persisted value; omitted = this
   * order has no TTL. The ack must carry it so the panel can show the resting
   * window as a visible number instead of leaving users to guess (same as the
   * option `noviceOrderResult.ttlMinutes` → `orderStatusLine`).
   */
  ttlMinutes: z.number().int().positive().optional(),
  /** TP/SL placed with the order (from a template); omitted without template */
  tpsl: z
    .object({
      templateId: z.uuid(),
      templateVersion: z.number().int(),
      attached: z.array(perpTpslLeg),
    })
    .optional(),
});
export type PerpOrderResult = z.infer<typeof perpOrderResult>;

/**
 * Reasons an exchange won't let us switch account mode on the user's behalf,
 * normalized into a few categories (#218). By category rather than exchange
 * text: one category maps to one user action (cancel orders / close
 * positions / repay…), so the frontend can say exactly what to do; the raw
 * text still goes to analytics via blockedReason. Anything unrecognized is
 * `other`, and the frontend falls back to the generic path.
 */
export const ACCOUNT_MODE_BLOCKERS = [
  /** Has open orders (incl. plan orders / strategy orders) */
  'open_orders',
  /**
   * Has option positions (an option holding shape the target mode doesn't
   * support)
   */
  'option_positions',
  /**
   * Has other positions (isolated contracts, trial-bonus positions, required
   * to clear all positions…)
   */
  'positions',
  /** Has borrowings / margin positions */
  'borrowings',
  /** Lead trading / copy trading in progress */
  'copy_trading',
  /** Regional compliance restriction the user can't lift either */
  'compliance',
  /**
   * Account doesn't meet upgrade conditions (e.g. risk assessment not done);
   * only completable in the exchange app / website
   */
  'not_eligible',
  'other',
] as const;
export const accountModeBlocker = z.enum(ACCOUNT_MODE_BLOCKERS);
export type AccountModeBlocker = z.infer<typeof accountModeBlocker>;

/**
 * Account-level trading eligibility (account-mode threshold). Unlike error:
 * error means "couldn't read", this means "read it, and this account can't
 * trade perps right now" — the user actions are completely different.
 */
export const perpAccountEligibility = z.object({
  eligible: z.boolean(),
  /**
   * Readable label of the current account mode (exchange wording, e.g.
   * "现货模式" (Spot mode))
   */
  mode: z.string().optional(),
  /**
   * Whether the platform can switch it on the user's behalf (exchange exposes
   * an API and the precheck passed)
   */
  switchable: z.boolean().optional(),
  /**
   * Raw exchange reason when we can't switch (goes to analytics, not the UI)
   */
  blockedReason: z.string().optional(),
  /**
   * Categories of why we can't switch (deduped, in ACCOUNT_MODE_BLOCKERS
   * order)
   */
  blockedCodes: z.array(accountModeBlocker).optional(),
});
export type PerpAccountEligibility = z.infer<typeof perpAccountEligibility>;

/**
 * Switch account mode (to the lowest tier that can trade perps). An
 * account-level setting change; the frontend must confirm first
 */
export const switchPerpAccountModeRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
});
export type SwitchPerpAccountModeRequest = z.infer<
  typeof switchPerpAccountModeRequest
>;

/**
 * Account summary (available margin and max openable size for the order
 * panel). When error is set the balance fields are omitted — the UI must
 * distinguish "balance is 0" from "couldn't fetch balance"; showing the
 * latter as 0 makes users think the account was emptied.
 */
export const perpAccountSummary = z.object({
  /**
   * Omitted when no tradable account is bound (other fields likewise omitted,
   * error='no_exchange_account')
   */
  accountId: z.uuid().optional(),
  exchange: exchangeId.optional(),
  simulated: z.boolean().optional(),
  /**
   * Available balance in the settlement currency (USDT for USDT-margined
   * contracts)
   */
  availableMargin: decimal.optional(),
  marginCurrency: z.string().optional(),
  /** Total equity in USD */
  equityUsd: decimal.optional(),
  /**
   * Wallet balance in the settlement currency (the amount the user actually
   * holds), separate from availableMargin: on some exchanges the latter is
   * account-level available margin (e.g. Bitget UTA's effEquity-imr), which
   * deviates from the real balance due to position/order usage or multi-
   * currency conversion. Omitted = the exchange can't tell the two apart, and
   * the frontend falls back to availableMargin.
   */
  walletBalance: decimal.optional(),
  /**
   * Account-mode threshold. Omitted = the exchange has no such threshold or it
   * wasn't read; treated as tradable (if it really isn't, the order will be
   * rejected; this only exists to say so **upfront**).
   */
  eligibility: perpAccountEligibility.optional(),
  error: z.string().optional(),
});
export type PerpAccountSummary = z.infer<typeof perpAccountSummary>;

// ---------- Panel lists: cursor pagination ----------

/**
 * Common part of list responses.
 *
 * `syncedAt` / `syncError` are **required companions** of local reads: the
 * data comes from a snapshot, and users must know how fresh it is and why the
 * last reconciliation failed. Without them, a list that hasn't synced for
 * minutes looks exactly like a live list in the UI.
 */
const perpListMeta = {
  /** Next-page cursor; **omitted = last page** (not "an error") */
  nextCursor: z.string().optional(),
  /**
   * Time (ms) of the last successful reconciliation with the exchange;
   * omitted if never synced
   */
  syncedAt: z.number().optional(),
  /**
   * Reason code of the last failed reconciliation (data still returned, but
   * possibly stale)
   */
  syncError: z.string().optional(),
  /**
   * Deterministic detail code of the reconciliation failure
   * (contract_meta_unavailable, exchange business code, timeout…). syncError
   * folds every non-auth failure into exchange_unavailable, so on its own it
   * can't distinguish "upstream really down" from "we fail-closed on some
   * contract" — the latter doesn't heal itself.
   */
  syncErrorDetail: z.string().optional(),
  /**
   * Reason code when unreadable (e.g. no bound account); the list is always
   * empty when set
   */
  error: z.string().optional(),
};

/**
 * Environment flag of panel rows: **sent per row, not one for the whole
 * table**.
 *
 * A user can bind demo trading on OKX and live on Bitget, while the panel is
 * a cross-exchange view. A single table-wide badge either misleads or (if
 * shown only when all agree) disappears under mixed bindings — both make demo
 * orders look like real money. Order/fill rows take the simulated column
 * frozen at persist time rather than joining the accounts table: a rebind
 * flips the flag on the account, so a join would retroactively rewrite the
 * environment the order was placed in.
 */
const rowSimulated = z.boolean();

/**
 * Summary of platform-side protection legs on a position (shared by
 * `platformTpsl` / `platformTpslAwaiting`)
 */
export const platformTpslLeg = z.object({
  leg: z.enum(['takeProfit', 'stopLoss']),
  /**
   * Trailing leg = **activation price** (the panel must label it "移动"
   * (Trailing), not treat it as a fixed trigger price)
   */
  triggerPrice: decimal,
  trailing: z.boolean().optional(),
  /**
   * Effective trigger line after the breakeven ratchet has raised it (audit
   * W-L2). Fixed legs carry it only when it differs from triggerPrice (the
   * panel labels it "保本线" (break-even floor)); trailing legs carry it
   * whenever present — it is the only line guarding before activation, and the
   * panel must not report only the activation price. Same semantics as the
   * same-named field on conditionalOrderView.
   */
  effectiveTriggerPrice: decimal.optional(),
  /**
   * #1511: the breakeven ratchet's floor under a fixed SL leg (same as
   * conditionalOrderView.breakevenFloorPrice). With it the panel can tell
   * "the floor is in effect" (`effectiveTriggerPrice` equals it — then
   * `triggerPrice` is the user's own price, shown alongside) from a legacy
   * row whose effective line was a user amend.
   */
  breakevenFloorPrice: decimal.optional(),
  /**
   * Conditional-order row id (cancel/amend go through the conditional-order
   * chain)
   */
  conditionalId: z.uuid(),
});

/**
 * What a not-yet-on-duty platform leg is waiting for (#440). The panel must
 * be able to say "takes effect once which order fills": writing only
 * "待激活" (Pending activation), users can't tell whether it protects the
 * current position or a future slice.
 */
export const platformTpslAwaitingSource = z.discriminatedUnion('kind', [
  z.object({
    /**
     * Attached leg: waiting for this opening order resting on the exchange to
     * fill
     */
    kind: z.literal('order'),
    side: z.enum(['buy', 'sell']),
    /** Order price of a limit order; omitted for market */
    price: decimal.optional(),
    quantity: decimal,
  }),
  z.object({
    /**
     * Plan-order leg: waiting for the plan order to trigger (and then for its
     * execution order to fill)
     */
    kind: z.literal('plan'),
    side: z.enum(['buy', 'sell']).optional(),
    triggerPrice: decimal.optional(),
    triggerDirection: z.enum(['risesTo', 'fallsTo']).optional(),
    quantity: decimal.optional(),
  }),
]);

/**
 * Current position row = adapter Position + platform-side fields.
 *
 * Positions are a **full mirror** (including positions the user opened in
 * the exchange app): positions have no notion of ownership on the exchange,
 * and a contract's position is built jointly from platform and other-client
 * orders, so filtering by source is impossible and would also distort
 * account-level numbers like liquidation price/margin. The order list shows
 * only orders placed through this platform — the two tabs differ on purpose;
 * it isn't a bug.
 */
/**
 * Exchange-side protection leg on the panel = leg read back by the adapter +
 * **attribution** added on the platform side.
 *
 * Attribution is derived by api at read time by looking up local orders via
 * `clientOrderId` (see attributeTpslLegs in perp-activity). Omitted means the
 * same as for `clientOrderId`: we **don't know** which order this leg belongs
 * to (placed from another client, before a rebind, or any Bitget attached
 * leg), not "belongs to no order".
 */
export const perpPanelTpslLeg = positionTpslLeg.extend({
  /** The local order (orders.id) that placed this leg; omitted when unknown */
  sourceOrderId: z.uuid().optional(),
});
export type PerpPanelTpslLeg = z.infer<typeof perpPanelTpslLeg>;

export const perpPanelPosition = position.extend({
  simulated: rowSimulated,
  /**
   * Trade-reason notes of the position's current round (#1981); see
   * positionNoteFields
   */
  ...positionNoteFields,
  /**
   * Account row this row belongs to (`exchange_accounts.id`, #830). Now that
   * one exchange can have several bound accounts, cancel / amend / close /
   * attach must be sent with **this row's** account, not the one currently
   * selected on the page.
   */
  accountId: z.uuid(),
  /**
   * Protection legs resting on the exchange right now. **Three states** (sync
   * chain in api/lib/perp-activity):
   * - non-empty array → these legs are resting;
   * - empty array     → read, and this position really has **no** protection;
   * - omitted         → **not read** (exchange not wired, read failed, or the
   *                     snapshot predates this field).
   *
   * Empty array and omitted must never merge into a single "none": the former
   * can prompt the user to attach protection, while showing the latter as
   * "none" is a false alarm — and the user's first reaction to a false alarm
   * is to place another one, stacking two SLs on the same position.
   */
  tpsl: z.array(perpPanelTpslLeg).optional(),
  /**
   * Protection legs that triggered, with the placed close order still waiting
   * to fill (see triggeredTpslOrder). Present only when non-empty; listed
   * separately from `tpsl` — those legs can be canceled/amended, these can't.
   */
  triggeredTpsl: z.array(triggeredTpslOrder).optional(),
  /**
   * **Platform-side** (engine conditional order) legs **protecting this
   * position** right now. Deliberately separate from `tpsl`:
   * - Exchange read-back never sees platform legs — with only `tpsl`, a
   *   position carrying a trailing-stop/staged template would still show
   *   "未设止盈止损" (No TP/SL set), and the false alarm lures the user into
   *   stacking another set of protection;
   * - Not mixed into the `tpsl` array: that contract carries the exchange algo
   *   orderId (cancel/amend route by it); platform legs have none, and mixing
   *   would send cancel/amend to nonexistent exchange orders.
   * Computed at read time from conditional_orders (the local table is the
   * authoritative source); not snapshotted.
   *
   * **Only legs already on duty** (#440): pending legs whose source order
   * hasn't filled / plan order hasn't triggered are in
   * `platformTpslAwaiting`. They only protect "the slice that order will fill
   * in the future" and are 0 for the current position — in prod, 2 SL stages
   * on each of 3 resting limit orders were drawn as 6 stages of protection on
   * a position with **no SL at all**, and "一键撤销保护" (Cancel all
   * protection) would cancel them too.
   */
  platformTpsl: z.array(platformTpslLeg).optional(),
  /**
   * Platform legs **not yet on duty** (#440): attached legs waiting for the
   * source order to fill, plan-order legs waiting to trigger. Same attribution
   * key as `platformTpsl` (account + contract + side), but **not** current
   * protection of this position — the panel groups them separately and says
   * which order they wait for, and no "is it protected" check may count them.
   * Omitted = none.
   */
  platformTpslAwaiting: z
    .array(platformTpslLeg.extend({ awaiting: platformTpslAwaitingSource }))
    .optional(),
  /**
   * Breakeven backstop legs on duty for this position (#1488): the stop the
   * breakeven rule adds for whatever the user's own stops don't cover. Kept
   * out of `platformTpsl` on purpose — that list is what the protection
   * editor seeds user legs from and what "is it protected" checks count, and
   * the backstop is neither a user leg nor protection until armed. Absent
   * `effectiveTriggerPrice` = dormant (no line until the first TP fills).
   * Omitted = none.
   */
  platformBackstops: z
    .array(
      z.object({
        conditionalId: z.uuid(),
        effectiveTriggerPrice: decimal.optional(),
      }),
    )
    .optional(),
  /**
   * Protection legs on the **plan order** carrier (audit M1, 2026-09-02):
   * native attach lands as a reduceOnly trigger-type plan order, which is
   * neither in `tpsl` (that's the read-back of the exchange's position-level
   * oco/conditional, and plan orders aren't in that list at all) nor in
   * `platformTpsl`.
   *
   * Not producing this section doesn't mean "showing a bit less" but **a false
   * alarm that lures stacking**: after a successful native attach the
   * position row still says "未设止盈止损" (No TP/SL set), and the user follows
   * the prompt to attach again — same template and version is blocked by the
   * idempotency key, but a different template or version +1 produces a new
   * idempotency key and a new OCO group, so each lot gets a **second full set
   * of reduceOnly SLs**. After the first set triggers and closes the lot, the
   * second stays in flight (reduceOnly only prevents flipping, not closing
   * other positions) and will later chop other lots or a newly opened
   * position on the same side.
   *
   * Listed separately from `tpsl` for the same reason as `platformTpsl`:
   * cancel/amend routes differ (this section goes through the plan-order chain
   * by planOrderId), and mixing into one array would hit nonexistent exchange
   * orders.
   */
  planTpsl: z
    .array(
      z.object({
        leg: z.enum(['takeProfit', 'stopLoss']),
        triggerPrice: decimal,
        /**
         * Exchange-side plan order id (cancel/amend go through the plan-order
         * chain)
         */
        planOrderId: z.string(),
      }),
    )
    .optional(),
});
export type PerpPanelPosition = z.infer<typeof perpPanelPosition>;
export type PlatformPositionTpslLeg = NonNullable<
  PerpPanelPosition['platformTpsl']
>[number];

/**
 * Current positions (read from the local snapshot); positions is always empty
 * when error is set.
 *
 * Positions are **not paginated** (naturally bounded); the response still
 * carries `nextCursor` to match the shape of other list endpoints, and here
 * it is always omitted.
 */
export const perpPositionsResult = z.object({
  positions: z.array(perpPanelPosition),
  /**
   * All active accounts are demo trading. **An aggregate, not an environment
   * check**: under mixed bindings it is false, and judging environment by it
   * would treat demo positions as live. Environment always comes from the
   * row's simulated.
   */
  simulated: z.boolean().optional(),
  ...perpListMeta,
});
export type PerpPositionsResult = z.infer<typeof perpPositionsResult>;

/**
 * Result of a manual sync (the panel "同步" (Sync) button, and refreshes after
 * successful place/cancel/amend/close). `error` is returned with 200 rather
 * than as an error code: when sync fails, local data is still readable and the
 * panel displays as usual, just flagged "可能不新" (may be stale) — making it
 * an HTTP error would make the frontend treat the whole panel as failed to
 * load.
 */
export const perpSyncResult = z.object({
  syncedAt: z.number().optional(),
  simulated: z.boolean().optional(),
  error: z.string().optional(),
  /** Deterministic failure detail code (see perpListMeta.syncErrorDetail) */
  errorDetail: z.string().optional(),
});
export type PerpSyncResult = z.infer<typeof perpSyncResult>;

/**
 * Recent fills (read directly from the exchange): buy/sell markers on the
 * candlestick chart.
 *
 * Why not read the local orders table: perp resting orders have no write-back
 * path after filling (only the close order's IOC terminal lookup writes
 * avg_fill_price), so the price in local rows is the **order price**, not the
 * fill price, and plotting it would put markers in the wrong place. When error
 * is set, fills is always empty — an empty list and "not read" are
 * indistinguishable on the chart, and the latter would make users think they
 * never filled at that price.
 */
export const perpFillsResult = z.object({
  fills: z.array(fill),
  /**
   * The row cap was hit (#1252): `fills` holds the newest ones, and earlier
   * fills in the window may be missing. Bar replay reaches back weeks, where
   * the cap can bite; it says so instead of showing an empty stretch as
   * "no trades then"
   */
  truncated: z.boolean().optional(),
  /**
   * Whether the same filter (account, contract) has any of our fills at
   * all, ignoring the window: the chart's right-click menu offers "show /
   * hide fill markers" whenever the contract was ever traded, not only
   * when the last 24h have markers. Absent from older servers — the
   * client then falls back to `fills.length`
   */
  everFilled: z.boolean().optional(),
  simulated: z.boolean().optional(),
  error: z.string().optional(),
});
export type PerpFillsResult = z.infer<typeof perpFillsResult>;

/**
 * Lot ledger rows for bar replay (#1252): the lots of one account + contract
 * that were open at some point in `[sinceTs, untilTs]`, each with all its
 * closes, so the chart can work out the position and its average cost at any
 * bar in that range.
 */
export const perpReplayLotsQuery = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  /** Inclusive */
  sinceTs: z.coerce.number().int().nonnegative(),
  /** Inclusive; absent = now */
  untilTs: z.coerce.number().int().nonnegative().optional(),
});

export const perpReplayLot = z.object({
  id: z.uuid(),
  side: z.enum(['long', 'short']),
  marginMode: z.enum(['cross', 'isolated']),
  source: z.enum(['hoko', 'external', 'genesis']),
  openQty: decimal,
  /**
   * The ledger's cost price; null for `genesis` lots (cost truly unknown —
   * never estimated)
   */
  entryPrice: decimal.nullable(),
  openedTs: timestampMs,
  closes: z.array(z.object({ qty: decimal, closedTs: timestampMs })),
});
export type PerpReplayLot = z.infer<typeof perpReplayLot>;

/**
 * When `error` is set `lots` is always empty. `ledgerStartTs` absent = the
 * ledger hasn't started for this account; before it the ledger knows nothing
 * (positions opened earlier only show up later as cost-unknown `genesis`
 * lots), so the chart must say "no ledger data" there rather than draw "flat".
 * `truncated`: more lots than the cap — the answer is incomplete and must not
 * be drawn as an average
 */
export const perpReplayLotsResult = z.object({
  lots: z.array(perpReplayLot),
  ledgerStartTs: timestampMs.optional(),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
});
export type PerpReplayLotsResult = z.infer<typeof perpReplayLotsResult>;

/**
 * Close/reduce request. quantity omitted = close all; price is required when
 * execution=limit. Closes are always placed reduceOnly: even if the position
 * was closed elsewhere in the meantime, the exchange just rejects the order
 * rather than opening a new position in the opposite direction.
 */
export const closePerpPositionRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  /**
   * Identifies which side to close in hedge mode; may be omitted in net mode.
   * When the server's live position lookup finds "both long and short
   * positions on the same contract but no side specified" it rejects with
   * position_side_required — picking either one there would be guessing the
   * side for the caller.
   */
  positionSide: z.enum(['long', 'short']).optional(),
  /**
   * Identifies whether to close the cross or the isolated position. On OKX the
   * same contract **and side** can hold cross and isolated positions at once
   * (its own panel lets you pick margin mode per order), which positionSide
   * can't distinguish; when omitted with several same-side positions, the
   * server rejects with margin_mode_required — picking one would be guessing
   * which bucket the caller means.
   */
  marginMode: z.enum(['cross', 'isolated']).optional(),
  execution: z.enum(['market', 'limit']),
  price: positiveDecimal.optional(),
  /** In base; omitted = close all */
  quantity: positiveDecimal.optional(),
});
export type ClosePerpPositionRequest = z.infer<typeof closePerpPositionRequest>;

/**
 * Reverse request (close the current position and open the same size in the
 * opposite direction).
 *
 * The server chains "live position lookup → reduceOnly IOC market close-all →
 * terminal lookup → open the reverse by actual filled size" within one
 * request, instead of having the frontend send two independent orders: there
 * is no lock across two requests, and a close being "accepted" isn't
 * "filled" — reversing immediately on that basis would, on partial/zero fill,
 * leave a residual position + a new reverse position (in hedge mode, two real
 * exposures).
 *
 * positionSide is **required** (optional on close): it doubles as a replay
 * guard — after a successful reverse the position side has flipped, so
 * resending the same request is rejected with no_position because no
 * position exists on that side, rather than closing the newly opened reverse
 * position.
 */
export const reversePerpPositionRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  positionSide: z.enum(['long', 'short']),
  /**
   * Same as close: identifies which one to reverse when same-side
   * cross/isolated positions coexist
   */
  marginMode: z.enum(['cross', 'isolated']).optional(),
});
export type ReversePerpPositionRequest = z.infer<
  typeof reversePerpPositionRequest
>;

/**
 * Why the reverse leg didn't open. None of the four is a "failure"; they are
 * **truthfully reported intermediate states**: the close leg already
 * happened, and the user must know what position they hold now.
 */
export const perpReverseSkipReason = z.enum([
  /**
   * Close order had zero fill (IOC fully voided; typically from hitting our own
   * opposite resting order and triggering self-trade prevention) → position
   * unchanged
   */
  'close_not_filled',
  /**
   * Close order partially filled → reduced but not flat; **deliberately no
   * reverse open** (otherwise after netting the size is something nobody can
   * explain)
   */
  'close_partially_filled',
  /**
   * Terminal lookup got no result → filled size unknown, never open (better to
   * do less than to add to the position out of thin air)
   */
  'close_outcome_unknown',
  /**
   * Fully closed, but the reverse open was rejected or upstream failed → now
   * flat
   */
  'open_failed',
]);
export type PerpReverseSkipReason = z.infer<typeof perpReverseSkipReason>;

/**
 * Reverse ack. close is always present (by this point the close leg has been
 * sent); open only when it actually opened. Both are mutually exclusive with
 * skipped: when open is set skipped is omitted, and vice versa.
 */
export const perpReverseResult = z.object({
  /**
   * Close-leg ack (including filledQuantity after the terminal lookup)
   */
  close: perpOrderResult,
  /** Reverse-open leg ack; omitted when not opened, reason in skipped */
  open: perpOrderResult.optional(),
  skipped: perpReverseSkipReason.optional(),
  /**
   * Reverse leg's rejection code when skipped='open_failed' (same set as the
   * order endpoint's error)
   */
  openError: z.string().optional(),
  /**
   * Reverse leg "submitted but outcome unknown": **must not** re-place on this
   * basis; check positions/orders first
   */
  openAckUnknown: z.boolean().optional(),
});
export type PerpReverseResult = z.infer<typeof perpReverseResult>;

/**
 * Cancel: identified by exchange-side ordId (naturally held by the order
 * list)
 */
export const cancelPerpOrderRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  orderId: z.string().min(1).max(64),
});
export type CancelPerpOrderRequest = z.infer<typeof cancelPerpOrderRequest>;

/** Amend: at least one of newPrice / newQuantity (quantity in base) */
export const amendPerpOrderRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    orderId: z.string().min(1).max(64),
    newPrice: positiveDecimal.optional(),
    newQuantity: positiveDecimal.optional(),
  })
  .refine((v) => v.newPrice !== undefined || v.newQuantity !== undefined, {
    message: 'newPrice or newQuantity required',
  });
export type AmendPerpOrderRequest = z.infer<typeof amendPerpOrderRequest>;

/**
 * Chase: amend an **in-flight limit order**'s price to the same-side top of
 * book (buy → best bid, sell → best ask), and hand it to engine to keep
 * following the book (`orders.raw.chase`; see chasePerpOrder in api
 * perp-order.ts and engine order-chasing).
 *
 * Not the same as the simple option `ask_chase`: that one has a buy chase the
 * **opposite side** (best ask), intending to take immediately; chase queues
 * at the head of **our own** side waiting to fill, never crossing the book, so
 * the fill price is never worse than the book. The request has the same shape
 * as cancel (identified by exchange-side ordId), and stopping a chase uses it
 * too.
 */
export const chasePerpOrderRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  orderId: z.string().min(1).max(64),
});
export type ChasePerpOrderRequest = z.infer<typeof chasePerpOrderRequest>;

/**
 * Chase ack: `price` is the book price aligned to this time; `amended=false`
 * = the original price was already at the top, no amend was sent
 */
export const chasePerpOrderResult = z.object({
  chasing: z.literal(true),
  price: positiveDecimal,
  amended: z.boolean(),
});
export type ChasePerpOrderResult = z.infer<typeof chasePerpOrderResult>;

/**
 * Chase flag, stored in `orders.raw.chase` (jsonb is only merged, never
 * overwritten — same pattern as the frozen legs in `raw.tpsl`). engine polls
 * the DB for in-flight orders with `raw->'chase'->>'mode' = 'book'`; stopping
 * a chase / the user manually changing the price = deleting the key entirely
 * (`raw - 'chase'`), and engine unsubscribes on its next scan.
 *
 * Why raw instead of a column: it is transient state within one order's life,
 * with no readers after the terminal state; a column needs a migration, and
 * the orders table has already been through one locking rewrite (0019) — not
 * worth it.
 *
 * `fromPrice` is the order price when the chase started: engine's chase cap
 * is based on it (see order-chasing), not on "the current price" — otherwise
 * each round would reset to the new price and the cap would be meaningless.
 */
export const PERP_CHASE_RAW_KEY = 'chase' as const;
export const perpChaseFlag = z.object({
  mode: z.literal('book'),
  startedAt: z.number().int().nonnegative(),
  fromPrice: positiveDecimal.optional(),
});
export type PerpChaseFlag = z.infer<typeof perpChaseFlag>;

/**
 * Reads the chase flag from `orders.raw`; anything not of the valid shape
 * (old rows / hand-corrupted) is treated as not chasing
 */
export function readPerpChase(raw: unknown): PerpChaseFlag | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const parsed = perpChaseFlag.safeParse(
    (raw as Record<string, unknown>)[PERP_CHASE_RAW_KEY],
  );
  return parsed.success ? parsed.data : undefined;
}

// ---------- Plan orders (exchange-native trigger orders) ----------

/**
 * Trigger price source (used by **conditional orders engine manages itself**,
 * such as trailing stops). The three sources match plan orders — the index
 * path was added later: engine originally subscribed only to the
 * tickers/mark-price channels, `Ticker.indexPrice` was always empty, so legs
 * on the index source read no price every round while the panel showed
 * "监控中" (Monitoring) with zero actual protection, which is why it was
 * blocked at creation then. After subscribing to index-tickers that reason no
 * longer holds (monitor's `perpIndexPrice`).
 *
 * Same values as `perpPlanTriggerSource` but **not merged**: "is it
 * supported" is decided by different things for the two — plan orders follow
 * the exchange capability table
 * (`capabilities.conditional.triggerPriceSources`, the server 422s by it),
 * platform legs follow which prices engine itself feeds. Sharing one name
 * means adding/removing a source on either side would silently change the
 * other.
 */
export const perpTriggerSource = z.enum(['last', 'mark', 'index']);
export type PerpTriggerSource = z.infer<typeof perpTriggerSource>;

/**
 * Trigger price source for plan orders (exchange-native trigger orders).
 * Triggering is judged on the exchange side; which sources each exchange
 * supports is in the adapter's `capabilities.conditional.triggerPriceSources`
 * — all three currently support all three sources (Bitget's index price isn't
 * documented; it was found by testing, see the bitgetTriggerBy comment). The
 * server still checks the capability table before placing (see perp-plan's
 * 422 trigger_source_not_supported; the frontend also greys out unsupported
 * options by it) — don't hardcode "all three support it today" as an
 * assumption.
 *
 * The two sets are not merged into one: see `perpTriggerSource` for why (same
 * values, but different "is it supported" criteria — here the exchange
 * capability table, there engine's price feeds).
 */
export const perpPlanTriggerSource = z.enum(['last', 'mark', 'index']);
export type PerpPlanTriggerSource = z.infer<typeof perpPlanTriggerSource>;

/**
 * Target state of **attached** TP/SL legs on an in-flight order (the
 * submission shape of the 4c "修改止盈止损" (Edit TP/SL) dialog).
 *
 * Protection placed with the main order (OKX attachAlgoOrds / Bitget preset
 * tp/sl) isn't an independent algo order before the main order fills; it can
 * only be added, changed or removed by **amending the main order** (OKX
 * `amend-order`'s attachAlgoOrds, Bitget `modify-order`'s
 * takeProfit/stopLoss; both verified on demo trading 2026-09-09/10, see the
 * internal plan "Perp Order Tpsl Attach Plan" §3).
 *
 * Three ways to write each leg: a full spec = set it like this (add if
 * absent, change if present); `{remove:true}` = remove this leg; omitted =
 * leave it. Removal uses an explicit object rather than a magic `0` — the
 * `positiveDecimal` constraint is intentional, and both exchanges' "pass 0 to
 * delete" is an adapter-internal dialect.
 */
export const attachedTpslLegSpec = z.object({
  triggerPrice: positiveDecimal,
  source: perpPlanTriggerSource,
  execution: z.enum(['market', 'limit']),
  /** Order price for limit execution; ignored for market execution */
  price: positiveDecimal.optional(),
});
export type AttachedTpslLegSpec = z.infer<typeof attachedTpslLegSpec>;

const attachedTpslLegPatch = z.union([
  attachedTpslLegSpec,
  z.object({ remove: z.literal(true) }),
]);
export type AttachedTpslLegPatch = z.infer<typeof attachedTpslLegPatch>;

export const amendPerpOrderTpslRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    /** Exchange-side order id (naturally held by the panel row) */
    orderId: z.string().min(1).max(64),
    takeProfit: attachedTpslLegPatch.optional(),
    stopLoss: attachedTpslLegPatch.optional(),
  })
  .refine((v) => v.takeProfit !== undefined || v.stopLoss !== undefined, {
    message: 'takeProfit or stopLoss required',
  })
  .refine(
    (v) =>
      ([v.takeProfit, v.stopLoss] as const).every(
        (l) =>
          !l ||
          'remove' in l ||
          l.execution !== 'limit' ||
          l.price !== undefined,
      ),
    { message: 'price required for limit execution' },
  );
export type AmendPerpOrderTpslRequest = z.infer<
  typeof amendPerpOrderTpslRequest
>;

/**
 * Plan order request. Trigger direction is **not sent to the exchange**: OKX /
 * Bitget both infer it from where the trigger price sits relative to the
 * current price at placement (above current = triggers upward). Quantity in
 * base, same basis as perpOrderRequest.
 */
export const perpPlanOrderRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    side: z.enum(['buy', 'sell']),
    quantity: positiveDecimal,
    triggerPrice: positiveDecimal,
    triggerSource: perpPlanTriggerSource,
    /**
     * The direction the user chose (#1154: the chart's Buy Stop / Sell Stop
     * picks it by where the click sits). Not forwarded to the exchange — the
     * api compares it with the direction inferred from the current price and
     * rejects `trigger_price_crossed` on a mismatch: between the click and
     * the request the price may already have crossed the trigger, and the
     * exchange would then rest a Buy Stop as "buy when it falls to X".
     * Optional: the order panel's plan tab keeps the inference (the user
     * typed the price looking at the current one), and old cached bundles
     * don't send it.
     */
    triggerDirection: z.enum(['risesTo', 'fallsTo']).optional(),
    /** Execution mode after trigger; limit requires price */
    execution: z.enum(['market', 'limit']),
    price: positiveDecimal.optional(),
    marginMode: perpMarginMode,
    /**
     * Same as the main order: set leverage first on creation, reject on
     * failure (fills at the setting in effect when triggered)
     */
    leverage: perpLeverage.optional(),
    reduceOnly: z.boolean().optional(),
    /**
     * TP/SL strategy: placed with the child order after trigger and fill
     * (capability-gated; Bitget rejects)
     */
    templateId: z.uuid().optional(),
    /**
     * Order time-to-live (minutes), same meaning as perpOrderRequest's: what
     * is still unfilled at `ledger created_at + ttl` is canceled — the plan
     * order itself while untriggered, or the limit child it left resting.
     * Omitted = no TTL. Neither exchange takes an expiry on plan orders, so
     * the api cancels on a timer (lib/perp-plan-ttl.ts).
     */
    ttlMinutes: z
      .number()
      .int()
      .positive()
      .max(PERP_MAX_TTL_MINUTES)
      .optional(),
    /**
     * The trade reason written with the order (#1981). Not an order
     * parameter: the api takes it off before placing and stores it once the
     * order is accepted; the ack's `noteSaved` says whether that worked
     */
    ...tradeNoteOrderField,
  })
  .refine((v) => v.execution !== 'limit' || v.price !== undefined, {
    message: 'price required for limit execution',
  })
  /**
   * Same as perpOrderRequest: a reduce-only side expresses the close
   * direction, so strategy conversion would be entirely inverted
   */
  .refine((v) => !(v.reduceOnly && v.templateId !== undefined), {
    message: 'reduceOnly plan orders cannot carry a tpsl template',
    path: ['templateId'],
  })
  /**
   * A reduce-only plan order is protection (a stop / take-profit): expiring
   * it would silently leave the position naked
   */
  .refine((v) => !(v.reduceOnly && v.ttlMinutes !== undefined), {
    message: 'reduceOnly plan orders cannot carry a ttl',
    path: ['ttlMinutes'],
  });
export type PerpPlanOrderRequest = z.infer<typeof perpPlanOrderRequest>;

/**
 * TP/SL placed with a plan order (from a template) — **one shape shared by
 * the place ack and panel rows**.
 *
 * The two used to have their own: the ack had `{templateId, templateVersion,
 * attached}`, while panel rows had only the two scalars
 * `tpTriggerPrice`/`slTriggerPrice` read back from the exchange. Once
 * platform takeover went live, "which carrier does this protection live on"
 * had to be answered identically in both places; extracting one schema
 * gives it a single definition.
 */
export const perpPlanAttachedTpsl = z.object({
  /**
   * The template the legs were converted from. **Absent** when the legs
   * weren't placed from a template: platform legs added to a plan order after
   * the fact by the in-flight protection set (#1666 — Bitget plan orders take
   * no exchange tpsl, so a TP / SL added on the chart is platform legs only),
   * and the read side's live-leg overlay that has no template to name
   */
  templateId: z.uuid().optional(),
  templateVersion: z.number().int().optional(),
  /**
   * The **carrier** of this protection:
   * - `native`   exchange-native attached order (OKX plan order
   *              `attachAlgoOrds`) — trigger and execution both happen on the
   *              exchange side, with no platform-side window;
   * - `platform` Hoko platform legs (engine conditional orders) — activated
   *              after the plan order triggers on the exchange and produces
   *              its first fill, taking effect with roughly one sync cycle of
   *              delay.
   *
   * **Omitted is treated as `native`**: historical acks and ledger rows from
   * before this column lack this dimension, and back then plan-order
   * attachments could only be native. The decision is given solely by
   * `perpTpslCarrier`; don't re-derive it on the read side from
   * `attached[].carrier` (leg-level carrier is for display; a set of rules has
   * exactly one carrier as a whole, see the carrier-exclusivity invariant).
   */
  carrier: z.enum(['native', 'platform']).optional(),
  attached: z.array(perpTpslLeg),
});
export type PerpPlanAttachedTpsl = z.infer<typeof perpPlanAttachedTpsl>;

/**
 * In-flight plan orders (read live from the exchange; separate from the
 * opening order list — different state machine)
 */
export const perpPlanOrder = z.object({
  /** Exchange-side trigger order id (OKX algoId / Bitget strategy orderId) */
  planOrderId: z.string(),
  clientOrderId: z.string().optional(),
  exchange: exchangeId,
  symbol: perpSymbol,
  /**
   * Side / reduce-only: **may be omitted**. Bitget's in-flight plan order
   * endpoint doesn't return these two fields, and when the order isn't in the
   * local ledger either (placed from another client) we leave them empty
   * truthfully — inventing a "买入·开仓" (Buy · Open), users would decide
   * whether to cancel based on a wrong direction.
   */
  side: z.enum(['buy', 'sell']).optional(),
  quantity: decimal,
  triggerPrice: decimal,
  triggerSource: perpPlanTriggerSource,
  execution: z.enum(['market', 'limit']),
  price: decimal.optional(),
  reduceOnly: z.boolean().optional(),
  /**
   * Margin mode and leverage **declared** at placement time.
   *
   * **Not read back from the exchange** — neither exchange's in-flight plan
   * order endpoint returns them: OKX open-algo rows don't return tdMode,
   * Bitget strategy-order rows don't even have the field, and the adapter's
   * `ConditionalOrder` has no notion of "leverage" at all. The only
   * trustworthy source is the ack / intent snapshot frozen in the idempotency
   * ledger at placement (see `PlanLedgerEntry` in api/lib/perp-plan.ts).
   *
   * `leverage` being omitted on its own is normal, not an anomaly: it's
   * optional in the request (omitted = keep the exchange's existing setting),
   * and the position attach-SL chain doesn't declare a multiple either. **Show
   * only the mode then**; never patch in a multiple from elsewhere — a stitched
   * "逐仓 20x" (Isolated 20x) has a source for each half but doesn't exist as a
   * whole (same basis as web's `orderLeverageBadge`).
   *
   * Both omitted = the ledger has neither an ack nor an intent snapshot
   * (ack_unknown rows from before 0023), and the panel omits the whole section.
   */
  marginMode: perpMarginMode.optional(),
  leverage: z.number().optional(),
  /**
   * Trigger prices of attached TP/SL (only when attached). **Read back from
   * the exchange's in-flight list**, not the local ledger — a different basis
   * from the tpsl on "当前委托" (Open orders) rows: there the main order hasn't
   * filled, the attached orders don't yet exist as independent objects on the
   * exchange, and only the locally frozen declaration can be shown.
   */
  tpTriggerPrice: decimal.optional(),
  slTriggerPrice: decimal.optional(),
  /**
   * Legs declared at placement but **not readable** in the exchange's
   * in-flight list — silently dropped; this direction is unprotected right
   * now.
   *
   * This is read-back verification on the plan-order side (see
   * toPerpPlanOrder in api/lib/perp-plan.ts), two implementations of the same
   * thing as the main order's `perpTpslLeg.registered`: the main order can
   * only be read back once after placing (the list reads the local ledger),
   * while the plan-order list is re-read from the exchange every round anyway,
   * so this verification is **continuous**.
   *
   * Omitted = nothing missing **or** undeterminable (no ack in the ledger,
   * e.g. ack_unknown rows from a placement timeout). Same basis as
   * registered: unknown doesn't alarm.
   */
  tpslMissing: z.array(z.enum(['takeProfit', 'stopLoss'])).optional(),
  /**
   * The exchange marked this in-flight order as paused (OKX algo
   * `state='pause'`). The panel must flag it explicitly — shown among normal
   * in-flight orders, users would think the protection is still in effect.
   */
  paused: z.boolean().optional(),
  createdTs: z.number().optional(),
  /**
   * OCO group id of one "position attach TP/SL" action (ledger `oco_group_id`,
   * see api/lib/perp-position-tpsl.ts). The attach chain places one reduceOnly
   * plan order per leg, so TP and SL are **two** exchange-side orders, and only
   * this id can tell they were placed together — the panel's "止盈止损" (TP/SL)
   * tab merges the two into one row by it.
   *
   * Comes only from the local ledger: orders from other clients don't have
   * it; after one leg is canceled in-product the server ungroups them and the
   * sibling's value is cleared (from then on it's an independent order).
   * Omitted = a standalone order.
   */
  ocoGroupId: z.string().optional(),
  /**
   * Trigger direction inferred at placement (`triggerDirection` in the
   * ledger's intent snapshot). The exchange's in-flight list doesn't return
   * this dimension (the adapter's direction is just a placeholder based on
   * side); only it can tell whether a reduce-only order is a TP (long rises
   * to / short falls to) or an SL. Omitted on old rows.
   */
  triggerDirection: z.enum(['risesTo', 'fallsTo']).optional(),
  /**
   * Attached TP/SL frozen in the local ledger (template + per-leg placement +
   * carrier).
   *
   * Division of labor with `tpTriggerPrice`/`slTriggerPrice` above: those two
   * are **read back from the exchange's in-flight list** (the only trustworthy
   * reading of current state for the native carrier, and read-back
   * verification builds on them); this one is the local declared/execution
   * spec, and **the platform carrier has only this** — platform legs don't
   * rest on the exchange at all, so nothing can be read there. They coexist
   * without conflict: the native carrier has both and the panel trusts the
   * exchange reading; the platform carrier has only this one.
   *
   * Omitted = this plan order carried no template, or the ledger has no frozen
   * snapshot (old rows).
   */
  tpsl: perpPlanAttachedTpsl.optional(),
  /**
   * Order time-to-live (minutes) and the moment it runs out, both from the
   * local ledger. `expiresTs` is sent rather than derived from `createdTs`:
   * that one is the exchange's clock, while the expiry scan counts from the
   * ledger row. Both omitted = no TTL.
   */
  ttlMinutes: z.number().int().positive().optional(),
  expiresTs: z.number().optional(),
});
export type PerpPlanOrder = z.infer<typeof perpPlanOrder>;

export const perpPlanOrderResult = z.object({
  planOrderId: z.string(),
  clientOrderId: z.string(),
  exchange: exchangeId,
  symbol: perpSymbol,
  side: z.enum(['buy', 'sell']),
  quantity: decimal,
  triggerPrice: decimal,
  triggerSource: perpPlanTriggerSource,
  execution: z.enum(['market', 'limit']),
  price: decimal.optional(),
  reduceOnly: z.boolean(),
  marginMode: perpMarginMode,
  leverage: z.number().optional(),
  simulated: z.boolean(),
  /**
   * TP/SL placed with the triggered child order (from a template); omitted
   * without template
   */
  tpsl: perpPlanAttachedTpsl.optional(),
});
export type PerpPlanOrderResult = z.infer<typeof perpPlanOrderResult>;

// ---------- Standalone trailing orders ----------
// (Trail Stop / Trail Stop Limit, platform-side conditional orders)

/**
 * Callback size: percentage (0 < pct < 100; a ≥100% retracement line is ≤0
 * and never triggers, so the schema rejects it) or an absolute price
 * distance ("offset 1.00 = 1 dollar").
 */
export const perpTrailCallback = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('pct'),
    value: positiveDecimal.refine((v) => isValidCallbackPct(Number(v)), {
      message: CALLBACK_PCT_MESSAGE,
    }),
  }),
  z.object({ type: z.literal('abs'), value: positiveDecimal }),
]);
export type PerpTrailCallback = z.infer<typeof perpTrailCallback>;

/**
 * Standalone trailing order: places a **template-free** trailing close leg on
 * an existing position (reduceOnly, executed by engine as a platform-side
 * conditional order). execution=market is Trail Stop, =limit is Trail Stop
 * Limit (post-trigger limit = trigger price ± offset, closed out by a
 * 30-minute TTL). v1 is close direction only; open-direction trail (buying
 * the dip) is deferred (plan §7 decision 5).
 */
export const perpTrailOrderRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    /**
     * Whether this leg is a **TP or an SL** — a pure label; doesn't change
     * behavior.
     *
     * Defaulting to `'sl'` has two reasons: before this field existed it was a
     * hardcoded `'sl'`, and without a default existing callers and placed legs
     * would change basis together; and this endpoint's original entry was the
     * "跟踪止损" (Trailing stop) form, so reading a standalone trailing order
     * without a type as SL is its original semantics.
     *
     * Changing this value **activates no new logic**: both places in engine
     * that branch on kind (`shouldCheckStagedTpSpent` and the staged-TP reap
     * recheck) require a non-null `row.groupId`, and standalone trailing
     * orders always have groupId null. Trigger/activation direction is decided
     * by position side, independent of kind. It only affects labels: panel
     * display, notification titles (notify-events' KIND_LABEL), and
     * `leg: takeProfit|stopLoss` attribution.
     *
     * ⚠️ Premise: after filling `'tp'` here, "移动止盈" (trailing TP) and
     * "移动止损" (trailing SL) **still behave exactly the same**. In this system
     * a trailing leg's activation price is always on the favorable side (see
     * the trailing comment in tpsl-template.ts and `trailingSpec`'s
     * `favorUp = side === 'buy'`, both independent of kind). What this fixes is
     * the factual error "the user said TP, the system recorded SL", not the
     * activation semantics.
     */
    kind: z.enum(['tp', 'sl']).optional(),
    /**
     * Identifies which side to protect in hedge mode; may be omitted in net
     * mode
     */
    positionSide: z.enum(['long', 'short']).optional(),
    /**
     * The same contract and side can hold both cross and isolated positions;
     * required when both exist
     */
    marginMode: perpMarginMode.optional(),
    /**
     * Protected quantity (in base); omitted = whole-position snapshot at
     * placement
     */
    quantity: positiveDecimal.optional(),
    /**
     * Link price source (v1: last price/mark price; book-source family in v2)
     */
    triggerSource: perpTriggerSource,
    /**
     * Activation price; omitted = activates on placement (at the current price,
     * matching IB behavior)
     */
    activationPrice: positiveDecimal.optional(),
    /**
     * Hard stop line (#225): a fixed SL guarded both before and after
     * activation, below the current price for longs and above for shorts;
     * omitted = none (original behavior: nothing guarded before activation).
     * See conditionalTrailing.hardStopPrice.
     */
    hardStopPrice: positiveDecimal.optional(),
    callback: perpTrailCallback,
    execution: z.enum(['market', 'limit']),
    /**
     * Post-trigger limit offset (execution=limit; % or absolute, pick one;
     * both omitted = place at the trigger price)
     */
    limitOffsetPct: decimal.optional(),
    limitOffsetAbs: positiveDecimal.optional(),
  })
  .superRefine((v, ctx) => {
    if (
      v.execution !== 'limit' &&
      (v.limitOffsetPct !== undefined || v.limitOffsetAbs !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['limitOffsetPct'],
        message: '限价偏移只在触发后限价执行时有意义',
      });
    }
    if (v.limitOffsetPct !== undefined && v.limitOffsetAbs !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['limitOffsetAbs'],
        message: '限价偏移在百分比与绝对值中二选一',
      });
    }
    if (
      v.limitOffsetPct !== undefined &&
      !isValidLimitOffset(v.limitOffsetPct)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['limitOffsetPct'],
        message: '限价偏移需大于 -100% 且不超过 100%',
      });
    }
  });
export type PerpTrailOrderRequest = z.infer<typeof perpTrailOrderRequest>;

export const perpTrailOrderResult = z.object({
  /** Platform-side conditional-order row id (for panel cancel/amend) */
  conditionalId: z.uuid(),
  exchange: exchangeId,
  symbol: perpSymbol,
  positionSide: z.enum(['long', 'short']),
  quantity: decimal,
  activationPrice: decimal,
  /**
   * Activates on placement — **the activation condition is already met at the
   * moment of placing**.
   *
   * Both cases count, and the server can't tell them apart (numerically the
   * same thing): no activation price given (current price used), and a price
   * already crossed (long at current 2394, activation entered as 2203). The
   * latter used to return `false` while engine activated it on the spot in its
   * first round anyway — the ack said "will wait for 2203", but it didn't.
   */
  immediateActivation: z.boolean(),
  /** Persisted hard stop line (already on the tick grid); omitted if not set */
  hardStopPrice: decimal.optional(),
  triggerSource: perpTriggerSource,
  callback: perpTrailCallback,
  execution: z.enum(['market', 'limit']),
  simulated: z.boolean(),
});
export type PerpTrailOrderResult = z.infer<typeof perpTrailOrderResult>;

/**
 * Cancel a plan order: identified by exchange-side trigger order id
 * (naturally held by the list)
 */
export const cancelPerpPlanOrderRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  planOrderId: z.string().min(1).max(64),
});
export type CancelPerpPlanOrderRequest = z.infer<
  typeof cancelPerpPlanOrderRequest
>;

/**
 * Plan order amend request.
 *
 * **Trigger direction is still not sent** (same as placing): the exchange
 * re-infers it from where the new trigger price sits relative to the current
 * price at that time; the server only aligns to the tick grid toward the
 * same side.
 *
 * Only "values to change" are given; unchanged fields are backfilled by the
 * server from the local snapshot and sent as a whole — Bitget's
 * modify-strategy-order rewrites by the fields sent and `qty` is even
 * required, so making the frontend assemble a full state would leak exchange
 * quirks into the UI.
 */
export const amendPerpPlanOrderRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    planOrderId: z.string().min(1).max(64),
    triggerPrice: positiveDecimal.optional(),
    /** Order price after trigger; only meaningful for limit-execution orders */
    price: positiveDecimal.optional(),
    quantity: positiveDecimal.optional(),
    /**
     * **Change** the post-trigger execution mode to this; omitted = unchanged.
     *
     * Switching to `limit` requires `price` as well: a market order has no
     * order price to inherit, and the server can't make one up (a made-up price
     * is the truly dangerous part — it becomes an exit price the user never
     * saw). Switching to `market` must not carry `price`: that field is hidden
     * in the market state, so submitting with it means a stale value in the
     * draft, and silently dropping it is harder to debug than silently taking
     * it.
     */
    execution: z.enum(['market', 'limit']).optional(),
    /**
     * Change the trigger price type; omitted = unchanged. Both exchanges
     * support all three sources (Bitget's docs listing only market/mark are
     * incomplete; see the adapter's `bitgetTriggerBy` comment and two demo
     * trading runs). Switching source **doesn't require changing the price**:
     * three lines on the same underlying; what changes is "which price judges".
     */
    triggerSource: perpPlanTriggerSource.optional(),
  })
  .refine(
    (v) =>
      v.triggerPrice !== undefined ||
      v.price !== undefined ||
      v.quantity !== undefined ||
      v.execution !== undefined ||
      v.triggerSource !== undefined,
    {
      message:
        'triggerPrice, price, quantity, execution or triggerSource required',
    },
  )
  .refine((v) => !(v.execution === 'limit' && v.price === undefined), {
    message: 'price required when switching execution to limit',
  })
  .refine((v) => !(v.execution === 'market' && v.price !== undefined), {
    message: 'price not applicable when switching execution to market',
  });
export type AmendPerpPlanOrderRequest = z.infer<
  typeof amendPerpPlanOrderRequest
>;

/**
 * Amend the trigger prices of the TP/SL **attached** to an in-flight plan
 * order.
 *
 * Not the same set of fields as the one above: that one is this order's own
 * trigger price / post-trigger order price / quantity; this one is the two
 * protection legs placed only after it triggers and fills (OKX
 * `amend-algos`' `attachAlgoOrds`). Two endpoints instead of adding fields to
 * the one above, for the same reason as `amendPerpPositionTpslRequest`: one
 * request changes one thing, so the ack's rejection reason matches up.
 *
 * **Can change and add, but not remove**: naming a leg this order doesn't
 * currently have = add (OKX accepts it as measured; step (f) of
 * `scripts/probe-okx-amend-algos-attach.ts`, 2026-09-13). Removing a leg is
 * still not done — OKX deletes on `0`, but a failed delete and "that leg
 * never existed" can't be told apart in the ack (see the adapter's handling
 * of 51000/51527); to drop a leg, cancel and re-place.
 *
 * Trigger prices only. Existing legs: trigger source and execution mode
 * (market/limit and its order price) are sent back by the server exactly as
 * the exchange's current values; users can't change them on this form. Added
 * legs: trigger source follows the order's other leg, or the plan order's own
 * trigger source when there isn't one; execution is always **market** — a
 * protection leg's first priority is to fill, and a limit leg would need to
 * ask the user for an order price, which this form doesn't.
 */
export const amendPerpPlanOrderTpslRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    planOrderId: z.string().min(1).max(64),
    takeProfitTriggerPrice: positiveDecimal.optional(),
    stopLossTriggerPrice: positiveDecimal.optional(),
  })
  .refine(
    (v) =>
      v.takeProfitTriggerPrice !== undefined ||
      v.stopLossTriggerPrice !== undefined,
    { message: 'takeProfitTriggerPrice or stopLossTriggerPrice required' },
  );
export type AmendPerpPlanOrderTpslRequest = z.infer<
  typeof amendPerpPlanOrderTpslRequest
>;

/**
 * Amend request for a position-level protection leg (amends the tp/sl order
 * resting on the exchange right now).
 *
 * Per **order** rather than per leg: OKX oco and Bitget tpsl rows are each
 * one order with two legs (so `PositionTpslLeg.orderId` is identical on both
 * legs), and the exchange only offers "amend this order". The frontend sends
 * both legs' target prices together.
 *
 * Takes trigger price / execution mode / post-trigger order price: adding a
 * leg that wasn't there is "attach" (via /perps/positions/tpsl), and removing
 * a leg means canceling the whole order; neither is here.
 *
 * The trigger **price source** also has an entry (`takeProfitTriggerSource` /
 * `stopLossTriggerSource` below); both exchanges' native amend accepts a
 * source switch, with no need to cancel and re-place.
 */
export const amendPerpPositionTpslRequest = z
  .object({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    /**
     * Exchange-side protection order id (shared by both legs; taken from the
     * position row's tpsl[].orderId)
     */
    orderId: z.string().min(1).max(64),
    takeProfitTriggerPrice: positiveDecimal.optional(),
    stopLossTriggerPrice: positiveDecimal.optional(),
    /**
     * **Change** this leg's post-trigger execution mode to this; omitted =
     * unchanged. Same constraints as the plan-order one: switching to `limit`
     * requires an order price, switching to `market` must not carry one.
     */
    takeProfitExecution: z.enum(['market', 'limit']).optional(),
    stopLossExecution: z.enum(['market', 'limit']).optional(),
    /**
     * This leg's post-trigger order price (only meaningful for limit execution)
     */
    takeProfitOrderPrice: positiveDecimal.optional(),
    stopLossOrderPrice: positiveDecimal.optional(),
    /**
     * Change this leg's trigger price type; omitted = unchanged. Same reasoning
     * as the plan-order one
     */
    takeProfitTriggerSource: perpPlanTriggerSource.optional(),
    stopLossTriggerSource: perpPlanTriggerSource.optional(),
  })
  .refine(
    (v) =>
      v.takeProfitTriggerPrice !== undefined ||
      v.stopLossTriggerPrice !== undefined ||
      v.takeProfitExecution !== undefined ||
      v.stopLossExecution !== undefined ||
      v.takeProfitOrderPrice !== undefined ||
      v.stopLossOrderPrice !== undefined ||
      v.takeProfitTriggerSource !== undefined ||
      v.stopLossTriggerSource !== undefined,
    { message: 'at least one take-profit or stop-loss field required' },
  )
  .refine(
    (v) =>
      !(
        v.takeProfitExecution === 'limit' &&
        v.takeProfitOrderPrice === undefined
      ) &&
      !(v.stopLossExecution === 'limit' && v.stopLossOrderPrice === undefined),
    { message: 'order price required when switching execution to limit' },
  )
  .refine(
    (v) =>
      !(
        v.takeProfitExecution === 'market' &&
        v.takeProfitOrderPrice !== undefined
      ) &&
      !(v.stopLossExecution === 'market' && v.stopLossOrderPrice !== undefined),
    { message: 'order price not applicable when switching to market' },
  );
export type AmendPerpPositionTpslRequest = z.infer<
  typeof amendPerpPositionTpslRequest
>;

/**
 * Cancel **one** position-level protection order resting on the exchange
 * right now.
 *
 * The unit is "one order" rather than "one leg", as dictated by the exchange:
 * OKX oco and Bitget preset-style tpsl rows are each one order with two legs,
 * and canceling cancels the whole thing (see positionTpslLeg.orderId). So the
 * ack must truthfully report **the legs that went with it** — the user
 * clicked "cancel this TP" and the SL vanished too; the ack must say so,
 * rather than leaving them to find out on the next refresh.
 */
export const cancelPerpPositionTpslRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  /**
   * Exchange-side protection order id (taken from the position row's
   * tpsl[].orderId)
   */
  orderId: z.string().min(1).max(64),
});
export type CancelPerpPositionTpslRequest = z.infer<
  typeof cancelPerpPositionTpslRequest
>;

/**
 * Cancel **all protection on this side** of a position (all three carriers
 * together).
 *
 * ## Why batch instead of letting the frontend cancel one by one
 * Attaching is done per lot: one market open that ate 10 book levels is 10
 * lots, and a single-stage TP + SL strategy places 20 reduce-only orders at
 * once; a staged template (3 TP stages + 1 SL stage) is 40. Canceling one by
 * one, the first 20 succeed and from the 21st on hit
 * `/perps/plan-orders/cancel`'s 60s/20 rate limit (measured on OKX demo
 * trading 2026-09-12: 21–23 got 429, finishing took 30s more), and in the
 * meantime the position's protection is **half canceled**. One request = one
 * rate-limit count.
 *
 * ## Scope must be narrowed to (account, contract, side)
 * Never make it "cancel all of the account's in-flight orders" — cleanup
 * scripts of that kind have mistakenly canceled orders users placed in the
 * exchange app themselves. The server enumerates by these three dimensions
 * itself (same read source as the position row's "protection placed" list)
 * and doesn't accept an id list from the frontend: the frontend's list may be
 * stale, and stale ids that can't be canceled are just noise, while stale
 * **omissions** are the real problem (the user thinks it's cleared, but one
 * is still resting).
 */
export const cancelAllPerpPositionTpslRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  /**
   * Which side's position. Required in hedge mode; when omitted the server
   * claims the only side in the contract's snapshot, and if it can't, returns
   * `position_side_required` (same basis as attach and close).
   */
  positionSide: z.enum(['long', 'short']).optional(),
  /**
   * Used to filter platform-side legs by margin mode (when cross/isolated
   * coexist on the same side, cancel only this side's legs). Omitted = all
   * platform legs on this side; see platformTpslKey in perp-activity.
   */
  marginMode: perpMarginMode.optional(),
});
export type CancelAllPerpPositionTpslRequest = z.infer<
  typeof cancelAllPerpPositionTpslRequest
>;

/**
 * **Per-item** result of the batch cancel. A single total isn't enough: one
 * item might get hit by the market and trigger midway, returning `order_gone`
 * (not a fault, and no longer cancelable), while another in the same batch
 * may genuinely have failed because upstream was unavailable — the user
 * needs to do nothing for the former but must click again for the latter.
 */
export const perpPositionTpslCancelItem = z.object({
  /**
   * The three carriers differ in cancel path and failure modes, so each item
   * is labeled (same carrier labels as the list)
   */
  carrier: z.enum(['exchange', 'plan', 'platform']),
  /**
   * Exchange protection order id / plan order id / platform conditional order
   * id (same source as the ids on the list rows)
   */
  id: z.string(),
  ok: z.boolean(),
  /**
   * Rejection code (order_gone / cancel_not_supported / lock_lost / upstream
   * text…)
   */
  error: z.string().optional(),
  /**
   * Legs this cancel actually took with it (exchange carrier: one oco order
   * carries two legs, and the whole order is canceled). The ack must report
   * them truthfully, for the same reason as single cancel.
   */
  canceledLegs: z.array(z.enum(['takeProfit', 'stopLoss'])).optional(),
});
export type PerpPositionTpslCancelItem = z.infer<
  typeof perpPositionTpslCancelItem
>;

export const perpPositionTpslCancelAllResult = z.object({
  ok: z.literal(true),
  items: z.array(perpPositionTpslCancelItem),
  /**
   * Some legs remain unprocessed (hit the per-call cap or time budget; see
   * api's CANCEL_ALL_MAX_LEGS). Truncation is **not silent**: the UI must say
   * "还剩 N 条，请再点一次" (N left, click again), otherwise users see an
   * all-green ack and think it's cleared while the position still has some
   * protection resting.
   */
  truncated: z.boolean().optional(),
});
export type PerpPositionTpslCancelAllResult = z.infer<
  typeof perpPositionTpslCancelAllResult
>;

/**
 * Whether the position-level protection orders generated with the main order
 * **can be canceled** (measured on both exchanges' demo trading 2026-09-09; see
 * api/scripts/diag-okx-cancel-attached-algo.ts and
 * diag-order-attach-amend.ts).
 *
 * - `bitget: true` — cancel-strategy-order is accepted normally, both legs go
 *   together, and a repeat cancel returns order_gone (smoke test 10/10).
 * - `okx: true` — **the way to cancel is not cancel-algos but amending the
 *   trigger price to `0`** (OKX amend docs: `newTpTriggerPx`/`newSlTriggerPx`
 *   of 0 deletes that leg). Verified on both in-flight orders and post-fill
 *   oco orders, and it can delete just one leg.
 *
 *   This flag used to be `false`, based on the 2026-09-04 round where
 *   cancel-algos always returned `51412 Cancellation request timed out`.
 *   Rerun on 2026-09-09, cancel-algos succeeded both times and pass-0 deletion
 *   also succeeded — 51412 was an environment timeout then, not "this kind of
 *   order can't be canceled". Back then setting the trigger price to an
 *   **empty string** was also tried and returned 51000 parameter error: an
 *   empty string isn't delete semantics, `0` is, so that attempt tested a
 *   different thing. The documented 0 is authoritative; implementation in the
 *   adapter's `cancelPositionTpsl`.
 *
 * Why this fact lives in schemas rather than the adapter's capabilities: the
 * frontend uses it to decide whether the "撤销" (Cancel) button appears, and
 * web only depends on @hoko/schemas. Two copies inevitably drift, and drift
 * shows up as "the button always fails" or "it can be canceled but is greyed
 * out" — the latter was exactly this flag's state from 2026-09-04 to
 * 2026-09-09.
 *
 * Omitted (unlisted exchanges) is treated as **false**: when unsure, don't
 * offer a button that is bound to fail.
 */
const ATTACHED_TPSL_CANCELABLE: Partial<Record<string, boolean>> = {
  bitget: true,
  okx: true,
};

export function canCancelAttachedPositionTpsl(exchange: string): boolean {
  return ATTACHED_TPSL_CANCELABLE[exchange] === true;
}

/**
 * Whether this exchange's **plan orders** can carry, and amend, attached
 * TP/SL.
 *
 * Lives in schemas rather than only in the adapter's capabilities, for
 * exactly the same reason as the flag above: the frontend uses it to decide
 * whether the pencil appears on the "止盈/止损触发价" (TP/SL trigger price)
 * column, and web only depends on @hoko/schemas. Two copies inevitably drift.
 *
 * - `okx`: true — `amend-algos`' `attachAlgoOrds`; measured on demo trading
 *   2026-09-13: accepts both change and add, and sending only one leg keeps
 *   the other as is.
 * - `bitget`: false. **Official reply (2026-09-13): UTA plan orders don't
 *   support tpsl parameters yet; the feature is in the backlog, unscheduled.**
 *   The measured behavior is the worst kind — carrying presets always returns
 *   `00000` success while read-back is always empty (details in that
 *   exchange's capabilities). Offering it a pencil = the user edits and sees
 *   success while nothing happened on the exchange side.
 *
 * Omitted (unlisted exchanges) is treated as false: when unsure, don't offer
 * an entry that is bound to lie.
 */
const PLAN_ATTACHED_TPSL_AMENDABLE: Partial<Record<string, boolean>> = {
  okx: true,
};

export function canAmendPlanAttachedTpsl(exchange: string): boolean {
  return PLAN_ATTACHED_TPSL_AMENDABLE[exchange] === true;
}

/**
 * A leg of an edited protection set, as the carrier decision reads it — the
 * structural subset of `PerpProtectionLeg` (`kind` + `origin`). Spelled out
 * here instead of imported because perp-protection-set.ts imports this file.
 */
export interface PerpTpslCarrierSetLeg {
  kind: 'fixed' | 'trailing';
  origin:
    | { type: 'new' }
    | { type: 'existing'; carrier: 'exchange' | 'plan' | 'platform' };
}

/**
 * **Which carrier** a set of perp TP/SL protection lands on — exchange-native
 * (order `attachAlgoOrds` / plan-order attachment / per-lot reduce-only plan
 * orders) or Hoko platform legs (engine conditional orders). The single
 * decision for every path, frontend and server (#1477): order-attached
 * (api `perp-order.ts`), plan-order-attached (`perp-plan.ts`), attach to a
 * position (`perp-position-tpsl.ts`), the protection set editor
 * (`perpProtectionTargetCarrier` is a thin wrapper over this), and the web
 * previews that tell users which carrier they'll get.
 *
 * Why one function: this used to be answered in four places that drifted.
 * api's `perpTemplateNeedsPlatform` ignored `breakevenAfterTp` while the plan
 * order's `perpPlanTpslCarrier` counted it, so a legacy single-leg template
 * "breakeven + single-stage TP" was **rejected** for a normal order
 * (`breakeven_requires_platform`) yet **landed on platform legs** for a plan
 * order. On the web side drift shows up as the user seeing a "交易所原生"
 * (Exchange native) badge while protection actually rests on the platform
 * side (or vice versa), with the amend pencil opening the other carrier's
 * dialog and having no effect.
 *
 * The rule the user signed off on, in one sentence: **native whenever the
 * context can carry it** (OKX single-stage TP/SL keeps going through
 * `attachAlgoOrds`); **what native can't do — breakeven (the SL must be
 * rewritten after the first TP fills), staged, trailing, a trailing tail —
 * lands on Hoko platform legs**; **when the context can't carry native
 * protection at all, platform legs** (e.g. Bitget plan orders don't accept
 * tpsl on the exchange side, `caps.conditional.attachedTpSl=false`, official
 * reply 2026-09-13). Going platform is strictly better than rejecting: the
 * platform is a capability superset.
 *
 * **Carrier-exclusivity invariant**: the answer is for the **whole set** —
 * when `platform` is returned every leg (single-stage ones in the same
 * template included) goes platform-side, never mixed with native attached
 * orders. "Native SL + platform TP" would need cross-carrier OCO coordination
 * (after a TP tier fills the native SL size is stale; an SL trigger must in
 * turn cancel platform legs), exactly where doubled closes get stacked
 * (internal plan "Perp Staged & Trailing Tpsl Plan" §2). For the same reason
 * a protection set with a **kept platform leg** stays platform (**only
 * native → platform**): migrating back has only risk and no benefit, and new
 * native legs next to it would mix carriers (hard-rejected by the gate).
 *
 * @param input.nativeAvailable whether **this context** can carry
 *   exchange-native protection: order-attached = the adapter's
 *   `caps.orders.attachedTpSl.perp`; plan orders = `caps.conditional
 *   .attachedTpSl` (web: `canAmendPlanAttachedTpsl(exchange)`, both answer
 *   the same on the plan-order dimension); position attach / protection set =
 *   the account can place reduce-only plan orders
 *   (`planReduceOnlySupported() !== false`, #718 — callers that only probe
 *   when needed decide once with `true`, probe, then decide again). For a
 *   protection set it is only consulted when the set places **new** legs:
 *   native legs kept as is shouldn't be "migrated" because of it.
 * @param input.breakeven the breakeven ratchet is on (`breakevenAfterTp` /
 *   the protection set's `breakeven`). Explicit rather than read off `rules`,
 *   so no caller can silently leave it out again.
 * @param input.shape the template's side shapes (`perpRulesShape` —
 *   api `resolvePerpTemplate`, web `perpTemplateShape`); a rule list the
 *   verdict refuses was rejected before reaching here.
 * @param input.legs the protection set's legs (kept + new), when deciding
 *   for the protection set editor.
 */
export function perpTpslCarrier(input: {
  nativeAvailable: boolean;
  breakeven: boolean;
  shape?: { tp: RulesSideShape; sl: RulesSideShape };
  legs?: readonly PerpTpslCarrierSetLeg[];
  /**
   * The position carries a live breakeven backstop that still has a job
   * (armed, or awaiting TP1; protection set only, #1539 re-review A). It is
   * platform protection the set doesn't name, so the set stays platform: a
   * native leg next to it would mix carriers, the same reason a kept
   * platform leg keeps the set platform.
   */
  backstopLive?: boolean;
}): 'native' | 'platform' {
  if (input.breakeven) return 'platform';
  if (input.backstopLive) return 'platform';
  const shape = input.shape;
  if (shape && (sideNeedsPlatform(shape.tp) || sideNeedsPlatform(shape.sl)))
    return 'platform';
  const legs = input.legs;
  if (legs?.some((l) => l.kind === 'trailing')) return 'platform';
  if (
    legs?.some(
      (l) => l.origin.type === 'existing' && l.origin.carrier === 'platform',
    )
  ) {
    return 'platform';
  }
  // The capability only matters when something is about to be placed
  // natively: a template always places; a protection set only when it has
  // new legs (with none, the server doesn't read this capability bit either)
  const placesNew = !legs || legs.some((l) => l.origin.type === 'new');
  if (!input.nativeAvailable && placesNew) return 'platform';
  return 'native';
}

/**
 * For this exchange's plan orders, **can the "—" in that panel cell be read
 * as "no protection"**.
 *
 * Not on Bitget, because two things collide:
 * ① Officially UTA strategy orders don't support tpsl parameters yet (so this
 *   platform can't place them; see above);
 * ② Yet users in the Bitget app **do set** TP/SL on plan orders and can see
 *   it (on-site check 2026-09-13: the app shows 22.2/21.9, while v3's
 *   `unfilled-strategy-orders` / `order-info` / `history-strategy-orders` /
 *   `strategy-sub-orders` all return nothing, and the v2 classic API rejects
 *   this UTA key with 40014).
 *
 * Together this means: **the blank cell only means "we can't read it", not
 * that the exchange has none.** This is exactly where the repo's iron rule —
 * "can't read ≠ doesn't exist" — must surface in the UI: without this note,
 * users seeing `—/—` think the order is naked and stack another protection
 * on it.
 */
export function planTpslUnreadable(exchange: string): boolean {
  return exchange === 'bitget';
}

/**
 * Set leverage and margin mode (a contract-level setting on the exchange,
 * separate from orders).
 *
 * Both long and short multiples are submitted together rather than in two
 * requests: two requests can leave a half-done state of "first succeeded,
 * second rejected", while the user sees one whole thing in the dialog. When
 * the two values are equal (always so under cross or net mode) the server
 * writes once.
 */
export const setPerpLeverageRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  long: perpLeverage,
  short: perpLeverage,
  marginMode: perpMarginMode,
});
export type SetPerpLeverageRequest = z.infer<typeof setPerpLeverageRequest>;

/**
 * Adjust margin (add / reduce) of an **isolated** position.
 *
 * Only isolated positions have "the position's own margin" to adjust; cross
 * margin is shared by the whole account, and exchanges don't offer this
 * operation for it (Bitget rejects outright with 40875), so the request
 * carries no marginMode — the server writes as isolated and the frontend only
 * offers the entry on isolated rows.
 *
 * `positionSide` is required: in hedge mode long and short on the same
 * contract are two positions, each with its own margin; in net mode it's sent
 * anyway (the position panel knows whether the row is long or short), and the
 * adapter decides whether to translate it into the exchange's `net` (OKX's
 * buy/sell mode doesn't accept long/short).
 *
 * `amount` is in the margin currency (USDT for USDT-margined), and must be
 * positive; "all" is converted to a concrete number by the frontend, and the
 * server doesn't accept "all" semantics — that would either mean one more
 * account query, or writing the platform's "max reducible" estimate to the
 * exchange as fact.
 */
export const perpMarginAdjustType = z.enum(['add', 'reduce']);
export type PerpMarginAdjustType = z.infer<typeof perpMarginAdjustType>;

export const adjustPerpMarginRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  positionSide: z.enum(['long', 'short']),
  type: perpMarginAdjustType,
  amount: positiveDecimal,
});
export type AdjustPerpMarginRequest = z.infer<typeof adjustPerpMarginRequest>;

/**
 * Reads back the exchange-side contract-level leverage (source of the order
 * panel's default)
 */
export const perpLeverageQuery = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  marginMode: perpMarginMode,
});
export type PerpLeverageQuery = z.infer<typeof perpLeverageQuery>;

/**
 * Current leverage on the exchange. Three cases must be distinguishable by
 * the frontend, so long/short and error are all optional:
 * - long/short present: read, and the panel uses it as the default;
 * - all omitted: upstream really didn't provide it (portfolio-margin cross,
 *   or the exchange has no readable contract-level leverage); not a fault;
 * - error present: not read this time (key invalid / upstream unavailable);
 *   the panel likewise falls back to the default, but "not read" isn't "the
 *   exchange is at default", and it can be flagged when needed.
 *
 * `perSide` = whether this account can set long and short separately under
 * this margin mode (only "isolated + hedge mode" can). When false,
 * long === short and the panel's two sliders move together.
 *
 * `reduceOnlySupported` = whether this account can place reduce-only orders
 * right now. **An account-level fact**, unrelated to the margin mode asked
 * about here; the rules differ per exchange (OKX also depends on account
 * mode, see `PerpLeverageSetting.reduceOnlySupported`), so the adapter
 * decides and it's passed through as is; the frontend doesn't assemble it. It
 * hangs on this endpoint only to ride along — the panel already reads it,
 * and it comes from the same account-config fetch as perSide; a separate
 * endpoint would fetch the same config twice. Omitted = not read (neither
 * true nor false): the panel doesn't show the checkbox then.
 */
export const perpLeverageInfo = z.object({
  long: perpLeverage.optional(),
  short: perpLeverage.optional(),
  perSide: z.boolean().optional(),
  reduceOnlySupported: z.boolean().optional(),
  /**
   * Whether reduce-only **plan orders** can be placed (#718). Separate from
   * reduceOnlySupported: under OKX net mode, regular orders can be reduce-only
   * but plan orders can't (51205). When false, the server swaps the attach's
   * native carrier for the platform carrier, and the panel's plan-order tab
   * doesn't show "只减仓" (Reduce-only). Omitted = not read / the exchange
   * doesn't distinguish.
   */
  planReduceOnlySupported: z.boolean().optional(),
  marginMode: perpMarginMode.optional(),
  error: z.string().optional(),
});
export type PerpLeverageInfo = z.infer<typeof perpLeverageInfo>;

/**
 * This account's taker fee rate on a perp (GET /perps/fee-rate, #2225): the
 * adapter's `getTakerFeeRate` (#697) handed to the web, so the TP/SL and
 * draft-SL estimates (#1044 / #1826) and the fee-inclusive risk sizing
 * (#2226) use the account's real tier instead of the default table.
 */
export const perpFeeRateQuery = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
});
export type PerpFeeRateQuery = z.infer<typeof perpFeeRateQuery>;

/**
 * `takerFeeRate`: a decimal, **positive = charged** (0.0005 = 5 bps), fee
 * kickbacks counted as 0. Absent = not read (exchange not wired up, upstream
 * error, timeout) — **never 0 in its place**: a 0 rate would understate
 * every fee estimate; the web falls back to the default table then.
 */
export const perpFeeRateInfo = z.object({
  takerFeeRate: z.number().nonnegative().optional(),
});
export type PerpFeeRateInfo = z.infer<typeof perpFeeRateInfo>;

/**
 * Ask the exchange "how much can I open at most" under given conditions (GET
 * /perps/max-open, #460).
 *
 * Leverage is per side, using the multiple **currently selected** on the
 * panel rather than the one stored on the exchange: when the user changed the
 * multiple but hasn't placed yet, the new multiple is only written at
 * placement, so a size computed from the old multiple is meaningless for this
 * order. price is sent only for limit orders (for limits on the unfavorable
 * side the exchange reserves extra floating loss).
 */
export const perpMaxOpenRequest = z.object({
  exchange: exchangeId,
  accountId: tradeAccountId,
  symbol: perpSymbol,
  marginMode: perpMarginMode,
  orderType: z.enum(['market', 'limit']),
  price: positiveDecimal.optional(),
  longLeverage: z.coerce.number().pipe(perpLeverage),
  shortLeverage: z.coerce.number().pipe(perpLeverage),
});
export type PerpMaxOpenRequest = z.infer<typeof perpMaxOpenRequest>;

/**
 * Max openable size by the exchange's definition (in base). A side omitted =
 * these conditions couldn't be queried (no such endpoint on the exchange,
 * Bitget isolated, multiple inconsistent with the exchange setting, upstream
 * jitter), and the panel falls back to a local estimate. Fail-soft
 * throughout, so there's no error field: the frontend handles "none" in
 * exactly one way.
 */
export const perpMaxOpenInfo = z.object({
  buy: z.string().optional(),
  sell: z.string().optional(),
});
export type PerpMaxOpenInfo = z.infer<typeof perpMaxOpenInfo>;

/**
 * Pure-function implementation of the open-risk estimate (those few numbers
 * on the right of the order panel), sharing one basis between frontend and
 * backend — if the panel's liquidation price and margin usage differ from the
 * server's algorithm, users bet on the numbers they see and get liquidated by
 * another set of rules.
 *
 * Simplified model (deviates from exchanges' actual risk engines, so the UI
 * always labels it "预估" (Estimate)):
 * - notional = quantity × price; margin usage = notional ÷ leverage;
 * - liquidation price = price × (1 − 1/leverage + maintenance margin rate +
 *   2 × taker fee rate) (mirrored for shorts).
 *
 * The maintenance margin rate **must be included**, not ignored as before:
 * ignoring it gives a long liquidation price lower than reality and a short
 * one higher — i.e. draws the liquidation line farther than it really is.
 * That's the **optimistic** direction: users think they still have a buffer
 * when they would already have been liquidated. Better to draw it a bit
 * closer.
 *
 * **Fees likewise, for exactly the same reason**: the opening taker fee is
 * deducted from the same balance on the spot, and liquidation charges another
 * close fee (exchanges generally reserve it in liquidation calculations); the
 * two together, 2 × feeRate of notional, eat precisely the
 * "margin − maintenance margin" loss room. Leaving them out draws the
 * liquidation line farther again — the same direction of error as ignoring
 * mmr. At low leverage the difference is negligible (0.1% of notional), but
 * the higher the leverage the thinner the loss room and the bigger the share:
 * at 125x the loss room is only 0.3%, and the two fees take a third of it.
 *
 * The default 0.5% is the common magnitude for mainstream perps' large tiers
 * (exchanges tier by position notional, higher for larger); callers that have
 * the contract's real tier should pass it explicitly.
 */
export function estimatePerpRisk(params: {
  price: number;
  quantity: number;
  leverage: number;
  side: 'buy' | 'sell';
  /** Taker fee rate (e.g. 0.0005 = 0.05%); defaults to 0.05% */
  takerFeeRate?: number;
  /** Maintenance margin rate (e.g. 0.005 = 0.5%); defaults to 0.5% */
  maintenanceMarginRate?: number;
}): {
  notional: number;
  margin: number;
  liquidationPrice: number;
  fee: number;
} | null {
  const { price, quantity, leverage, side } = params;
  if (!(price > 0) || !(quantity > 0) || !(leverage > 0)) return null;
  const notional = price * quantity;
  const margin = notional / leverage;
  const mmr = params.maintenanceMarginRate ?? DEFAULT_MAINTENANCE_MARGIN_RATE;
  const feeRate = params.takerFeeRate ?? DEFAULT_TAKER_FEE_RATE;
  // 1/leverage is margin as a share of notional; losing the
  // "margin − maintenance margin − open and close fees" portion triggers
  // liquidation. At high leverage 1/leverage may be smaller than the sum of
  // deductions (e.g. 125x: 0.008 vs 0.005 + 0.001), so clamp to 0 to avoid a
  // liquidation price on the wrong side (a long's above entry)
  const drop = Math.max(0, 1 / leverage - mmr - 2 * feeRate);
  const liquidationPrice =
    side === 'buy' ? price * (1 - drop) : price * (1 + drop);
  const fee = notional * feeRate;
  return { notional, margin, liquidationPrice, fee };
}

/**
 * Default taker fee rate (0.05%); shared by risk estimation and max openable
 * size
 */
export const DEFAULT_TAKER_FEE_RATE = 0.0005;

/**
 * Default maintenance margin rate (0.5%). Exchanges tier by position notional
 * (0.4%–0.5% for small positions, higher for large); this takes the common
 * lowest tier — it makes the liquidation estimate slightly closer rather than
 * farther, which is the safe direction.
 */
export const DEFAULT_MAINTENANCE_MARGIN_RATE = 0.005;

/**
 * Safety margin (0.5%) on max openable size beyond fees: covers price drift at
 * the moment of placing. The exchange-defined max openable size
 * (`/perps/max-open`) is multiplied by it too — that number was computed
 * seconds ago from the price and balance at the time, and by the time "开多"
 * (Open long) is pressed the price has moved some.
 */
export const PERP_MAX_QTY_SAFETY = 0.995;

/**
 * Max openable quantity (in base) derived from available margin.
 *
 * Opening a position takes not only margin but also the fee deducted right
 * away, both from the same available balance:
 *
 *     available ≥ qty × price / leverage + qty × price × feeRate
 *     qty       ≤ available / (price / leverage + price × feeRate)
 *
 * Previously a fixed "notional × 99%" buffer was used, which only suffices at
 * low leverage: the higher the leverage, the smaller margin's share while the
 * fee share stays the same, and the 1% buffer is quickly eaten by fees. At
 * 100x + 0.05% fee, the old-style "100%" actually needs about 103.95% of
 * available balance — a user clicking max is bound to be rejected with
 * INSUFFICIENT_BALANCE, for a reason that looks nonsensical.
 *
 * **Fees must be reserved for both open + close** (#460): at open the exchange
 * freezes "margin + open fee + close fee". Measured on Bitget demo trading,
 * `buyOpenCost` = notional ÷ leverage + notional × 0.1206%, exactly two
 * 0.06% fees; computing only one 0.05% fee, the shortfall as a share of
 * required funds grows with leverage (20x ≈1.4%, 100x ≈6.7%), the 0.5%
 * safety margin can't cover it, and clicking max still returns insufficient
 * margin. The default fee rate is the higher of the two exchanges' regular
 * taker tiers (Bitget 0.06%, OKX 0.05%).
 *
 * **Market orders additionally freeze at a marked-up price** (`marketOrder`):
 * a market order has no order price, so the exchange freezes margin at a
 * protection price somewhat above the last price. Measured on Bitget demo
 * trading, isolated ETHUSDT 20x: a size computed at best ask + 3.5% returned
 * 25202, + 4.5% was accepted; under the same conditions a **limit** order's
 * boundary matches "margin + two fees" exactly (resting at 2680: 78.63
 * accepted / 78.67 rejected). Hence 5% for market.
 *
 * This is only a **fallback**: the panel prefers the exchange's own max
 * openable size (`/perps/max-open`); this formula can't account for risk
 * limit tiers and only steps in when the exchange can't be asked (Bitget
 * isolated, multiple changed but not yet placed, upstream jitter).
 *
 * The result must still be floored by the caller to the contract's quantity
 * step (floorToStep) before submitting.
 */
export function maxPerpQuantity(params: {
  availableMargin: number;
  price: number;
  leverage: number;
  /**
   * Taker fee rate per trade (e.g. 0.0006 = 0.06%), reserved for both open and
   * close; defaults to 0.06%
   */
  takerFeeRate?: number;
  /**
   * Market execution (market orders, market-executed plan orders): estimate
   * at the marked-up price, see above
   */
  marketOrder?: boolean;
  /**
   * Side and mark price of a limit order: only when both are given is the
   * immediate "order price − mark price" floating loss included (see
   * perpLimitMarkGapReserve). Ignored for market execution — the fill price
   * is the market, so there's no such gap.
   */
  side?: 'buy' | 'sell';
  markPrice?: number;
}): number {
  const { availableMargin, price, leverage } = params;
  if (!(availableMargin > 0) || !(price > 0) || !(leverage > 0)) return 0;
  const px = params.marketOrder
    ? price * (1 + MARKET_ORDER_PRICE_BUFFER)
    : price;
  const feeRate = 2 * (params.takerFeeRate ?? MAX_QTY_TAKER_FEE_RATE);
  const gap =
    !params.marketOrder && params.side && params.markPrice !== undefined
      ? perpLimitMarkGapReserve({
          price,
          markPrice: params.markPrice,
          leverage,
          side: params.side,
        })
      : 0;
  const costPerUnit = px / leverage + px * feeRate + gap;
  if (!(costPerUnit > 0)) return 0;
  return (availableMargin * PERP_MAX_QTY_SAFETY) / costPerUnit;
}

/**
 * Extra per-unit "immediate floating loss" frozen for limit orders: a buy
 * above mark price or a sell below it is at a loss by mark price the moment
 * it rests, and the exchange freezes that gap together with margin. Resting
 * against the market it's 0 and unnoticeable; **at high leverage it's larger
 * than the margin itself** — at 75x a limit only 0.14% above mark price
 * makes this gap 10% of margin (user's Bitget app screenshot: WLDUSDT can
 * open long 265.41 / can open short 291.95 USDT, #840).
 *
 * The two sides are **asymmetric**, measured on demo trading 2026-10-12 (OKX
 * `max-size` at 3x and 10x, Bitget `max-open-available`'s maxBuyOpen /
 * maxSellOpen at 3x, BTCUSDT, four limits at mark ±0.5% / ±2%; both
 * exchanges behave the same):
 *
 * - Buy: frozen = P/L + max(0, P − M). At P=M×1.02 the size ratios OKX 3x
 *   0.9260 / 10x 0.8206, Bitget 3x 0.9267 match this formula exactly;
 *   computing margin as M/L gives 0.9435, which is wrong;
 * - Sell: frozen = max(P, M)/L + max(0, M − P), i.e. margin for a sell below
 *   mark is computed at **mark price**, plus the floating loss. At P=M×0.98
 *   the ratios are OKX 3x 0.9436 / 10x 0.8340, Bitget 3x 0.9444; adding only
 *   the loss without switching price (P/L + (M−P)) gives 0.9617 / 0.8489,
 *   far off. Written as P/L + (M − P)(1 + 1/L) it's the same formula.
 * - The favorable side (buy below mark, sell above mark) uses order price
 *   P/L, not mark price.
 *
 * The fee term isn't here (callers compute it from px); this only returns
 * the floating loss and the extra margin from "switching to mark price".
 * Bitget's `buyOpenCost` from the same endpoint **excludes** this gap (only
 * margin + two fees), while maxBuyOpen includes it — the app's "可开" (Can
 * open) prints cost on the former basis, which is why it's lower than the
 * available balance.
 */
export function perpLimitMarkGapReserve(params: {
  price: number;
  markPrice: number;
  leverage: number;
  side: 'buy' | 'sell';
}): number {
  const { price, markPrice, leverage, side } = params;
  if (!(price > 0) || !(markPrice > 0) || !(leverage > 0)) return 0;
  if (side === 'buy') return Math.max(0, price - markPrice);
  const loss = Math.max(0, markPrice - price);
  return loss + loss / leverage;
}

/**
 * Single taker fee rate used for the fallback max openable size: the higher
 * of the two exchanges' regular tiers (Bitget 0.06%)
 */
const MAX_QTY_TAKER_FEE_RATE = 0.0006;

/**
 * Price markup for freezing margin on market orders (Bitget measured between
 * 3.5% and 4.5%; see maxPerpQuantity)
 */
const MARKET_ORDER_PRICE_BUFFER = 0.05;

/**
 * "How much size does this cost open" — the conversion for ordering by cost
 * (when the order panel's quantity unit is "成本（USDT）" (Cost (USDT))), the
 * same formula as maxPerpQuantity above:
 *
 *     cost = qty × price / leverage + qty × price × feeRate
 *     qty  = cost / (price / leverage + price × feeRate)
 *
 * The only difference from maxPerpQuantity is **no 0.5% safety margin**: that
 * margin exists for "click max" (covering price drift at placement), while a
 * user typing 100 USDT cost wants the size for 100 USDT, and deducting 0.5%
 * for them means they never get the number they wrote. Whether the balance
 * suffices is still checked by the "exceeds available margin" validation via
 * maxPerpQuantity.
 *
 * Cost including fees must be in the formula: converting by just
 * cost/leverage/price, the user's "cost" would really be only margin, and the
 * exchange deducts a taker fee on top — exactly the gap that gets rejected
 * with INSUFFICIENT_BALANCE when "the balance is just enough".
 */
export function perpQuantityForCost(params: {
  /** Opening cost (in quote currency, fees included) */
  cost: number;
  price: number;
  leverage: number;
  /** Taker fee rate (e.g. 0.0005 = 0.05%); defaults to 0.05% */
  takerFeeRate?: number;
}): number {
  const { cost, price, leverage } = params;
  if (!(cost > 0) || !(price > 0) || !(leverage > 0)) return 0;
  const feeRate = params.takerFeeRate ?? DEFAULT_TAKER_FEE_RATE;
  const costPerUnit = price / leverage + price * feeRate;
  if (!(costPerUnit > 0)) return 0;
  return cost / costPerUnit;
}

/**
 * Inverse of the formula above: how much cost (margin + taker fee) this size
 * takes. The panel's openable size under "order by cost" and the values
 * filled by percentage buttons both go through here, sharing a source with the
 * forward conversion, so switching units back and forth never disagrees
 * because the formula was written twice.
 */
export function perpCostForQuantity(params: {
  quantity: number;
  price: number;
  leverage: number;
  takerFeeRate?: number;
}): number {
  const { quantity, price, leverage } = params;
  if (!(quantity > 0) || !(price > 0) || !(leverage > 0)) return 0;
  const feeRate = params.takerFeeRate ?? DEFAULT_TAKER_FEE_RATE;
  return quantity * (price / leverage + price * feeRate);
}

/**
 * Anchor for TP/SL conversion = **best estimate of the fill price**.
 *
 * Anchoring directly to the order price is wrong: marketable limit orders get
 * price improvement — with the price at 95, a buy limit at 100 fills
 * immediately near 95, and an SL derived from 100 (−2% → 98) lands above the
 * fill price, triggering as soon as it's placed, or the whole order is
 * rejected by the exchange for "trigger price on the wrong side".
 *
 * So limit buys take min(order price, reference) and sells take max: ordinary
 * limits resting off the book are unchanged, while marketable limits converge
 * to where they'll actually fill. Market orders use the reference directly.
 *
 * Why sells use max rather than min (the easiest thing to get backwards
 * here): price improvement for a seller is a **higher** price. With the
 * price at 100000, a sell limit at 99000 is marketable; it takes the bids at
 * the 100000 level and fills near 100000, **not** 99000 — max converges to
 * the fill region. With min, a sell resting off the book (limit 101000 /
 * price 100000, which must fill at 101000) would be wrongly anchored to
 * 100000, shifting TP/SL down a notch. Both shapes are pinned by unit tests.
 *
 * `reference` is the price region this order fills in: the main-order chain
 * passes mark price, plan orders pass trigger price (at trigger the fill
 * region is near the trigger price).
 *
 * Lives in schemas because the order panel's "自定义…" (Custom…) preview
 * anchor uses it too (#977): with a copy on each side, the preview converts
 * from the order price while the server anchors to mark price, and the SL
 * placement ends up off.
 */
export function tpslAnchorPrice(
  side: 'buy' | 'sell',
  limitPrice: number | undefined,
  reference: number,
): number {
  if (limitPrice === undefined || !(limitPrice > 0)) return reference;
  if (!(reference > 0)) return limitPrice;
  return side === 'buy'
    ? Math.min(limitPrice, reference)
    : Math.max(limitPrice, reference);
}
