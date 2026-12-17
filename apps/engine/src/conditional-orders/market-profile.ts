import type { PriceLimit, PrivateTradingClient } from '@hoko/exchange-adapters';
import type {
  ConditionalTrigger,
  InstrumentRef,
  LegTrigger,
} from '@hoko/schemas';
import type { AccountRow, MarketEnv } from '../lib/clients';
import type { PriceBus } from '../market-data/price-bus';
import type { BOOK_UNAVAILABLE } from './close-pricing';
import type {
  ConditionalRow,
  ExecOutcome,
  ExecuteCloseArgs,
  OrderRow,
} from './executor';
import { optionProfile } from './market-profiles/option';
import { perpProfile } from './market-profiles/perp';

/**
 * Per-market behavior of conditional orders (#1490).
 *
 * The close pipeline used to be written twice in executor.ts (option
 * `placeClose`, perp `placeClosePerp`) with the same skeleton — recoverAttempt
 * → position lookup → clear conflicts → recompute closeTarget in the lock →
 * reserved qty → grid → pricing → place — and the monitor branched on
 * `marketType` in a dozen places. Now there is **one** skeleton
 * (executor.placeClose) and every per-market difference is a hook or a field
 * of this profile, implemented once per market in market-profiles/.
 *
 * Rules for adding to it:
 * - only a behavior that genuinely differs **by market type** belongs here;
 *   "is this a supported market type at all" checks (option || perp) stay
 *   where they are;
 * - a hook never reorders the skeleton: the step order is the skeleton's
 *   (#530, pinned by tests/engine-source-guards.test.ts), a hook only decides
 *   what its own step does;
 * - differing behavior is never silently unified — two markets that do a step
 *   differently keep two implementations.
 */
export interface MarketProfile {
  readonly marketType: 'option' | 'perp';

  // ---------- Close pipeline (executor.placeClose) ----------

  /**
   * Prefix of the executor's close log lines that historically differed by
   * market (`[executor] perp leg abandoned in lock …`); ops grep these, keep
   * the rendered text identical
   */
  readonly closeLogTag: '' | 'perp ';
  /**
   * Which position side this leg protects and which side closes it. A halt
   * returns before the private client is even built (perp: side missing →
   * position_side_missing).
   */
  resolveSides(row: ConditionalRow): CloseSides | Halt;
  /**
   * The live position this close acts on; undefined = `no_position`
   * (fail-closed: no position found → no order)
   */
  pickPosition(
    positions: ClosePosition[],
    row: ConditionalRow,
    sides: CloseSides,
  ): ClosePosition | undefined;
  /**
   * Clear orders that would squeeze this close out of closable qty; runs
   * after the position lookup and **before** the in-lock closeTarget
   * recompute (what clearing reads back must be visible to it). Fail-open:
   * never throws, never blocks the close.
   */
  clearConflicts(ctx: CloseCtx): Promise<void>;
  /** Qty reserved by in-flight orders: closable = live position − this */
  reservedQty(ctx: CloseCtx): Promise<number>;
  /** Contract qty grid (lot step + minimum, in base) */
  qtyGrid(ctx: PricedCloseCtx): Promise<QtyGrid | Halt>;
  /**
   * Price the close and place it (write local pending → place → write back).
   * One hook because the price shape (book sweep / concession / band clamp /
   * true market) is only ever consumed by the same market's placement.
   */
  priceAndPlace(ctx: PricedCloseCtx, qty: number): Promise<ExecOutcome>;

  // ---------- Monitor ----------

  /**
   * failOrRetry: a `no_position` soft failure whose retries are exhausted —
   * `finalize` as position_gone, or `keep_monitoring` (back to active). The
   * why of the asymmetry is at the branch in monitor.failOrRetry.
   */
  readonly noPositionExhausted: 'finalize' | 'keep_monitoring';
  /**
   * Attached legs freeze the source's filled qty into spec.baseQty once the
   * source is terminal (see frozenBaseQtyFor)
   */
  readonly freezesBaseOnTerminalSource: boolean;
  /**
   * Fill re-anchoring aligns the rescaled trigger to the contract tickSize
   * (audit W-L5; see applyFillRescale)
   */
  readonly reanchorAlignsToContractTick: boolean;
  /**
   * Which side's open lots a position-level leg (no source order, no lot)
   * takes its breakeven fee basis from (see breakevenLotBasis); undefined =
   * unreadable, the fee falls back to the market's constant
   */
  positionLotSide(
    row: Pick<ConditionalRow, 'spec'>,
  ): 'long' | 'short' | undefined;
  /**
   * Whether a limit close's concession base is this trigger's price (see the
   * premiumBasePx comment in monitor.fire)
   */
  limitBaseFollowsTrigger(
    source: (ConditionalTrigger | LegTrigger)['source'] | undefined,
  ): boolean;
  /** Market-data subscriptions for this leg's trigger source */
  subscribeFeeds(
    feeds: FeedPorts,
    row: ConditionalRow,
    trigger: ConditionalTrigger | LegTrigger,
    marketEnv: MarketEnv,
    onTick: () => void,
  ): Array<() => void>;
  /** Current trigger-source price from the in-memory price bus */
  currentPrice(
    feeds: FeedPorts,
    row: ConditionalRow,
    trigger: ConditionalTrigger | LegTrigger,
    marketEnv: MarketEnv,
  ): number | undefined;
  /**
   * Is this child order on the closing side (TTL sweeper: only a close
   * order's expiry revives its protective leg)
   */
  isCloseChildOrder(o: Pick<OrderRow, 'side' | 'reduceOnly'>): boolean;
  /**
   * Breakeven ratchet inputs: round-trip fee % and the current price for the
   * "breakeven already crossed" check (undefined = not used by this market)
   */
  breakevenInputs(
    ports: BreakevenPorts,
    row: ConditionalRow,
  ): Promise<{ feePct: number; crossCheckPrice: number | undefined }>;
  /**
   * The breakeven line falls back to the entry price when it is already past
   * the current price (#728, optionBreakevenTrigger)
   */
  readonly breakevenClampsToEntry: boolean;
}

/**
 * Profile of a row by its market type. Spot never appears; if it does it is a
 * data error and falls back to option — same rule as executor.rowMarketType
 * (an option-chain lookup of a spot symbol is bound to miss and soft-fail,
 * safer than executing the wrong market type)
 */
export function marketProfileOf(row: {
  marketType: ConditionalRow['marketType'] | OrderRow['marketType'];
}): MarketProfile {
  return row.marketType === 'perp' ? perpProfile : optionProfile;
}

/** A hook stopping the close with this outcome */
export type Halt = { halt: ExecOutcome };

export function isHalt<T extends object>(v: T | Halt): v is Halt {
  return 'halt' in v;
}

export type ClosePosition = Awaited<
  ReturnType<PrivateTradingClient['getPositions']>
>[number];

export type CloseSides = {
  positionSide: 'long' | 'short';
  closeSide: 'buy' | 'sell';
};

export type QtyGrid = { step: number; minBase: number };

/**
 * The executor's I/O primitives the close hooks call. Bound by the executor
 * (`closeOps`) as late-bound calls to its own methods, so tests and smoke
 * scripts that wrap an executor method on the instance still intercept it.
 */
export interface CloseOps {
  /** `held`: false once the close lock is provably lost — stop cancelling */
  cancelSellConflicts(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    row: ConditionalRow,
    account: AccountRow,
    held?: () => boolean,
  ): Promise<number>;
  cancelSiblingCloseOrders(
    account: AccountRow,
    row: ConditionalRow,
    held?: () => boolean,
  ): Promise<number>;
  scanForeignSellReserved(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    accountId: string,
  ): Promise<number>;
  reservedCloseQty(
    accountId: string,
    symbol: string,
    marketType: 'option' | 'perp',
    side?: 'buy' | 'sell',
  ): Promise<number>;
  closeQtyGrid(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
    fallbackExpiryTs?: number,
  ): Promise<QtyGrid | undefined>;
  perpQtyGrid(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<(QtyGrid & { inverse: boolean }) | undefined>;
  book(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<
    | { bids: [string, string][]; asks: [string, string][] }
    | typeof BOOK_UNAVAILABLE
  >;
  bookTop(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
    side: 'bids' | 'asks',
  ): Promise<string | undefined | typeof BOOK_UNAVAILABLE>;
  priceBand(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<PriceLimit | undefined>;
  perpRefPx(
    ref: InstrumentRef,
    marketEnv: MarketEnv,
  ): Promise<string | undefined>;
  placeSell(
    client: PrivateTradingClient,
    args: ExecuteCloseArgs,
    ref: InstrumentRef,
    qty: number,
    px: string,
    tif: 'gtc' | 'ioc',
    posMarginMode?: 'cross' | 'isolated' | 'cash',
    priceRounding?: 'nearest' | 'down' | 'up',
  ): Promise<ExecOutcome>;
  placePerpCloseOrder(
    client: PrivateTradingClient,
    args: ExecuteCloseArgs,
    ref: InstrumentRef,
    qty: number,
    order: {
      side: 'buy' | 'sell';
      type: 'market' | 'limit';
      px?: string;
      tif: 'gtc' | 'ioc';
      marginMode: 'cross' | 'isolated';
      priceRounding?: 'down' | 'up';
    },
  ): Promise<ExecOutcome>;
}

/** What a close hook sees: everything known once the position is picked */
export type CloseCtx = {
  ops: CloseOps;
  client: PrivateTradingClient;
  ref: InstrumentRef;
  args: ExecuteCloseArgs;
  sides: CloseSides;
  pos: ClosePosition;
  /**
   * The close lock is still ours, as far as anyone knows (#1571): false once
   * a renewal found it lost. Conflict clearing checks it before each cancel —
   * a second closer holding the lock may have just placed the order the
   * next cancel would take down
   */
  held: () => boolean;
};

/** CloseCtx once closable qty is known and the market env is resolved */
export type PricedCloseCtx = CloseCtx & { marketEnv: MarketEnv };

/** The monitor's market-data reads the feed hooks use */
export type FeedPorts = {
  bus: Pick<
    PriceBus,
    'subscribeTicker' | 'subscribeIndex' | 'lastTicker' | 'lastIndex'
  >;
  /** Perp `mark` source price: mark, falling back to last (warn deduped) */
  markOrLast(
    symbol: string,
    ticker: { markPrice?: string; last?: string },
  ): number;
  /** Perp index price, gated on the index's own timestamp */
  perpIndexPrice(marketEnv: MarketEnv, ref: InstrumentRef): number | undefined;
};

/** The breakeven ratchet's reads the breakeven hooks dispatch to */
export type BreakevenPorts = {
  perpBreakevenFee(row: ConditionalRow): Promise<number>;
  optionBreakevenFee(row: ConditionalRow): Promise<number>;
  optionBreakevenMarkPrice(row: ConditionalRow): Promise<number | undefined>;
};
