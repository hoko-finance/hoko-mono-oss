import { tpslAnchorPrice } from '@hoko/schemas';

/**
 * The perp order panel's "estimation fill price" (effectivePrice) together
 * with **where it comes from**.
 *
 * The number and its source must come from the same set of branches (Issue
 * #464): the "自定义…" (Custom…) dialog header and footnote say "按{出处}（{价}）
 * 换算" (converted at {source} ({price})), and writing the branches in two
 * places makes them disagree — once a plan order without a trigger price fell
 * back to the last price while the label said "触发价" (trigger price); BBO
 * mode took the higher of the two bid/ask levels while the label said "最新价"
 * (last price).
 *
 * Definition (branch for branch the same as the original effectivePrice):
 * - Plan order: limit execution with an order price → order price; otherwise
 *   with a trigger price → trigger price (market execution approximates the
 *   fill area with the trigger price); neither → last price;
 * - BBO mode: the higher of the open-long / open-short levels (the same margin
 *   opens a smaller size, the conservative side); levels not read yet → last
 *   price;
 * - Limit family with an order price → order price; otherwise (including
 *   market) → last price.
 */
export type PerpPreviewAnchorFrom = 'order' | 'trigger' | 'bbo' | 'last';

export function perpPreviewAnchor(p: {
  plan: boolean;
  planLimit: boolean;
  bboMode: boolean;
  needsPrice: boolean;
  price: number;
  triggerPrice: number;
  bboBuy: number;
  bboSell: number;
  lastPrice: number;
}): { price: number; from: PerpPreviewAnchorFrom } {
  if (p.plan) {
    if (p.planLimit && p.price > 0) return { price: p.price, from: 'order' };
    if (p.triggerPrice > 0) return { price: p.triggerPrice, from: 'trigger' };
    return { price: p.lastPrice, from: 'last' };
  }
  if (p.bboMode) {
    const bbo = Math.max(p.bboBuy, p.bboSell);
    return bbo > 0
      ? { price: bbo, from: 'bbo' }
      : { price: p.lastPrice, from: 'last' };
  }
  if (p.needsPrice && p.price > 0) return { price: p.price, from: 'order' };
  return { price: p.lastPrice, from: 'last' };
}

/**
 * Anchor for "自定义…" (Custom…) TP/SL conversion (#977) — same definition as
 * the server's anchor at order time: `tpslAnchorPrice(side, orderPrice,
 * refPrice)`, min for buys, max for sells (why max for sells: see that
 * function's comment). Reference price: mark price on the main order path,
 * trigger price for plan orders.
 *
 * Doesn't reuse `perpPreviewAnchor`: that one is the price for **estimating
 * margin / openable size** (BBO mode takes the higher of the two, the
 * conservative side); here we need **where this order will fill**, taking
 * the side for the preview direction. The dialog used to convert with
 * `perpPreviewAnchor`: mark 99 000, buy limit 100 000 (marketable), SL placed
 * at 95 000 (−5% off 100 000); on order the server anchored at 99 000 → it
 * rested at 94 050.
 *
 * - Market order: last price (the server re-converts at the then-current
 *   mark price, explained in the footnote; anchor jitter is B3, a separate
 *   case);
 * - Limit family / BBO: order price (BBO takes the level for the side)
 *   converges with mark price via `tpslAnchorPrice`; when it converges to the
 *   mark price, the source says "标记价" (mark price). Without a mark price,
 *   use the order price;
 * - Plan order: limit execution converges with the trigger price (source then
 *   says "触发价" (trigger price)); market execution uses the trigger price.
 */
export type PerpTpslPreviewAnchorFrom = PerpPreviewAnchorFrom | 'mark';

export function perpTpslPreviewAnchor(p: {
  side: 'buy' | 'sell';
  plan: boolean;
  planLimit: boolean;
  bboMode: boolean;
  needsPrice: boolean;
  price: number;
  triggerPrice: number;
  bboBuy: number;
  bboSell: number;
  lastPrice: number;
  markPrice: number;
}): { price: number; from: PerpTpslPreviewAnchorFrom } {
  const converge = (
    order: number,
    orderFrom: PerpTpslPreviewAnchorFrom,
    reference: number,
    referenceFrom: PerpTpslPreviewAnchorFrom,
  ) => {
    const price = tpslAnchorPrice(p.side, order, reference);
    return { price, from: price === order ? orderFrom : referenceFrom };
  };
  if (p.plan) {
    if (p.planLimit && p.price > 0)
      return converge(p.price, 'order', p.triggerPrice, 'trigger');
    if (p.triggerPrice > 0) return { price: p.triggerPrice, from: 'trigger' };
    return { price: p.lastPrice, from: 'last' };
  }
  if (p.bboMode) {
    const bbo = p.side === 'buy' ? p.bboBuy : p.bboSell;
    return bbo > 0
      ? converge(bbo, 'bbo', p.markPrice, 'mark')
      : { price: p.lastPrice, from: 'last' };
  }
  if (p.needsPrice && p.price > 0)
    return converge(p.price, 'order', p.markPrice, 'mark');
  return { price: p.lastPrice, from: 'last' };
}
