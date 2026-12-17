/**
 * Hoko paper trading's unified rules: the **single source** for every
 * number the paper exchange charges or enforces (Discussion #1895).
 *
 * Why Hoko's own rules instead of mirroring each source exchange: the paper
 * account is one wallet spanning OKX and Bitget market data. Mirroring each
 * venue's fee tier, contract size and maintenance table would give the same
 * BTC position two different liquidation prices depending on which feed it
 * was opened on, and every rule change upstream would silently shift paper
 * results. Market data (prices, tick size, book depth, funding rate) still
 * comes from the source; everything that is a *policy* lives here.
 *
 * Arithmetic: plain `number`, like the rest of the repo's risk math
 * (`estimatePerpRisk`, `@hoko/position-risk`). Exactness is restored at the
 * edges instead of with a big-decimal dependency: quantities are snapped to
 * the lot grid by integer step counting, prices to the tick grid, and money
 * to `MONEY_DP` places (`roundMoney`). The storage layer (#1897) converts
 * to decimal strings with `@hoko/schemas`' `decimalString`.
 */

import { type InstrumentMeta, snapDecimals } from '@hoko/schemas';

/** Quote / settle currency of every paper market. */
export const PAPER_QUOTE = 'USDT';

/** Balance credited at the start of every epoch (see ledger.ts). */
export const PAPER_INITIAL_BALANCE = 10_000;

/**
 * Coin balances the wallet holds besides USDT (epic #1997): coin-margined
 * options (OKX `BTC-USD-…`, Deribit `BTC-…`) charge premium, fees and
 * settle in the underlying coin, and converting every one of those to USDT
 * would make a paper option behave unlike the venue's (a BTC call bought
 * with BTC gains BTC when BTC rises — twice the USD exposure of the same
 * call paid in USDT). So the wallet keeps one balance per currency, and
 * **no conversion between them** (decided with the user, 2026-12-05):
 * options move only their settlement coin, perps only USDT.
 */
export const PAPER_COIN_CURRENCIES = ['BTC', 'ETH'] as const;
export type PaperCoinCurrency = (typeof PAPER_COIN_CURRENCIES)[number];

/** Every currency a paper ledger entry may be in. USDT stays first. */
export const PAPER_CURRENCIES = [
  PAPER_QUOTE,
  ...PAPER_COIN_CURRENCIES,
] as const;
export type PaperCurrency = (typeof PAPER_CURRENCIES)[number];

/**
 * Coin balances credited at the start of every epoch, next to
 * `PAPER_INITIAL_BALANCE` (decided with the user, 2026-12-05: 10 BTC,
 * 100 ETH — enough for a handful of option buys at any strike without
 * ever making a single ticket the whole account).
 */
export const PAPER_INITIAL_COIN_BALANCES: Readonly<
  Record<PaperCoinCurrency, number>
> = { BTC: 10, ETH: 100 };

export function isPaperCurrency(c: string): c is PaperCurrency {
  return (PAPER_CURRENCIES as readonly string[]).includes(c);
}

/**
 * Fee rates. Maker is charged only on resting limit orders that a later
 * book move crossed (matching.ts); everything that takes liquidity on
 * arrival — market orders, marketable limits, triggered market legs,
 * liquidations — pays taker.
 */
export const PAPER_FEE_RATES = { maker: 0.0002, taker: 0.0005 } as const;
export type Liquidity = keyof typeof PAPER_FEE_RATES;

/**
 * Decimal places money amounts (fees, PnL, funding, balances) are rounded
 * to. USDT itself has 6; 8 keeps sub-cent fees on tiny lots non-zero while
 * staying far from double's ~15 significant digits on a 10k balance.
 */
export const MONEY_DP = 8;

/** Leverage cap for the majors; every other base is capped lower. */
export const PAPER_MAJOR_BASES = ['BTC', 'ETH'] as const;
export const PAPER_MAJOR_MAX_LEVERAGE = 100;
export const PAPER_DEFAULT_MAX_LEVERAGE = 50;

/**
 * Per-order notional cap (USDT). The book walk already rejects orders
 * beyond visible depth, but BTC's visible book is deep enough to absorb a
 * 10x-reset-account-sized order without a trace; this bounds what one click
 * can do regardless of depth, so leaderboard-style results stay plausible.
 */
export const PAPER_MAX_ORDER_NOTIONAL = 1_000_000;

/**
 * Window during which liquidity taken from the book stays "consumed" for
 * later market orders on the same instrument and side (matching.ts). The
 * live book snapshot does not know about paper fills, so without this a
 * user could fire ten market orders in a second and get the best level ten
 * times. 5s is longer than the typical book refresh, i.e. we deliberately
 * assume the venue has not refilled the level yet.
 */
export const PAPER_LIQUIDITY_WINDOW_MS = 5_000;

/**
 * Maintenance margin tiers, by **position notional** (USDT, at mark).
 *
 * Shape follows the common tiered model: within a tier
 * `MM = notional × mmr − deduction`, where `deduction` is accumulated over
 * the lower tiers so MM is continuous at tier boundaries (otherwise a
 * position crossing 50k would see its MM jump and could be liquidated by
 * growing by one lot). `maxLeverage` is the highest leverage allowed while
 * the position's notional sits in the tier — the instrument cap from
 * `paperMaxLeverage` applies on top.
 *
 * Numbers are Hoko policy, chosen near the venues' lowest tiers for BTC so
 * that paper liquidation prices look like what users see on the exchanges;
 * one table for all instruments (per-instrument tables would bring back the
 * cross-venue divergence this module exists to remove).
 */
export const MAINTENANCE_TIERS: readonly MaintenanceTier[] = buildTiers([
  { maxNotional: 50_000, mmr: 0.004, maxLeverage: 100 },
  { maxNotional: 250_000, mmr: 0.005, maxLeverage: 75 },
  { maxNotional: 1_000_000, mmr: 0.01, maxLeverage: 50 },
  { maxNotional: 5_000_000, mmr: 0.025, maxLeverage: 20 },
  { maxNotional: 20_000_000, mmr: 0.05, maxLeverage: 10 },
  { maxNotional: Number.POSITIVE_INFINITY, mmr: 0.1, maxLeverage: 5 },
]);

export interface MaintenanceTier {
  /** Inclusive upper bound of position notional for this tier */
  maxNotional: number;
  /** Maintenance margin rate */
  mmr: number;
  /** Amount subtracted from `notional × mmr` (continuity at boundaries) */
  deduction: number;
  maxLeverage: number;
}

function buildTiers(
  rows: { maxNotional: number; mmr: number; maxLeverage: number }[],
): MaintenanceTier[] {
  const out: MaintenanceTier[] = [];
  let deduction = 0;
  let prev: { maxNotional: number; mmr: number } | undefined;
  for (const row of rows) {
    if (prev) deduction += prev.maxNotional * (row.mmr - prev.mmr);
    out.push({ ...row, deduction });
    prev = row;
  }
  return out;
}

/** The tier a position notional falls into (notional ≤ tier.maxNotional). */
export function maintenanceTier(notional: number): MaintenanceTier {
  const abs = Math.abs(notional);
  for (const tier of MAINTENANCE_TIERS) {
    if (abs <= tier.maxNotional) return tier;
  }
  // Unreachable: the last tier is unbounded. Kept for the type checker.
  return MAINTENANCE_TIERS[MAINTENANCE_TIERS.length - 1] as MaintenanceTier;
}

/** Maintenance margin (USDT) for a position notional. */
export function maintenanceMargin(notional: number): number {
  const abs = Math.abs(notional);
  if (!(abs > 0)) return 0;
  const tier = maintenanceTier(abs);
  return roundMoney(abs * tier.mmr - tier.deduction);
}

/**
 * Largest position notional allowed at `leverage` by the tier table: the
 * upper bound of the last tier whose `maxLeverage` still permits it.
 * `0` when even the first tier forbids it (leverage above every tier).
 */
export function maxNotionalForLeverage(leverage: number): number {
  let max = 0;
  for (const tier of MAINTENANCE_TIERS) {
    if (tier.maxLeverage >= leverage) max = tier.maxNotional;
  }
  return max;
}

/**
 * Leverage cap for an instrument: 100x for BTC/ETH, 50x otherwise, never
 * above what the source venue allows (a paper position the venue itself
 * could not hold would teach the wrong habit). A missing or non-positive
 * source cap is ignored rather than collapsing the cap to 0.
 */
export function paperMaxLeverage(
  base: string,
  sourceMaxLeverage?: number,
): number {
  const own = (PAPER_MAJOR_BASES as readonly string[]).includes(
    base.toUpperCase(),
  )
    ? PAPER_MAJOR_MAX_LEVERAGE
    : PAPER_DEFAULT_MAX_LEVERAGE;
  if (sourceMaxLeverage === undefined || !(sourceMaxLeverage >= 1)) return own;
  return Math.min(own, Math.floor(sourceMaxLeverage));
}

/**
 * Source instrument → paper instrument.
 *
 * Quantities are always in coins: `contractMultiplier` becomes 1, and the
 * lot / min size are the source's (already base-denominated in
 * `InstrumentMeta`), so a paper order is valid exactly when the same coin
 * amount would be valid on the venue — the book we walk is in the same
 * units. Price grid (`tickSize`, `tickSizeSteps`) is kept as is: prices must
 * line up with the live book. The venue's `priceBand` is dropped: paper
 * limits are checked against the live book directly, and keeping a
 * Bitget-only band would make the same order valid on one feed and not the
 * other.
 *
 * Returns `null` for anything paper trading does not support: non-perps,
 * inverse (coin-margined) perps, non-USDT settlement and non-live
 * instruments. One-currency USDT margin is what makes a single cross wallet
 * across venues possible at all.
 */
export function toPaperInstrument(
  source: InstrumentMeta,
): InstrumentMeta | null {
  if (source.ref.marketType !== 'perp' || !source.perp) return null;
  if (source.perp.inverse) return null;
  if (source.settle.toUpperCase() !== PAPER_QUOTE) return null;
  if (source.status !== 'live') return null;
  const { priceBand: _band, ...perp } = source.perp;
  return {
    ...source,
    contractMultiplier: '1',
    perp: {
      ...perp,
      maxLeverage: paperMaxLeverage(source.base, source.perp.maxLeverage),
    },
  };
}

/** Fee (USDT, positive) for a fill of `notional`. */
export function paperFee(notional: number, liquidity: Liquidity): number {
  return roundMoney(Math.abs(notional) * PAPER_FEE_RATES[liquidity]);
}

/** Rounds a money amount to `MONEY_DP` places (and turns -0 into 0). */
export function roundMoney(n: number): number {
  const r = Number(n.toFixed(MONEY_DP));
  return r === 0 ? 0 : r;
}

/**
 * Floors a quantity to the lot grid. Integer step counting with a small
 * epsilon: `0.3 / 0.1` is `2.9999999999999996` in double, and a plain
 * `Math.floor` would silently drop a whole lot from an order the user typed
 * exactly on the grid.
 */
export function floorToLot(qty: number, lotSize: number | string): number {
  const lot = Number(lotSize);
  if (!(lot > 0) || !(qty > 0)) return 0;
  const steps = Math.floor(qty / lot + 1e-9);
  return snapDecimals(steps * lot, lotSize);
}

/** True when `qty` sits on the lot grid (within float noise). */
export function isOnLot(qty: number, lotSize: number | string): boolean {
  const lot = Number(lotSize);
  if (!(lot > 0)) return true;
  const steps = qty / lot;
  return Math.abs(steps - Math.round(steps)) < 1e-9;
}

/**
 * The tick that applies at `price`: the highest `tickSizeSteps` tier whose
 * `abovePrice` is below the price, else the base tick (see `InstrumentMeta`).
 */
export function tickAt(
  instrument: Pick<InstrumentMeta, 'tickSize' | 'tickSizeSteps'>,
  price: number,
): string {
  let tick = instrument.tickSize;
  let best = Number.NEGATIVE_INFINITY;
  for (const step of instrument.tickSizeSteps ?? []) {
    const above = Number(step.abovePrice);
    if (price > above && above > best) {
      best = above;
      tick = step.tickSize;
    }
  }
  return tick;
}

/** True when `price` sits on the tick grid applying at that price. */
export function isOnTick(
  instrument: Pick<InstrumentMeta, 'tickSize' | 'tickSizeSteps'>,
  price: number,
): boolean {
  const tick = Number(tickAt(instrument, price));
  if (!(tick > 0)) return true;
  const steps = price / tick;
  return Math.abs(steps - Math.round(steps)) < 1e-9;
}
