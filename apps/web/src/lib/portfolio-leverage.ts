/**
 * Denominator composition for total leverage (pure functions, **no React /
 * network layer dependencies**).
 *
 * A separate module rather than staying in `lib/positions.ts`: every rule in
 * this layer fails without an error, only making the panel show a
 * precise-looking wrong number, so it has to be mechanically locked down in
 * root `tests/` — which can't resolve the `@/` alias, so files depending on
 * react-query can't go in.
 */

/**
 * Source of the total-leverage denominator (the page must state truthfully
 * which one is used).
 *
 * For the server's `totals.grossLeverage`, the denominator is **that day's
 * row** in `equity_snapshots` — the day-boundary task writes one row a day
 * with `onConflictDoNothing`, taking equity at the moment of "the day's first
 * fully successful pull", never rewritten intraday. The numerator (notional
 * exposure), however, is a position snapshot re-fetched every 20 seconds: the
 * two can be up to 24 hours apart, and after the user deposits today, loses a
 * chunk, or the market moves a lot, the ratio is clearly distorted while
 * still looking precise.
 *
 * So the denominator **prefers live equity** — exactly the split settled from
 * the start in that comment in `lib/position-summary.ts`: `/positions` doesn't
 * hang N private requests with 8-second timeouts for one denominator; the page
 * composes it from the already-polling `usePortfolio()`. Only when that's
 * unavailable does it fall back to the day-boundary snapshot.
 */
export type LeverageBasis = 'live' | 'snapshot' | 'none';

/**
 * The denominator side needs only these three fields (shape taken from
 * `/exchange-accounts/portfolio`)
 */
interface EquityAccount {
  simulated: boolean;
  equityUsd?: string;
  equityError?: string;
}

/**
 * Live equity denominator (USD). All three rules must align with the
 * numerator; get one wrong and the ratio is meaningless:
 *
 * - **Only live accounts are summed**. `portfolioRisk` filters out demo rows
 *   entirely when computing notional exposure, while the `totalUsd` of
 *   `/exchange-accounts/portfolio` is a total **including demo** — using it
 *   directly as the denominator divides by a different basis, and users with
 *   a demo account bound get systematically understated leverage.
 * - **If any account fails to load, drop it entirely** and fall back to the
 *   snapshot. Missing an account understates the denominator and inflates
 *   leverage across the board (same rule as the day-boundary task's "don't
 *   write the row if `incompleteAccounts > 0`").
 * - **≤0 or not convertible → nothing**. Infinity from dividing by 0 isn't
 *   "very high leverage"; it's no denominator.
 */
export function liveEquityUsd(
  portfolio: { accounts: EquityAccount[] } | undefined,
): number | undefined {
  if (!portfolio) return undefined;
  const real = portfolio.accounts.filter((a) => !a.simulated);
  if (real.length === 0) return undefined;
  if (
    real.some((a) => a.equityError !== undefined || a.equityUsd === undefined)
  )
    return undefined;
  const sum = real.reduce((acc, a) => acc + Number(a.equityUsd), 0);
  return Number.isFinite(sum) && sum > 0 ? sum : undefined;
}

/**
 * Total leverage = notional exposure / account equity, returned together with
 * the denominator's source.
 *
 * The numerator is the server-computed `notionalUsd` as is (the frontend
 * doesn't recompute risk, see file header); only the denominator is swapped
 * for the live value here, and if it can't be, the server's snapshot-based
 * ratio is used as is.
 */
export function grossLeverage(
  totals: { notionalUsd: string; grossLeverage?: number } | undefined,
  portfolio: { accounts: EquityAccount[] } | undefined,
): { value?: number; basis: LeverageBasis } {
  if (!totals) return { basis: 'none' };
  const live = liveEquityUsd(portfolio);
  // `Number('')` is 0: the empty string must be rejected explicitly; relying
  // on isFinite alone turns "numerator not available" into a confident-looking
  // 0.00x (the same pitfall is flagged in mapOkxFundingBill too)
  const notional =
    totals.notionalUsd === '' ? Number.NaN : Number(totals.notionalUsd);
  if (live !== undefined && Number.isFinite(notional)) {
    return { value: notional / live, basis: 'live' };
  }
  return totals.grossLeverage !== undefined
    ? { value: totals.grossLeverage, basis: 'snapshot' }
    : { basis: 'none' };
}
