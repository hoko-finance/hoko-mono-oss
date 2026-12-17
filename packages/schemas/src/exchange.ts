import { z } from 'zod';
import { decimal, timestampMs } from './common';

export const exchangeId = z.enum([
  'okx',
  'bitget',
  'binance',
  'bybit',
  'deribit',
  'hyperliquid',
]);
export type ExchangeId = z.infer<typeof exchangeId>;

/**
 * Which bound account a trading request chose (`exchange_accounts.id`,
 * #829). Once one exchange can have several bound accounts (epic #833),
 * `exchange` alone isn't enough to determine which account it lands on.
 *
 * Optional during the transition: without it the server only proceeds when
 * the exchange has exactly one active account; with more than one it
 * returns 422 `account_required` and **won't** pick one for the user.
 */
export const tradeAccountId = z.uuid().optional();

export const marketType = z.enum(['spot', 'perp', 'option']);
export type MarketType = z.infer<typeof marketType>;

/**
 * The **union** of option underlyings recognized across the repo. Which ones
 * each exchange offers, and with which settlements, see
 * {@link OPTION_SETTLES_BY_EXCHANGE} — the union only governs what the
 * schema accepts, not that every exchange has them.
 */
export const optionUnderlying = z.enum(['BTC', 'ETH', 'SOL', 'XRP', 'HYPE']);
export type OptionUnderlying = z.infer<typeof optionUnderlying>;

/**
 * Option settlement — for the same underlying and expiry, the two
 * settlements are two completely different contract families and books:
 * coin = coin-margined (inverse): OKX BTC-USD / Deribit BTC; premium and
 *        margin in the underlying coin, quoted as "a fraction of the spot
 *        price".
 * usd  = USD-margined (linear): OKX BTC-USD_UM / Deribit BTC_USDC; premium
 *        and margin in USD stablecoins, quoted in USD.
 */
export const optionSettle = z.enum(['coin', 'usd']);
export type OptionSettle = z.infer<typeof optionSettle>;

/** Exchanges offering options (OKX / Deribit) */
export type OptionExchange = 'okx' | 'deribit';

/**
 * Option underlyings and settlements offered per exchange — the **single
 * source** of the underlying list (read by the frontend dropdown, api
 * chains, engine's market data demand allowlist, and adapter-layer
 * filtering).
 *
 * Deribit's SOL / XRP / HYPE are **USD-margined only** (`SOL_USDC-…`;
 * querying options with `currency=SOL` returns an empty list, measured
 * 2026-09-30), with strike decimals written as `d`, `contract_size` of
 * 10 / 1000 base, and delivery index `*_usdc` — all three are handled in the
 * Deribit adapter layer (#753). Deribit's USDC bucket also has AVAX / TRX;
 * to open them, just add a line here.
 *
 * OKX only lists BTC / ETH: querying `SOL-USD` for an underlying outside the
 * list gets rejected with 51000.
 */
export const OPTION_SETTLES_BY_EXCHANGE: Record<
  OptionExchange,
  Partial<Record<OptionUnderlying, readonly OptionSettle[]>>
> = {
  okx: { BTC: ['coin', 'usd'], ETH: ['coin', 'usd'] },
  deribit: {
    BTC: ['coin', 'usd'],
    ETH: ['coin', 'usd'],
    SOL: ['usd'],
    XRP: ['usd'],
    HYPE: ['usd'],
  },
};

/** Option underlyings offered by the exchange (in list declaration order) */
export function optionUnderlyingsOf(
  exchange: OptionExchange,
): OptionUnderlying[] {
  return Object.keys(
    OPTION_SETTLES_BY_EXCHANGE[exchange],
  ) as OptionUnderlying[];
}

/**
 * Settlements available for this exchange and underlying; empty when the
 * exchange has no options or the underlying isn't offered
 */
export function optionSettlesOf(
  exchange: ExchangeId,
  underlying: string,
): readonly OptionSettle[] {
  if (exchange !== 'okx' && exchange !== 'deribit') return [];
  const table: Partial<Record<string, readonly OptionSettle[]>> =
    OPTION_SETTLES_BY_EXCHANGE[exchange];
  return table[underlying] ?? [];
}

/**
 * Whether the exchange offers options on this underlying (checked together
 * with settlement when settle is given)
 */
export function isOptionListed(
  exchange: ExchangeId,
  underlying: string,
  settle?: OptionSettle,
): underlying is OptionUnderlying {
  const settles = optionSettlesOf(exchange, underlying);
  return settle ? settles.includes(settle) : settles.length > 0;
}

/**
 * Unified symbol of the perp used for pricing option cross-contract trigger
 * sources (`perp` / `perp_mark`).
 *
 * OKX uses the USDT-margined one, where liquidity is. Deribit defaults to
 * coin-margined `BTC-PERPETUAL` (`BTC-USD-PERP`); **underlyings without
 * coin-margined** (SOL / XRP / HYPE) only have linear `SOL_USDC-PERPETUAL`,
 * unified as `SOL-USDC-PERP` — building `SOL-USD-PERP` as before would map
 * to the nonexistent `SOL-PERPETUAL`. All four pricing sites in api and
 * engine go through here; don't build it separately again.
 */
export function optionPerpRefSymbol(
  exchange: ExchangeId,
  underlying: string,
): string {
  if (exchange !== 'deribit') return `${underlying}-USDT-PERP`;
  return optionSettlesOf('deribit', underlying).includes('coin')
    ? `${underlying}-USD-PERP`
    : `${underlying}-USDC-PERP`;
}

/**
 * Underlying asset class — "is this contract's underlying actually a coin".
 *
 * The criterion comes from the exchange's own field (OKX
 * `/public/instruments`' `instCategory`: 1 crypto / 3 equity / 4 commodity /
 * 5 FX / 6 bond), not our guess: of OKX's 459 USDT perps, 160 are equities
 * and 8 commodities (XAU/XAG/CL/NG…), and a hand-maintained list of coin
 * names is bound to miss them.
 *
 * Omitted (undefined) = **upstream didn't say**, not "crypto": Bitget's
 * contract list has no such field at all, and treating omitted as coin would
 * misidentify equity perps there as coins. Callers must decide their own
 * fallback for omission (see web's isTradFiUnderlying: falls back to a
 * hand-maintained underlying list).
 */
export const assetClass = z.enum([
  'crypto',
  'equity',
  'commodity',
  'fx',
  'bond',
]);
export type AssetClass = z.infer<typeof assetClass>;

/**
 * Unified identifier: always pass ref across layers, never the exchange's
 * native symbol
 */
export const instrumentRef = z.object({
  exchange: exchangeId,
  marketType,
  // Unified format: BTC-USDT / BTC-USDT-PERP / BTC-27MAR26-70000-C
  symbol: z.string(),
});
export type InstrumentRef = z.infer<typeof instrumentRef>;

export const instrumentMeta = z.object({
  ref: instrumentRef,
  rawSymbol: z.string(), // exchange-native ID (debugging, reconciliation)
  base: z.string(),
  quote: z.string(),
  // Settlement currency (BTC for Deribit options; mind coin-margined)
  settle: z.string(),
  status: z.enum(['live', 'suspended', 'delisted']),
  // Underlying class; omitted when upstream can't say (e.g. Bitget)
  assetClass: assetClass.optional(),

  // —— Precision and minimum units: direct inputs of simple-mode budget
  // feasibility checks ——
  /**
   * **Base** price step. Note it doesn't necessarily apply to all price
   * levels: exchanges may tier it by price (all Deribit options have tiers,
   * see `tickSizeSteps`). **Aligning order prices to it gets orders
   * rejected**; to align, use the matching tier in `tickSizeSteps`. This
   * field suffices for deciding display decimals.
   */
  tickSize: decimal,
  /**
   * Price step tiers (no ordering by `abovePrice` required; the highest
   * matching tier applies): when the quote is above `abovePrice`, the step
   * becomes `tickSize`. Omitted when upstream doesn't tier.
   *
   * **All** Deribit option contracts carry it (measured 2026-09-09: BTC
   * 986/986, ETH 790/790, USDC 3384/3384), e.g. base tick 0.0001 becoming
   * 0.0005 above `above_price 0.005`; placing 0.1501 with the base tick is
   * rejected with `-32602 must conform to tick size`.
   */
  tickSizeSteps: z
    .array(z.object({ abovePrice: decimal, tickSize: decimal }))
    .optional(),
  lotSize: decimal, // quantity step (in base)
  // Minimum order size (in base, e.g. 0.1 BTC for Deribit options)
  minTradeSize: decimal,
  contractMultiplier: decimal, // base per contract (OKX option 0.01, Deribit 1)
  minNotional: decimal.optional(),

  option: z
    .object({
      underlying: optionUnderlying,
      // Coin- / USD-margined (two independent contract families for the same
      // underlying and expiry)
      settle: optionSettle,
      strike: decimal,
      expiryTs: timestampMs,
      type: z.enum(['call', 'put']),
    })
    .optional(),
  perp: z
    .object({
      inverse: z.boolean(),
      maxLeverage: z.number(),
      /**
       * How far past its reference price a limit may sit, as a fraction
       * (0.05 = 5%): a buy at most `ref × (1 + buy)`, a sell at least
       * `ref × (1 − sell)`. Bitget only (`buyLimitPriceRatio` /
       * `sellLimitPriceRatio`); omitted elsewhere.
       *
       * For a plan order the reference is the **trigger** price, and Bitget
       * refuses one past it at placement with the catch-all 40725, which the
       * api can only surface as "result unknown" (#1166 demo probe
       * 2026-10-27: BTC ratio 0.05, a stop limit 4.5% past the trigger
       * accepted, 5.5% refused). OKX has no such field: its band is dynamic
       * (`public/price-limit`) and it pulls an out-of-band limit in to the
       * edge on trigger instead of refusing.
       */
      priceBand: z.object({ buy: z.number(), sell: z.number() }).optional(),
    })
    .optional(),
});
export type InstrumentMeta = z.infer<typeof instrumentMeta>;

/**
 * Month abbreviations in the date segment of unified symbols (identical for
 * OKX / Deribit, English three-letter)
 */
const OPTION_EXPIRY_MONTHS: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

/**
 * Date segment of `BTC-27MAR26-70000-C` → expiry time (ms). Both OKX and
 * Deribit options deliver at **08:00 UTC**, so it's hardcoded.
 *
 * Lives in schemas rather than each side writing its own: the frontend's
 * near-expiry hint and the backend's **delivery reconciliation grace** use
 * the same criterion; if two implementations ever drift, the backend would
 * force-write-off these positions as "unattributable" while the frontend is
 * still hinting "expiring soon".
 *
 * Returns `undefined` truthfully when unparseable; callers degrade as
 * "unknown" and **don't guess**.
 */
export function parseOptionExpiryTs(symbol: string): number | undefined {
  const seg = symbol.split('-')[1] ?? '';
  const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(seg);
  if (!m) return undefined;
  const month = OPTION_EXPIRY_MONTHS[m[2] as string];
  if (month === undefined) return undefined;
  return Date.UTC(2000 + Number(m[3]), month, Number(m[1]), 8);
}
