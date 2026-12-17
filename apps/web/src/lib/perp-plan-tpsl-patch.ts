import type {
  AmendPerpPlanOrderTpslRequest,
  ExchangeId,
  PerpPlanOrder,
} from '@hoko/schemas';
import { snapToStep } from '@/lib/grid';
import { decStr } from '@/lib/perp-format';
import type { AccountScoped } from '@/lib/trade-account';

/**
 * The submit computation of a plan order's attached TP/SL amend
 * (`POST /perps/plan-orders/tpsl/amend`), shared by `AmendPlanTpslDialog` and
 * the chart's direct submit (#1665) — the same move #1664 made for resting
 * orders (`perp-order-tpsl-patch.ts`): one copy, so the dialog and the chart
 * can't drift on which legs count as changed or how prices snap.
 *
 * The request carries trigger prices only (no execution / order price): an
 * added leg's source and market execution are filled in by the server
 * (`amendPerpPlanOrderTpsl`), an existing leg keeps its own. An empty input
 * means "leave this side alone" — the endpoint can amend and add, never
 * delete.
 */

type PlanTpslOrder = Pick<
  PerpPlanOrder,
  'planOrderId' | 'symbol' | 'tpTriggerPrice' | 'slTriggerPrice'
> & { accountId: string };

export interface PlanTpslPatch {
  snappedTp: number;
  snappedSl: number;
  changedTp: boolean;
  changedSl: boolean;
  /** Nothing to send */
  invalid: boolean;
  /** An input differs from the order's own value (before snapping) */
  dirty: boolean;
  /** Present when there is something to send */
  req?: AccountScoped<AmendPerpPlanOrderTpslRequest>;
}

/**
 * `tp` / `sl` are the raw inputs ('' = leave alone); `tickSize` 0 = grid
 * unknown (prices go as typed). Snapping is to the nearest step, same as
 * `AmendPlanOrderDialog`; the server then aligns each leg outward (TP toward
 * profit, SL toward loss) before judging direction
 */
export function planTpslPatch(args: {
  order: PlanTpslOrder;
  exchange: ExchangeId;
  tp: string;
  sl: string;
  tickSize: number;
  priceDp: number;
}): PlanTpslPatch {
  const { order: o, tickSize, priceDp } = args;
  const snapPx = (v: string) => {
    const n = Number(v);
    return n > 0 && tickSize > 0 ? snapToStep(n, tickSize, priceDp) : n;
  };
  const snappedTp = snapPx(args.tp);
  const snappedSl = snapPx(args.sl);
  /**
   * An added leg (previously absent) counts as a change once a positive
   * number is filled; an existing leg must differ from the original
   */
  const changedTp =
    snappedTp > 0 &&
    (o.tpTriggerPrice === undefined || snappedTp !== Number(o.tpTriggerPrice));
  const changedSl =
    snappedSl > 0 &&
    (o.slTriggerPrice === undefined || snappedSl !== Number(o.slTriggerPrice));
  const invalid = !changedTp && !changedSl;
  const dirty =
    args.tp !== (o.tpTriggerPrice ?? '') ||
    args.sl !== (o.slTriggerPrice ?? '');
  return {
    snappedTp,
    snappedSl,
    changedTp,
    changedSl,
    invalid,
    dirty,
    ...(invalid
      ? {}
      : {
          req: {
            exchange: args.exchange,
            accountId: o.accountId,
            symbol: o.symbol,
            planOrderId: o.planOrderId,
            ...(changedTp
              ? { takeProfitTriggerPrice: decStr(snappedTp, priceDp || 8) }
              : {}),
            ...(changedSl
              ? { stopLossTriggerPrice: decStr(snappedSl, priceDp || 8) }
              : {}),
          },
        }),
  };
}

/**
 * The chart's one-leg change: `side` moved (or added) to `price`, the other
 * side left as the order has it — the dialog's request with one input
 * changed
 */
export function planTpslLegRequest(args: {
  order: PlanTpslOrder;
  exchange: ExchangeId;
  side: 'tp' | 'sl';
  price: string;
  tickSize: number;
  priceDp: number;
}): AccountScoped<AmendPerpPlanOrderTpslRequest> | undefined {
  const { order: o, side, price } = args;
  return planTpslPatch({
    order: o,
    exchange: args.exchange,
    tp: side === 'tp' ? price : (o.tpTriggerPrice ?? ''),
    sl: side === 'sl' ? price : (o.slTriggerPrice ?? ''),
    tickSize: args.tickSize,
    priceDp: args.priceDp,
  }).req;
}
