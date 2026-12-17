import { z } from 'zod';
import { position } from './account';
import { decimal, historyRangeQuery } from './common';
import { exchangeId, marketType } from './exchange';
import { positionTpslLeg } from './perp';
import { tradeNoteView } from './trade-note';

/**
 * Request/response shapes for the position management page (`/positions`).
 *
 * Parallel to, not reusing, the panel contracts in `perp.ts` /
 * `option-panel.ts`: those are rows of **single-product trading pages**
 * (with the order fields cancel/amend buttons need), while this is a
 * **cross-product position view** (with derived risk and lot composition).
 * Forcing them into one type would give each side half its fields always
 * empty.
 *
 * Unit conventions match `@hoko/position-risk`: anything ending in `Usd` is
 * US dollars, and **omitted means "can't be computed", not 0** (left empty
 * truthfully when a coin-margined instrument can't be converted to USD).
 */

/**
 * Derived risk metrics per position (computed once on the server, rendered
 * directly by the page)
 */
export const positionRiskView = z.object({
  /**
   * Notional exposure (USD); omitted for coin-margined when the exchange
   * didn't convert
   */
  notionalUsd: decimal.optional(),
  /** Margin used (USD) */
  marginUsedUsd: decimal.optional(),
  /**
   * Effective leverage = notional exposure / margin used (not the same as the
   * tier the user set; both must be shown)
   */
  effectiveLeverage: z.number().optional(),
  /**
   * Distance to liquidation price in percent. **Direction-aware**: the safe
   * direction (a long whose liquidation price is above mark price) and a
   * missing liquidation price are both omitted, never falling back to 0 —
   * 0% literally means "already touching the liquidation price".
   */
  liquidationDistancePct: z.number().optional(),
  /**
   * Alert tier hit, from the same function as engine's liquidation pushes
   * (`@hoko/position-risk`).
   *
   * The basis is the **margin buffer consumption ratio** (how much of the
   * entry price → liquidation price span has been used up): 50 / 70 / 85,
   * plus an absolute backstop tier 100 for "<2% to liquidation". **A
   * different dimension from the item above** — the same 3x position can be
   * both "16% to liquidation" and "50% of buffer consumed". The page colors by
   * this; don't judge separately by liquidation distance (positions.tsx once
   * hardcoded a second set of 5/10/15, and after a tier change the positions
   * shown red weren't the same ones that received pushes).
   */
  liquidationBucketPct: z.number().optional(),
  /**
   * How much of the margin buffer has been consumed (%, continuous) — the
   * continuous version of the tier above, computed by the same function.
   *
   * The page **sorts by it** (descending, more consumed is more dangerous):
   * sorting by tier loses order within a tier, and sorting by liquidation
   * distance openly contradicts the tier colors (3x at 16% to liquidation has
   * consumed 51%, 10x at 5% only 47%). When omitted, the row **may still
   * have** `liquidationDistancePct`, and the two can't be compared in one
   * comparator (see web's `sortByLiquidationRisk`).
   */
  liquidationBufferUsedPct: z.number().optional(),
  /**
   * Unrealized PnL (USD); **only the exchange's converted value**, never
   * multiplied ourselves
   */
  unrealizedPnlUsd: decimal.optional(),
  /**
   * Whether this row's PnL can be counted into the cross-product total
   * (false = the page must label it "未计入" (Not included))
   */
  usdMeasurable: z.boolean(),
});
export type PositionRiskView = z.infer<typeof positionRiskView>;

/** Lot composition of the position (lot ledger) */
export const positionLedgerView = z.object({
  /** Remaining quantity attributable to fills (base) */
  knownQty: decimal,
  /**
   * Remaining quantity of unknown origin (`source='genesis'`): built from
   * another client beyond the fill lookback window, or the exchange has no
   * fill query capability (Deribit). **We really don't know the cost price of
   * this part**; the page must label it truthfully, and cost-based TP/SL
   * conversion refuses to apply to it.
   */
  foreignQty: decimal,
  /**
   * Lot details, ascending by open time (FIFO order, which is also the order
   * closes consume them)
   */
  lots: z.array(
    z.object({
      id: z.uuid(),
      source: z.enum(['hoko', 'external', 'genesis']),
      remainingQty: decimal,
      /** Always omitted for genesis lots */
      entryPrice: decimal.optional(),
      openedAt: z.number(),
      /**
       * The local opening order attributed to (omitted for other-client /
       * genesis)
       */
      localOrderId: z.uuid().optional(),
      /**
       * Frozen strategy attribution (the only basis for grouping reviews by
       * strategy)
       */
      templateId: z.uuid().optional(),
    }),
  ),
});
export type PositionLedgerView = z.infer<typeof positionLedgerView>;

/** One row of `/positions/summary` */
export const portfolioPositionRow = z.object({
  /**
   * Stable row key: `{accountId}:{symbol}:{side}`. **Don't use the snapshot
   * row id** — that table deletes and reinserts every sync round, so ids
   * change every 20 seconds
   */
  key: z.string(),
  accountId: z.string(),
  exchange: exchangeId,
  /**
   * Per-row environment flag (a single table-wide badge misleads under mixed
   * bindings; same basis as panel rows)
   */
  simulated: z.boolean(),
  /**
   * When this account last synced successfully; **omitted = never synced
   * (first sync in progress)**
   */
  syncedAt: z.number().optional(),
  position,
  risk: positionRiskView,
  /**
   * Omitted when the ledger hasn't opened yet (not "no lots"; don't read it as
   * 0)
   */
  ledger: positionLedgerView.optional(),
  /**
   * Position-level protection legs resting on the exchange right now (algo
   * orders read back, not the local ledger).
   *
   * **Three states, none can be dropped** (same basis as
   * `perpPanelPosition.tpsl`):
   * - non-empty → these legs are resting;
   * - **empty array** → read, and this position really has **no**
   *   protection, which can prompt attaching;
   * - **omitted** → not read (exchange not wired, read failed, snapshot
   *   predates this column).
   *
   * Rendering omitted as "no protection" is a false alarm, and the user's
   * first reaction to a false alarm is to place another one, stacking two SLs
   * on the same position.
   *
   * **Currently only perp rows have values.** Option protection is
   * platform-side conditional orders, whose coverage has to be computed per
   * position by base quantity (`loadPositionCoverage`, several queries per
   * position), and it isn't wired into this endpoint polled every 20 seconds
   * — so option rows are always omitted (unknown), not "unprotected". Option
   * coverage is still on `/options/positions`' `coverage`.
   */
  perpTpsl: z.array(positionTpslLeg).optional(),
  /**
   * Protection legs **platform-side** (engine conditional orders) is
   * monitoring, listed separately from perpTpsl — exchange read-back can't see
   * platform legs, and with only perpTpsl, a position carrying a
   * trailing-stop/staged template would show a false "未设" (Not set) alarm.
   * Same contract as perpPanelPosition.platformTpsl.
   */
  platformTpsl: z
    .array(
      z.object({
        leg: z.enum(['takeProfit', 'stopLoss']),
        triggerPrice: decimal,
        trailing: z.boolean().optional(),
        conditionalId: z.uuid(),
      }),
    )
    .optional(),
  /**
   * Protection legs on the **plan order** carrier (audit M1). Native attach
   * lands as reduceOnly trigger-type plan orders, which are neither in
   * perpTpsl (the read-back of the exchange's position-level oco/conditional)
   * nor in platformTpsl; without listing this section separately the position
   * row would still report "未设" (Not set) after a successful attach, luring
   * users into stacking a second full set of SLs. Same contract as
   * perpPanelPosition.planTpsl.
   */
  planTpsl: z
    .array(
      z.object({
        leg: z.enum(['takeProfit', 'stopLoss']),
        triggerPrice: decimal,
        planOrderId: z.string(),
      }),
    )
    .optional(),
});
export type PortfolioPositionRow = z.infer<typeof portfolioPositionRow>;

/** Concentration of a single asset */
export const assetConcentration = z.object({
  asset: z.string(),
  notionalUsd: decimal,
  sharePct: z.number(),
  positions: z.number().int(),
});

/**
 * Portfolio-level summary (live only, summed only from unrealizedPnlUsd)
 */
export const portfolioRiskView = z.object({
  unrealizedPnlUsd: decimal,
  /** Number of live positions counted in the total */
  countedPositions: z.number().int(),
  /**
   * Live rows whose PnL can't be converted to USD (the page must show "另有 N
   * 笔未计入" (N more not included))
   */
  uncountedPositions: z.number().int(),
  /** Number of demo trading rows filtered out by environment */
  simulatedPositions: z.number().int(),
  notionalUsd: decimal,
  /**
   * Rows whose notional can't be converted to USD (a separate count from
   * uncountedPositions; don't mix them)
   */
  notionalUncounted: z.number().int(),
  marginUsedUsd: decimal,
  /**
   * Gross notional / equity; omitted when equity is unavailable (never
   * dividing by a guessed denominator)
   */
  grossLeverage: z.number().optional(),
  concentration: z.array(assetConcentration),
  topAssetSharePct: z.number().optional(),
});
export type PortfolioRiskView = z.infer<typeof portfolioRiskView>;

/**
 * `GET /positions/summary`.
 *
 * **Not paginated** (same basis as `/perps/positions`): positions are
 * naturally bounded, and both snapshots are rebuilt wholesale each sync round
 * — row ids change every round and `synced_at` is identical across an
 * account, so structurally there's no stable sort key for a cursor.
 * Sorting/filtering is done on the full set in the frontend.
 */
export const positionsSummaryResult = z.object({
  positions: z.array(portfolioPositionRow),
  totals: portfolioRiskView,
  /**
   * Total account equity (USD, same basis as portfolioSummary.totalUsd);
   * omitted when unavailable
   */
  equityUsd: decimal.optional(),
  /**
   * Per-account metadata: the UI relies on it to tell "no positions" from
   * "never synced"
   */
  accounts: z.array(
    z.object({
      accountId: z.string(),
      exchange: exchangeId,
      simulated: z.boolean(),
      syncedAt: z.number().optional(),
      positions: z.number().int(),
    }),
  ),
  /**
   * Reason code when unreadable (e.g. no bound account); positions is always
   * empty when set
   */
  error: z.string().optional(),
});
export type PositionsSummaryResult = z.infer<typeof positionsSummaryResult>;

/**
 * Review: **one close action** (#781) — the multiple fills of one close
 * order, spanning multiple lots, merged into one row. Grouping rules in api's
 * lib/position-history.ts (`CLOSE_GROUP_KEY`). Since #1285 these are nested
 * in a position row (`PositionHistoryRow.closes`), not list rows themselves.
 */
export const positionCloseRow = z.object({
  /**
   * id of the group's earliest write-off row (stable, usable as a list key;
   * not a business primary key to look up by)
   */
  id: z.uuid(),
  exchange: exchangeId,
  marketType,
  symbol: z.string(),
  side: z.enum(['long', 'short']),
  simulated: z.boolean(),
  /** Total write-off quantity in the group */
  qty: decimal,
  /**
   * How many write-offs (fill × lot) this row merges; 1 = not split
   */
  parts: z.number().int().min(1),
  /**
   * Volume-weighted average entry price; the whole cell is omitted when the
   * group has a genesis lot (cost unknown)
   */
  entryPrice: decimal.optional(),
  /**
   * Volume-weighted average close price; omitted when the group has rows
   * force-written-off by reconciliation
   */
  closePrice: decimal.optional(),
  openedAt: z.number(),
  closedAt: z.number(),
  /** Holding duration (ms) */
  holdingMs: z.number().int(),
  /** Realized PnL (USD, net); omitted when `pnlBasis='unknown'` */
  realizedPnlUsd: decimal.optional(),
  /** Fees (USD) included in the net amount above */
  feeUsd: decimal.optional(),
  /**
   * Raw PnL of coin-margined options (#774): `realizedPnlUsd` is converted
   * from it by `pnlUsdRate` (the USD index price at close / delivery). All
   * three are present or absent together; the page uses them to label
   * "折算" (Converted), not lumping it with native USD PnL.
   */
  realizedPnlCcy: decimal.optional(),
  pnlCcy: z.string().optional(),
  pnlUsdRate: decimal.optional(),
  /**
   * See position_lot_closes.pnl_basis: unknown rows never enter statistics
   */
  pnlBasis: z.enum(['attributed', 'unknown']),
  /**
   * Lot source (external = built from another client, genesis = unknown
   * origin)
   */
  source: z.enum(['hoko', 'external', 'genesis']),
  /** Strategy attribution */
  templateId: z.uuid().optional(),
  /**
   * **How** this write-off happened:
   * - `fill`       — there's a real closing fill;
   * - `settlement` — option expiry delivery/exercise (PnL taken from the
   *                  exchange's booked value);
   * - `reconcile`  — the difference force-netted where the ledger exceeds the
   *                  snapshot (`pnlBasis` always unknown).
   *
   * The page must distinguish `reconcile` from the other two: it means "we
   * know it closed, not where", not a normal close. The three used to be
   * mixed, and users saw a row of "平仓价 —，盈亏 —" (Close price —, PnL —)
   * with no way to tell missing data from genuinely zero PnL.
   */
  closeKind: z.enum(['fill', 'settlement', 'reconcile']),
  /**
   * "Which order opened this lot / which order closed it" — the exchange side
   * only gives a round-trip summary of the netted position, while our ledger
   * is lot-level; these two ids are the thread tying it back to orders.
   *
   * All three omission cases are expressed truthfully: `genesis` lots have no
   * opening order, other-client fills can't be linked to local order rows,
   * and non-fill write-offs (delivery / forced netting) have no closing
   * order.
   */
  openOrderId: z.uuid().optional(),
  closeOrderId: z.uuid().optional(),
});
export type PositionCloseRow = z.infer<typeof positionCloseRow>;

/**
 * Where a review position's funding came from (#1285):
 * - `exchange` — the exchange's own per-position total (OKX positions-history
 *   / Bitget history-position, stored in exchange_position_history), paired
 *   by account + symbol + side + margin mode + open time;
 * - `ledger`   — no exchange record paired; summed from funding_payments over
 *   the holding window. Only used when no other position on the same account
 *   and symbol overlaps the window (bills carry no side or margin mode, so an
 *   overlap would mix two positions' money), and only when the local ledger
 *   already covered the account when the position opened;
 * - `unknown`  — neither works. Never guessed: the PnL then **excludes**
 *   funding and the page says so.
 */
export const positionFundingSource = z.enum(['exchange', 'ledger', 'unknown']);
export type PositionFundingSource = z.infer<typeof positionFundingSource>;

/**
 * Review: **one fully closed position** (#1285) — from the first open to the
 * holding returning to zero, within one (account, symbol, side, margin mode).
 * Derived from the local lot ledger (every exchange alike), not from the
 * exchanges' history endpoints; those only supply funding. Positions still
 * open don't appear.
 */
export const positionHistoryRow = z.object({
  /**
   * id of the position's first lot (stable list key and cursor tie-break;
   * not a business primary key)
   */
  id: z.uuid(),
  exchange: exchangeId,
  marketType,
  symbol: z.string(),
  side: z.enum(['long', 'short']),
  marginMode: z.enum(['cross', 'isolated']),
  simulated: z.boolean(),
  /** Total opened quantity (base) — equal to the total closed */
  qty: decimal,
  /** Volume-weighted entry price; omitted when any lot's cost is unknown */
  entryPrice: decimal.optional(),
  /**
   * Volume-weighted close price; omitted when any close has no price
   * (reconciliation force-close)
   */
  closePrice: decimal.optional(),
  openedAt: z.number(),
  /** Last close */
  closedAt: z.number(),
  holdingMs: z.number().int(),
  /**
   * `unknown` when **any** close in the position is unattributable (#781's
   * rule): half a result printed would be read as the whole trade
   */
  pnlBasis: z.enum(['attributed', 'unknown']),
  /**
   * Realized PnL (USD) = closing PnL + fees + funding — **without funding
   * when `fundingIncluded` is false**. Omitted when `pnlBasis='unknown'`.
   */
  realizedPnlUsd: decimal.optional(),
  /**
   * The breakdown behind realizedPnlUsd, all USD and **signed** (negative =
   * paid): `closingPnl` is price PnL before fees, `fee` is negative when
   * charged. `funding` is omitted for options (no funding exists) and when
   * unknown. Present exactly when realizedPnlUsd is.
   */
  pnlParts: z
    .object({
      closingPnl: decimal,
      fee: decimal,
      funding: decimal.optional(),
    })
    .optional(),
  /**
   * Whether realizedPnlUsd contains funding. False only for a perp whose
   * funding is unknown — the page must then say "不含资金费" rather than
   * show 0. Options: true (nothing to include).
   */
  fundingIncluded: z.boolean(),
  /** Perps only (omitted for options) */
  fundingSource: positionFundingSource.optional(),
  /** Coin-margined options' raw PnL, same contract as PositionCloseRow */
  realizedPnlCcy: decimal.optional(),
  pnlCcy: z.string().optional(),
  pnlUsdRate: decimal.optional(),
  /** Worst lot source in the position (genesis > external > hoko) */
  source: z.enum(['hoko', 'external', 'genesis']),
  /** Strategy attribution, when every lot shares one template */
  templateId: z.uuid().optional(),
  /** Opening order, when every lot was opened by the same order */
  openOrderId: z.uuid().optional(),
  /**
   * The position's close orders (one row per close action, #781), oldest
   * first — what the review listed as rows before #1285
   */
  closes: z.array(positionCloseRow),
  /**
   * Trade reasons (#1981), ascending by `at`: the position's own note
   * (`kind: 'position'`, anchored to a lot of this position — normally `id`)
   * and the notes of the orders that opened its lots (`open` for the order
   * of the first lot, `add` for later ones; a triggered plan order's note
   * comes through its claimed child order). Empty when there are none
   */
  notes: z.array(tradeNoteView),
});
export type PositionHistoryRow = z.infer<typeof positionHistoryRow>;

/**
 * Review statistics card. **Samples are fully closed positions** (#1285;
 * before, close orders — one position closed in three steps was three
 * samples). Only `pnlBasis='attributed'` positions are counted, and the
 * number of unattributable ones is returned to the page explicitly — filling
 * gaps with estimates would turn numbers like win rate into decoration.
 *
 * Statistics span **all** history (not the current page) and live accounts
 * only.
 */
export const positionHistoryStats = z.object({
  /** Positions counted */
  attributed: z.number().int(),
  /**
   * Positions excluded as unattributable (the page shows "另有 N 个仓位无法
   * 归因")
   */
  unattributed: z.number().int(),
  wins: z.number().int(),
  losses: z.number().int(),
  /** Win rate (%); omitted when attributed is 0, not 0% */
  winRatePct: z.number().optional(),
  /**
   * Cumulative realized PnL (USD): closing PnL + fees + **known** funding of
   * closed positions. Attributed closes inside an otherwise unattributable
   * position still count — that money is real even if the position's whole
   * result isn't.
   *
   * The three amounts here carry up to 8 decimals: the page truncates to
   * cents and shows the full value on hover / tap, so a few sub-cent option
   * round trips read "+$0.00" with "+$0.00315086" one tap away.
   */
  realizedPnlUsd: decimal,
  /**
   * Average win / average loss (USD, absolute); omitted when the
   * corresponding sample is empty
   */
  avgWinUsd: decimal.optional(),
  avgLossUsd: decimal.optional(),
  /** Average win / average loss; omitted when the denominator is 0 */
  payoffRatio: z.number().optional(),
  /**
   * Closed perp positions whose funding is unknown — their PnL above
   * excludes funding, and the page must say how many
   */
  fundingUnknown: z.number().int(),
});
export type PositionHistoryStats = z.infer<typeof positionHistoryStats>;

/**
 * Query parameters of `GET /positions/history` (cursor pagination, same
 * basis as perpListQuery)
 */
export const positionHistoryQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().max(128).optional(),
  /** Only one product type */
  marketType: marketType.optional(),
  /** Only one contract */
  symbol: z.string().max(64).optional(),
  /**
   * By **last close time** (the list's sort key; see historyRangeQuery). The
   * first page's stats follow the range too: the review cards read as "how
   * did I do in this period"
   */
  ...historyRangeQuery,
});
export type PositionHistoryQuery = z.infer<typeof positionHistoryQuery>;

export const positionHistoryResult = z.object({
  /** Closed positions, last close first */
  rows: z.array(positionHistoryRow),
  /**
   * Review statistics. **Only sent with the first page** (requests without a
   * cursor): statistics span all history (or the requested range),
   * independent of the page, and
   * recomputing the full aggregate for every page of infinite scroll is pure
   * waste. Omitted on later pages; the frontend reads the first page's.
   */
  stats: positionHistoryStats.optional(),
  /** Next-page cursor; omitted = last page (not "an error") */
  nextCursor: z.string().optional(),
  error: z.string().optional(),
});
export type PositionHistoryResult = z.infer<typeof positionHistoryResult>;
