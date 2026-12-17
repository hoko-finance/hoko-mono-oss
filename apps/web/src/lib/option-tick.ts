/**
 * **Tiered** step for option order prices: which tick applies at this price.
 *
 * An option's minimum price increment varies by price range, and the
 * instrument table's `tickSize` is only the smallest of those tiers (stated
 * in the `tickSz` row of the OKX docs; likewise Deribit's
 * `tick_size_steps`). Measured 2026-09-16: OKX `BTC-USD` option instruments
 * all report 0.0001, while the tier table says "premium <0.005 uses 0.0001,
 * ≥0.005 uses **0.0005**" — aligning a high-priced contract to 0.0001
 * yields a locally computed price the exchange won't accept, and the
 * "将自动调整为 X" (will be adjusted to X) the user sees in the dialog is one
 * step off the real landing price.
 *
 * Take the **coarse** tier (the largest step in the matching range): a fine
 * one directly produces illegal prices, a coarse one only loses a little
 * price precision.
 *
 * The tier decision itself uses `optionTickStepIndex` from @hoko/schemas,
 * **the same one** as the api's `optionPriceTick` and the two adapters'
 * `priceTickSz` / `deribitTickFor` (before #180 these were four twin
 * implementations guarded only by comments). The frontend layer still has
 * to exist because it decides the number the user **sees**: the dialog
 * submits an already-aligned price, and the server's alignment is an
 * identity transform only if it lands on the same grid; with different
 * tiers on each side you get "the hint says adjusted to A, the exchange
 * reads back B". It also has two things the server doesn't: the `fallback`
 * step when contract rules are entirely unavailable, and the non-inclusive
 * threshold check used by "minus one step".
 */
import { optionTickStepIndex } from '@hoko/schemas';

/**
 * Fallback step when exchange rules are unavailable: coin-margined quotes are
 * "a fraction of the index price", USD-margined are absolute USD prices.
 * Fallback only — the real tickSize differs by contract family and always
 * comes from /options/instrument; the tier table (tickSizeSteps) also lives
 * only in the rules, so in the fallback state there's just this one tier.
 */
export function fallbackPriceStep(unit: string): number {
  return unit === 'USD' ? 0.1 : 0.0001;
}

/**
 * One price-step tier: at quotes ≥ `abovePrice` the step becomes `tickSize`
 * (decimal string, from InstrumentMeta)
 */
export interface OptionTickStep {
  abovePrice: string;
  tickSize: string;
}

/**
 * Carrier of the tier table: those two fields of `InstrumentMeta`, absent
 * altogether when unavailable
 */
type TickMeta =
  | { tickSize?: string; tickSizeSteps?: readonly OptionTickStep[] }
  | undefined;

/**
 * `inclusive=true` takes the tier governing `price` **itself**, `false` the
 * tier governing the grid cell **just below** it — they differ only at the
 * tier threshold point; see each exported function's comment.
 */
function stepFor(
  meta: TickMeta,
  price: number,
  fallback: number,
  inclusive: boolean,
): number {
  const base = Number(meta?.tickSize);
  // When contract rules are entirely unavailable the base tier is the
  // fallback (see fallbackPriceStep)
  const tick = base > 0 ? base : fallback;
  const steps = meta?.tickSizeSteps;
  const i = optionTickStepIndex(steps, price, tick, { inclusive });
  if (i < 0) return tick;
  // The matched tier's tickSize is always > 0 (the core already filters for
  // that); the `??` here only satisfies noUncheckedIndexedAccess about a
  // possibly out-of-range index, not a runtime guard — don't read it as
  // "tickSize may be 0" and add another guard elsewhere
  return Number(steps?.[i]?.tickSize ?? tick);
}

/**
 * The price step applicable at this price. `fallback` is the step used when
 * contract rules are entirely unavailable (see fallbackPriceStep) — when
 * rules are missing the tier table is missing too; the two are either both
 * present or both absent.
 *
 * Pure function; behavior locked by tests/web-option-tick.test.ts.
 */
export function optionPriceStep(
  meta: TickMeta,
  price: number,
  fallback: number,
): number {
  return stepFor(meta, price, fallback, true);
}

/**
 * For "minus one step" only: the step of the grid cell **just below**
 * `price`.
 *
 * It differs from `optionPriceStep` by just one strict inequality, but that
 * one is essential: a price at a tier threshold (0.005 for OKX `BTC-USD`)
 * itself belongs to the **coarse** tier, while the cell right below it
 * belongs to the **fine** tier. Subtracting with the coarse tier jumps 0.005
 * to 0.0045 in one step, skipping the four perfectly legal prices 0.0049 /
 * 0.0048 / 0.0047 / 0.0046 — "minus one step" removes five steps, and
 * adding one back lands on 0.0046, so a round trip doesn't return to the
 * start.
 *
 * Only going down needs the adjustment: going up, `price` is the **start
 * point**, and the start's tier is the distance to cross (0.0049 plus one
 * step = +0.0001 = 0.005, exactly the threshold).
 */
export function optionPriceStepBelow(
  meta: TickMeta,
  price: number,
  fallback: number,
): number {
  return stepFor(meta, price, fallback, false);
}
