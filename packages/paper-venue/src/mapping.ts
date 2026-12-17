/**
 * Paper rows → the `@hoko/schemas` / adapter shapes the existing sync code
 * already consumes (#1898).
 *
 * The target is **what the OKX adapter returns** for the same event, field
 * by field, because api's sync (`syncPerpActivity`, claim-orders, the lot
 * ledger) was written against those shapes:
 *
 * - Ids: `orderId` = the paper order row id; `fillId` = the deterministic
 *   paper fill id. Quantities in coins (contractMultiplier is 1 on paper).
 * - A **triggered** TP/SL leg or plan order reads as the venue's "child
 *   order": empty `clientOrderId`, `algoClientOrderId` = the Hoko id it
 *   descends from (the entry order's for an attached leg — OKX's
 *   `attachAlgoClOrdId` convention — the plan order's own for a plan
 *   order), `kind: 'trigger'`, `triggerLeg` set. That is exactly the claim
 *   key claim-orders looks up, so a stop that fired on paper is claimed
 *   back the same way an OKX one is.
 * - Untriggered legs / plan orders are not orders: they appear only through
 *   `getOpenConditionalOrders` (plan) and `getPositionTpsl` /
 *   `getAttachedTpslState` (legs).
 * - Fees are positive = charged (the adapters' unified convention).
 */

import type { ConditionalOrder } from '@hoko/exchange-adapters';
import {
  PAPER_COIN_CURRENCIES,
  type PaperCoinCurrency,
} from '@hoko/paper-exchange';
import {
  type Fill,
  type NormalizedRejectReason,
  type Order,
  PERP_RULES_DEFAULT_TRIGGER_SOURCE,
  type PositionTpslLeg,
} from '@hoko/schemas';

/**
 * Trigger source for a trigger row that carries none. Not reachable from
 * PaperTradingClient's own writes (plan orders and TP/SL legs always store
 * one, `triggerSourceOf`), so this only shapes a row written some other
 * way. It reads as **last**, the source such rows have always mapped to;
 * taken from the shared defaults (#1480, `tpsl-trigger-defaults.ts`) rather
 * than a local literal so there is one place where "no source means last"
 * is written (`tests/tpsl-trigger-defaults.test.ts` keeps it that way).
 */
const MISSING_TRIGGER_SOURCE = PERP_RULES_DEFAULT_TRIGGER_SOURCE;

import { formatDecimal } from '@hoko/schemas';
import { paperRef, perpRef } from './market';
import type { StoredPaperFill, StoredPaperOrder } from './store';

const dec = (n: number) => formatDecimal(n);

/** Whether a row reads as an order (vs. a resting conditional). */
export function isOrderView(o: StoredPaperOrder): boolean {
  return o.kind === 'regular' || o.triggeredAt !== null;
}

/** Reject codes the paper venue writes into `status_reason`. */
const REJECT_REASONS: Record<string, NormalizedRejectReason> = {
  insufficient_margin: 'INSUFFICIENT_BALANCE',
  invalid_leverage: 'LEVERAGE_EXCEEDED',
  leverage_exceeds_tier: 'LEVERAGE_EXCEEDED',
  insufficient_depth: 'MAX_SIZE_EXCEEDED',
  empty_book: 'MAX_SIZE_EXCEEDED',
  notional_cap: 'MAX_SIZE_EXCEEDED',
  reduce_only_no_position: 'REDUCE_ONLY_CONFLICT',
};

export function toSchemaOrder(
  o: StoredPaperOrder,
  /** Client order id of the parent (attached legs); see the header */
  parentClientOrderId?: string,
): Order {
  const triggered = o.kind !== 'regular';
  const algoClientOrderId = !triggered
    ? undefined
    : o.kind === 'attached_tpsl'
      ? parentClientOrderId
      : o.clientOrderId;
  const reject =
    o.status === 'rejected'
      ? (REJECT_REASONS[o.statusReason ?? ''] ?? 'UNKNOWN')
      : undefined;
  return {
    ref: paperRef(o.source, o.symbol, o.marketType),
    orderId: o.id,
    clientOrderId: triggered ? '' : o.clientOrderId,
    side: o.side,
    type: o.orderType,
    ...(o.price !== null ? { price: dec(o.price) } : {}),
    quantity: dec(o.quantity ?? o.filledQuantity),
    filledQuantity: dec(o.filledQuantity),
    ...(o.avgFillPrice !== null ? { avgFillPrice: dec(o.avgFillPrice) } : {}),
    status: o.status,
    ...(reject ? { rejectReason: reject } : {}),
    reduceOnly: o.reduceOnly,
    marginMode: o.marginMode,
    createdTs: (o.triggeredAt ?? o.createdAt).getTime(),
    updatedTs: o.updatedAt.getTime(),
    ...(algoClientOrderId ? { algoClientOrderId } : {}),
    kind: triggered ? 'trigger' : 'normal',
    ...(o.tpslRole ? { triggerLeg: o.tpslRole } : {}),
  };
}

export function toSchemaFill(
  f: StoredPaperFill,
  order: StoredPaperOrder | undefined,
): Fill {
  const regular = order?.kind === 'regular';
  const currency = fillCurrency(f);
  return {
    ref: paperRef(f.source, f.symbol, f.marketType),
    fillId: f.id,
    orderId: f.orderId,
    ...(regular && order ? { clientOrderId: order.clientOrderId } : {}),
    side: f.side,
    price: dec(f.price),
    quantity: dec(f.qty),
    fee: dec(f.fee),
    feeCurrency: currency,
    liquidity: f.liquidity,
    ...(order ? { kind: regular ? 'normal' : 'trigger' } : {}),
    // Same rule as the OKX mapping: only a fill that realized something
    // carries it (an opening fill's 0 would read as "closed at no PnL")
    ...(f.realizedPnl !== 0
      ? { realizedPnl: dec(f.realizedPnl), realizedPnlCurrency: currency }
      : {}),
    ts: f.ts.getTime(),
  };
}

/**
 * Currency a fill's fee and PnL are in: USDT for perps, the settlement coin
 * for options (epic #1997).
 */
function fillCurrency(f: Pick<StoredPaperFill, 'marketType' | 'symbol'>) {
  return f.marketType === 'option'
    ? (paperOptionCurrencyOf(f.symbol) ?? 'USDT')
    : 'USDT';
}

/**
 * Settlement coin of a paper option from its unified symbol
 * (`BTC-25DEC26-50000-C` → BTC). Paper trades only coin-margined options
 * (`toPaperOptionInstrument`), whose settlement coin **is** the
 * underlying — the first segment. Stored rows carry no currency column;
 * the instrument meta (`optionSettleCurrency`) is the source when it is at
 * hand, this is for rows read back without it.
 */
export function paperOptionCurrencyOf(
  symbol: string,
): PaperCoinCurrency | null {
  const head = symbol.split('-')[0]?.toUpperCase() ?? '';
  return (PAPER_COIN_CURRENCIES as readonly string[]).includes(head)
    ? (head as PaperCoinCurrency)
    : null;
}

const DIRECTION = { rise: 'risesTo', fall: 'fallsTo' } as const;

export function toConditionalOrder(o: StoredPaperOrder): ConditionalOrder {
  const status: ConditionalOrder['status'] =
    o.triggeredAt !== null
      ? 'triggered'
      : o.status === 'canceled' || o.status === 'expired'
        ? 'canceled'
        : o.status === 'rejected'
          ? 'failed'
          : 'active';
  return {
    ref: perpRef(o.source, o.symbol),
    conditionalOrderId: o.id,
    clientOrderId: o.clientOrderId,
    status,
    request: {
      ref: perpRef(o.source, o.symbol),
      side: o.side,
      quantity: dec(o.quantity ?? 0),
      trigger: {
        source: o.triggerSource ?? MISSING_TRIGGER_SOURCE,
        price: dec(o.triggerPrice ?? 0),
        direction: DIRECTION[o.triggerDirection ?? 'rise'],
      },
      execution: {
        type: o.orderType,
        ...(o.price !== null ? { price: dec(o.price) } : {}),
      },
      reduceOnly: o.reduceOnly,
      marginMode: o.marginMode,
      clientOrderId: o.clientOrderId,
    },
    createdTs: o.createdAt.getTime(),
  };
}

/**
 * One attached leg of a filled (or partly filled) entry order, as a
 * position-level protection leg. The protection order id is the **entry
 * order's** id, shared by its TP and SL — the OKX shape (one algo order,
 * two legs), which is what amendPositionTpsl / cancelPositionTpsl address.
 * `scope: 'order'`: the leg covers what that entry filled, not the whole
 * position (#1016's carrier gate lets that kind coexist with platform legs).
 */
export function toPositionTpslLeg(
  leg: StoredPaperOrder,
  parent: StoredPaperOrder,
): PositionTpslLeg {
  const qty = Math.min(
    leg.quantity ?? parent.filledQuantity,
    parent.filledQuantity,
  );
  return {
    leg: leg.tpslRole === 'tp' ? 'takeProfit' : 'stopLoss',
    orderId: parent.id,
    triggerPrice: dec(leg.triggerPrice ?? 0),
    source: leg.triggerSource ?? MISSING_TRIGGER_SOURCE,
    execution: leg.orderType,
    ...(leg.orderType === 'limit' && leg.price !== null
      ? { orderPrice: dec(leg.price) }
      : {}),
    quantity: dec(qty),
    clientOrderId: parent.clientOrderId,
    createdTs: leg.createdAt.getTime(),
    scope: 'order',
  };
}
