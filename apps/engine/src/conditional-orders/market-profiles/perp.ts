import type { InstrumentRef } from '@hoko/schemas';
import { decStr } from '../../lib/util';
import { perpLimitCloseBandPx, perpLimitClosePrice } from '../close-pricing';
import type { ConditionalRow, ExecOutcome } from '../executor';
import type {
  BreakevenPorts,
  CloseCtx,
  ClosePosition,
  CloseSides,
  FeedPorts,
  Halt,
  MarketProfile,
  PricedCloseCtx,
  QtyGrid,
} from '../market-profile';

/**
 * Perp market profile (#1490): the perp side of the one close skeleton
 * (executor.placeClose) and of the monitor's per-market reads.
 *
 * Deliberate differences from the option profile on the close path:
 *
 * - **True market order + reduceOnly**: perps have a market parent order
 *   (IOC), and exchange-side reduce-only is a hard guarantee — the option
 *   machinery ("unconditionally cancel conflicting sells / foreign
 *   reservation scan / sweep the book") exists because "OKX options have no
 *   reduceOnly, so overselling = naked short", and isn't needed here:
 *   reduceOnly over the limit is at worst rejected/clamped by the exchange,
 *   and a rejection goes through the existing retry. Local in-flight
 *   **reduce-only** orders still count as reserved (reservedCloseQty) so
 *   multiple child-order generations of one leg don't overlap their
 *   targets — counting only reduceOnly is the audit H6 fix: counting the
 *   user's own plain limit sells too starved the SL forever in
 *   `nothing_closable` soft retries.
 * - **marginMode comes from the live position row** (cross/isolated,
 *   default cross, same definition as api's close path), never the option
 *   semantics 'cash' — that is the path by which 51010 recurs.
 * - **Qty grid comes from SWAP contract metadata** (lotSize/minTradeSize),
 *   not the option chain; inverse (coin-margined) contracts are rejected
 *   fail-closed along the whole chain (same check as api).
 * - No positionSide: same definition as api's close path; in hedge mode the
 *   adapter proves it from the position mode and reduceOnly+side (an
 *   established conclusion of audit round 13).
 */

type Trigger = Parameters<MarketProfile['currentPrice']>[2];
type Env = Parameters<MarketProfile['currentPrice']>[3];

// ---------- Close pipeline hooks ----------

function perpResolveSides(row: ConditionalRow): CloseSides | Halt {
  const spec = row.spec;
  /**
   * Side missing → **don't place** (audit 2026-09-03).
   *
   * It used to default to 'long', justified as "same default as position
   * selection (legacy rows)". But `positionSide` was introduced in the
   * **same commit** as perp platform-side conditional orders (schemas
   * Phase 0), and both creators (planRulesToSpecs / standalone
   * trailing order) write it unconditionally — no legacy perp leg lacks it,
   * so this default branch was dead from the day it landed.
   *
   * And should it ever come alive (dirty data / a hand-inserted row / some
   * future creator forgetting it), the cost is handling a short position
   * with long semantics: `closeSide` is reversed and position selection
   * filters on long too — at best no position is found, soft-failure retries
   * run out and it quietly closes out as `position_gone`, and the user's
   * short protection simply vanishes. Retrying won't fix a parameter error,
   * so retriable:false writes failed directly, making it audible on the panel
   * and in alerts instead of masquerading as "position gone".
   */
  const positionSide =
    spec.kind === 'tp' || spec.kind === 'sl' ? spec.positionSide : undefined;
  if (!positionSide) {
    console.error(
      `[ALERT][executor] perp leg missing positionSide id=${row.id} kind=${row.kind} symbol=${row.symbol}`,
    );
    return {
      halt: { ok: false, retriable: false, error: 'position_side_missing' },
    };
  }
  const closeSide =
    positionSide === 'long' ? ('sell' as const) : ('buy' as const);
  return { positionSide, closeSide };
}

/**
 * Live position check (fail-closed: no position found → no order). When
 * none is found (undefined → the skeleton's `no_position`):
 * Unlike options, report no_position as is and let the monitor close
 * out with perp semantics (soft-failure retries exhausted →
 * position_gone canceled; see failOrRetry): perps have no expiry
 * fallback, so "position gone but monitored forever" must be ended
 * explicitly
 */
function perpPickPosition(
  positions: ClosePosition[],
  row: ConditionalRow,
  sides: CloseSides,
): ClosePosition | undefined {
  const spec = row.spec;
  // When the spec carries marginMode (pinned by the creator), filter on
  // it: OKX allows cross + isolated to coexist on the same contract and
  // side, so taking the first position by symbol+side alone could reduce
  // the wrong mode's position. Absent (existing rows) keeps the
  // first-position behavior.
  const specMarginMode =
    spec.kind === 'tp' || spec.kind === 'sl' ? spec.marginMode : undefined;
  return positions.find(
    (p) =>
      p.ref.symbol === row.symbol &&
      p.side === sides.positionSide &&
      (specMarginMode === undefined || p.marginMode === specMarginMode) &&
      Number(p.quantity) > 0,
  );
}

async function perpClearConflicts(ctx: CloseCtx): Promise<void> {
  const { ops, args } = ctx;
  const { row, account } = args;
  /**
   * Before a whole-leg close, cancel close orders resting from sibling
   * legs in the same group (audit 2026-09-03, high severity): they are
   * reduceOnly too and count as reserved in `reservedCloseQty`, eating
   * closable qty down to 0 → `nothing_closable`, so the SL can't send a
   * single order for the whole TTL of the sibling's GTC order.
   * Same criterion as the `closedByGroup` deduction: only a ratio-100
   * whole leg may make its group give way; staged legs are independent
   * slices (see the cancelSiblingCloseOrders comment).
   */
  if (args.ratioPct >= 100 && row.groupId) {
    await ops.cancelSiblingCloseOrders(account, row, ctx.held);
  }
}

async function perpReservedQty(ctx: CloseCtx): Promise<number> {
  const { ops, args, sides } = ctx;
  // 'perp' counts only reduceOnly orders on the close side (audit H6; why:
  // see reservedCloseQty)
  return ops.reservedCloseQty(
    args.account.id,
    args.row.symbol,
    'perp',
    sides.closeSide,
  );
}

async function perpGridOf(ctx: PricedCloseCtx): Promise<QtyGrid | Halt> {
  const { ops, ref, marketEnv } = ctx;
  const grid = await ops.perpQtyGrid(ref, marketEnv);
  if (!grid) {
    return { halt: { ok: true, placed: false, reason: 'meta_unavailable' } };
  }
  if (grid.inverse) {
    // Creators already reject inverse contracts; reaching here can only
    // be dirty data — a parameter-type rejection, no retry
    return {
      halt: {
        ok: false,
        retriable: false,
        error: 'inverse_contract_not_supported',
      },
    };
  }
  return grid;
}

async function perpPriceAndPlace(
  ctx: PricedCloseCtx,
  qty: number,
): Promise<ExecOutcome> {
  const { ops, client, ref, args, pos, marketEnv } = ctx;
  const { row } = args;
  const { closeSide } = ctx.sides;
  const marginMode =
    pos.marginMode === 'isolated' ? ('isolated' as const) : ('cross' as const);
  // -- Pricing --
  if (args.execution.type === 'limit') {
    // Base price = this trigger price (passed in by monitor); paths with
    // no trigger context, such as crash recovery, approximate with the
    // current mark price — at trigger time the fill zone is right around
    // the trigger line
    let base = args.premiumBasePx;
    if (!base) {
      base = await ops.perpRefPx(ref, marketEnv);
      if (!base) {
        return { ok: false, retriable: true, error: 'no_reference_price' };
      }
    }
    const price = perpLimitClosePrice({
      base: Number(base),
      execution: args.execution,
      closeSide,
      row,
    });
    if (!(price > 0)) {
      return { ok: false, retriable: false, error: 'invalid_limit_price' };
    }
    // #1497: clamp into the exchange price band (why, and the inward
    // rounding: see perpLimitCloseBandPx). Band unreadable = unchanged
    const raw = decStr(price);
    const band = await ops.priceBand(ref, marketEnv);
    const { px, bandClamped, priceRounding } = perpLimitCloseBandPx({
      price: raw,
      closeSide,
      band,
    });
    if (bandClamped) {
      console.log(
        `[audit] perp limit close clamped to price band id=${row.id} kind=${row.kind} symbol=${row.symbol} side=${closeSide} base=${base} raw=${raw} px=${px} maxBuy=${band?.maxBuy ?? '-'} minSell=${band?.minSell ?? '-'}`,
      );
    }
    return ops.placePerpCloseOrder(client, args, ref, qty, {
      side: closeSide,
      type: 'limit',
      px,
      tif: 'gtc',
      marginMode,
      priceRounding,
    });
  }
  // Market execution: true market order + IOC (same definition as api's
  // market close); takes whatever fills, and the monitor retries the
  // remaining target qty if it doesn't fill completely
  return ops.placePerpCloseOrder(client, args, ref, qty, {
    side: closeSide,
    type: 'market',
    tif: 'ioc',
    marginMode,
  });
}

// ---------- Monitor hooks ----------

function perpRef(row: ConditionalRow): InstrumentRef {
  return { exchange: row.exchange, marketType: 'perp', symbol: row.symbol };
}

function perpSubscribeFeeds(
  feeds: FeedPorts,
  row: ConditionalRow,
  _trigger: Trigger,
  marketEnv: Env,
  onTick: () => void,
): Array<() => void> {
  // perp rows: last/mark/index all subscribe to the contract's own ticker —
  // the adapter merges mark and index prices into this one stream (separate
  // channels on OKX, the same frame on Bitget).
  // Dispatch on marketType first, then source — must never fall into the
  // option perpRefOf reverse path, nor use subscribeIndex: that subscribes
  // the underlying's **USD** index, whereas a perp needs its own contract's
  // index
  return [feeds.bus.subscribeTicker(marketEnv, perpRef(row), onTick)];
}

function perpCurrentPrice(
  feeds: FeedPorts,
  row: ConditionalRow,
  trigger: Trigger,
  marketEnv: Env,
): number | undefined {
  const ref = perpRef(row);
  if (trigger.source === 'index') return feeds.perpIndexPrice(marketEnv, ref);
  const ticker = feeds.bus.lastTicker(marketEnv, ref);
  if (!ticker) return undefined;
  // The mark source takes the mark price (falling back to last when mark
  // is missing, consistent with the existing perp basis); the last source
  // takes the last price. The book source family (bid/ask/…) only comes
  // in v2 — for now they read as no price, and the leg keeps monitoring
  // without triggering (the creating side shouldn't produce these
  // sources anyway)
  const price =
    trigger.source === 'mark'
      ? feeds.markOrLast(row.symbol, ticker)
      : trigger.source === 'last'
        ? Number(ticker.last)
        : 0;
  return price > 0 ? price : undefined;
}

/**
 * Perp breakeven inputs: the round-trip fee (#697). No "already crossed"
 * check: a perp round trip is ≈0.1%, and a first TP tier can't be that close
 */
async function perpBreakevenInputs(
  ports: BreakevenPorts,
  row: ConditionalRow,
): Promise<{ feePct: number; crossCheckPrice: number | undefined }> {
  return {
    feePct: await ports.perpBreakevenFee(row),
    crossCheckPrice: undefined,
  };
}

export const perpProfile: MarketProfile = {
  marketType: 'perp',
  closeLogTag: 'perp ',
  resolveSides: perpResolveSides,
  pickPosition: perpPickPosition,
  clearConflicts: perpClearConflicts,
  reservedQty: perpReservedQty,
  qtyGrid: perpGridOf,
  priceAndPlace: perpPriceAndPlace,
  // Perps have no contract-expiry final fallback (see monitor.failOrRetry)
  noPositionExhausted: 'finalize',
  freezesBaseOnTerminalSource: true,
  // Audit W-L5: perp legs align directionally to the contract tickSize
  reanchorAlignsToContractTick: true,
  // The declared side (protection-set legs always write it); a legacy row
  // without one can't name its lots
  positionLotSide: (row) =>
    row.spec.kind === 'tp' || row.spec.kind === 'sl'
      ? row.spec.positionSide
      : undefined,
  limitBaseFollowsTrigger: () => true,
  subscribeFeeds: perpSubscribeFeeds,
  currentPrice: perpCurrentPrice,
  // A perp short close is a buy, so the close direction is reduceOnly (perp
  // platform legs' child orders always carry it)
  isCloseChildOrder: (o) => o.reduceOnly === true,
  breakevenInputs: perpBreakevenInputs,
  breakevenClampsToEntry: false,
};
