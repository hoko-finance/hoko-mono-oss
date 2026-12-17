import type { Position } from '@hoko/schemas';
import { type PositionRisk, positionRisk } from './position';
import { underlyingAsset } from './quote';

/**
 * Input row for portfolio totals: position snapshot + the environment
 * (demo/live) of the row's account
 */
export interface PortfolioPositionInput {
  position: Position;
  /**
   * Account environment, same source as `orders.simulated`. Demo trading is
   * excluded from totals, see portfolioRisk
   */
  simulated: boolean;
}

/** Concentration of a single underlying */
export interface AssetConcentration {
  /** Underlying (`BTC-USDT-PERP` and `BTC-26DEC25-…-C` merge into `BTC`) */
  asset: string;
  notionalUsd: number;
  /** Share (%) of the **computable** total notional exposure */
  sharePct: number;
  /** Number of positions counted under this underlying */
  positions: number;
}

export interface PortfolioRisk {
  // —— PnL (**summed only from unrealizedPnlUsd**, see the iron rules below) ——
  unrealizedPnlUsd: number;
  /** Live positions counted in the PnL total */
  countedPositions: number;
  /**
   * Live rows the exchange gave no USD conversion for (the page must show
   * "另有 N 笔未计入" (N more not included))
   */
  uncountedPositions: number;
  /** Demo trading rows filtered out by environment */
  simulatedPositions: number;

  // —— Exposure ——
  /** Total notional exposure of the convertible part (USD) */
  notionalUsd: number;
  /**
   * Live rows whose notional can't be converted to USD (a separate counter
   * from uncountedPositions — don't mix them)
   */
  notionalUncounted: number;
  /** Total margin used of the convertible part (USD) */
  marginUsedUsd: number;
  /**
   * Gross leverage = total notional exposure / account equity. Absent when
   * equity is absent or ≤0 — dividing by a guessed equity yields a
   * precise-looking wrong number.
   */
  grossLeverage?: number;

  // —— Concentration ——
  /** Sorted by notional, descending; empty array = nothing converts to USD */
  concentration: AssetConcentration[];
  /** Largest single-underlying share (%); absent if no convertible exposure */
  topAssetSharePct?: number;

  /**
   * Per-row derived metrics in input order (the page renders them directly,
   * no recomputation)
   */
  rows: PositionRisk[];
}

/**
 * Cross-product, cross-exchange portfolio risk totals.
 *
 * ## Iron rules (three, each with its own unit test)
 *
 * 1. **Sum only `unrealizedPnlUsd`; absent means "not included", never 0**.
 *    `Position.unrealizedPnl` is in the **margin currency**: `0.0031` on a
 *    coin-margined option is 0.0031 BTC. Adding it straight to `-120` on a
 *    USDT perp yields a meaningless number. When the exchange can convert it
 *    fills `unrealizedPnlUsd` (OKX converts via `idxPx`); when it can't, it
 *    can't — this package holds no index price, and guessing is worse than
 *    omitting.
 *
 * 2. **Stats count live only**. Environment is filtered by the account
 *    environment, same source as `orders.simulated`. Demo equity and PnL are
 *    test coins handed out by the exchange; mixing them into totals would
 *    make users think they made/lost real money. The filtered count is
 *    returned to the caller as is (`simulatedPositions`) so the page can add
 *    an explanatory line instead of leaving demo users staring at zeros.
 *
 * 3. **Two separate "not included" counters**. PnL not convertible to USD
 *    (`uncountedPositions`) and notional not convertible to USD
 *    (`notionalUncounted`) are different things: an exchange may give
 *    `uplUsd` but not `notionalUsd`. Merging them into one number would make
 *    the page's hint name the wrong incomplete column.
 *
 * @param equityUsd Total account equity (USD, from
 *                  portfolioSummary.totalUsd); pass undefined when
 *                  unavailable, and `grossLeverage` is then absent
 */
export function portfolioRisk(
  inputs: PortfolioPositionInput[],
  opts: { equityUsd?: number } = {},
): PortfolioRisk {
  const rows = inputs.map((i) => positionRisk(i.position));

  let unrealizedPnlUsd = 0;
  let countedPositions = 0;
  let uncountedPositions = 0;
  let simulatedPositions = 0;
  let notionalUsd = 0;
  let notionalUncounted = 0;
  let marginUsedUsd = 0;
  const byAsset = new Map<string, { notionalUsd: number; positions: number }>();

  for (const [i, input] of inputs.entries()) {
    if (input.simulated) {
      simulatedPositions += 1;
      continue;
    }
    const risk = rows[i] as PositionRisk;

    if (risk.unrealizedPnlUsd !== undefined) {
      unrealizedPnlUsd += risk.unrealizedPnlUsd;
      countedPositions += 1;
    } else {
      uncountedPositions += 1;
    }

    if (risk.notionalUsd !== undefined) {
      notionalUsd += risk.notionalUsd;
      const asset = underlyingAsset(input.position.ref);
      const slot = byAsset.get(asset) ?? { notionalUsd: 0, positions: 0 };
      slot.notionalUsd += risk.notionalUsd;
      slot.positions += 1;
      byAsset.set(asset, slot);
    } else {
      notionalUncounted += 1;
    }

    if (risk.marginUsedUsd !== undefined) marginUsedUsd += risk.marginUsedUsd;
  }

  const concentration: AssetConcentration[] = [...byAsset.entries()]
    .map(([asset, v]) => ({
      asset,
      notionalUsd: v.notionalUsd,
      // Denominator is the total of the **convertible part**, not all
      // positions: mixing unconvertible rows (counted as 0) into it skews
      // every share high, yet they still add up to 100% so the error is
      // invisible
      sharePct: notionalUsd > 0 ? (v.notionalUsd / notionalUsd) * 100 : 0,
      positions: v.positions,
    }))
    .sort((a, b) => b.notionalUsd - a.notionalUsd);

  const equity = opts.equityUsd;
  const grossLeverage =
    equity !== undefined && Number.isFinite(equity) && equity > 0
      ? notionalUsd / equity
      : undefined;

  return {
    unrealizedPnlUsd,
    countedPositions,
    uncountedPositions,
    simulatedPositions,
    notionalUsd,
    notionalUncounted,
    marginUsedUsd,
    ...(grossLeverage !== undefined ? { grossLeverage } : {}),
    concentration,
    ...(concentration.length && notionalUsd > 0
      ? { topAssetSharePct: (concentration[0] as AssetConcentration).sharePct }
      : {}),
    rows,
  };
}
