/**
 * Ordering by loss amount (#1972): the order panel's and the market
 * popover's "亏损额" (Loss) size unit. The user types how much the stop may
 * lose; the stop sits at the trade settings' stop percent (`trade:v1`
 * `draftRisk.costPct`, ROE −X% = losing X% of the margin) and the size is
 * worked back from it:
 *
 *   stop distance = reference price × X% ÷ leverage
 *   size          = loss ÷ stop distance (floored to the lot by the caller)
 *
 * Fees: not counted unless the trade settings' "止损亏损额含手续费" switch is
 * on (#2226, `draftRisk.includeFees`), then the open and close fees at the
 * account's taker rate are part of the loss (`lossPerUnit`) — the same
 * basis as the chart draft line's loss-amount sizing (#1819). Slippage is
 * never counted. The reference price is whatever the panel converts every
 * other unit at (limit price / trigger / last).
 *
 * Kept free of React and of the chart modules: perp-qty-unit imports it,
 * and that one is imported by the repo-root tests through relative paths.
 */

import {
  estimatePerpRisk,
  PERP_NEW_RULE_DEFAULTS,
  PERP_RULES_DEFAULT_TRIGGER_SOURCE,
  type PerpAdhocTemplateCreate,
  tpslAnchorPrice,
} from '@hoko/schemas';
import { t } from '../i18n';
import { floorToStep } from './grid';
import { triggerFromPct } from './position-tpsl-rules';
import { fmtPrice } from './price-format';

/**
 * Why the ATR stop has no distance right now: the candles are still loading
 * (or too old to trust), couldn't be read, or are fewer than the length
 */
export type AtrUnready = 'loading' | 'failed' | 'short';

/**
 * A stop set by ATR (#2514): multiple × ATR(length) on the interval's closed
 * candles. `changePct` is that distance as a price move in % (of the last
 * closed price) — the form the one-off strategy carries, so nothing below
 * the web had to learn about ATR. It holds still for a whole bar.
 */
export interface AtrStop {
  mult: number;
  length: number;
  interval: string;
  /** undefined = not available, `unready` says why: no order goes out */
  changePct: number | undefined;
  unready?: AtrUnready;
}

/**
 * The trade settings' stop distance, whichever way it's set: a number is the
 * stop percent (ROE −X%, a price move of X% ÷ leverage), an object the ATR
 * stop, which the leverage doesn't move. Every "stop percent" below takes
 * either, so the panel, the popover and the chart can't disagree
 */
export type StopPct = number | AtrStop;

/** The stop as a price move in % (unrounded); undefined when unknown */
function stopMovePct(stop: StopPct, leverage: number): number | undefined {
  if (typeof stop !== 'number')
    return stop.changePct !== undefined && stop.changePct > 0
      ? stop.changePct
      : undefined;
  return stop > 0 && leverage > 0 ? stop / leverage : undefined;
}

/** "1.5×ATR(14, 1h)" */
export function atrStopText(
  stop: Pick<AtrStop, 'mult' | 'length' | 'interval'>,
): string {
  return `${stop.mult}×ATR(${stop.length}, ${stop.interval.toLowerCase()})`;
}

/** The setting as the notes and tips name it: "止损百分比 50%" / "止损 1.5×ATR(14, 1h)" */
export function stopPctText(stop: StopPct): string {
  return typeof stop === 'number'
    ? t('perp-loss-stop-margin-v0', { v0: `${stop}%` })
    : t('perp-loss-stop-atr-v0', { v0: atrStopText(stop) });
}

/**
 * The setting's part of an order's idempotency signature. The ATR's current
 * distance is left out on purpose: it moves by itself when a bar closes, and
 * a timeout retry under a new key would be a second real order (the same
 * rule as signing what was typed, not what it converts to)
 */
export function stopPctKey(stop: StopPct): string {
  return typeof stop === 'number' ? String(stop) : atrStopText(stop);
}

/** Why an ATR stop can't be worked out (undefined = it can) */
export function atrUnreadyText(stop: StopPct): string | undefined {
  if (typeof stop === 'number' || stop.changePct !== undefined)
    return undefined;
  if (stop.unready === 'short')
    return t('perp-loss-atr-short-v0', { v0: atrStopText(stop) });
  return stop.unready === 'failed'
    ? t('perp-loss-atr-failed')
    : t('perp-loss-atr-loading');
}

/**
 * The SL at ROE −`costPct`% from `anchor` (unsnapped). The one conversion
 * for "stop percent → stop price", shared by the draft line (#1819) and the
 * loss unit; it is the editor's ROE ↔ price conversion (triggerFromPct):
 * entry × (1 + dir × roi / (100 × lev)).
 */
export function costPctStopPrice(args: {
  side: 'buy' | 'sell';
  anchor: number;
  leverage: number;
  costPct: StopPct;
}): number | undefined {
  const { anchor, leverage, costPct } = args;
  if (typeof costPct !== 'number') {
    const move = stopMovePct(costPct, leverage);
    if (!(anchor > 0) || move === undefined) return undefined;
    const atrPx = anchor * (1 - ((args.side === 'buy' ? 1 : -1) * move) / 100);
    return atrPx > 0 ? atrPx : undefined;
  }
  if (!(anchor > 0) || !(leverage > 0) || !(costPct > 0)) return undefined;
  // Unrounded (dp 12): any tick rounding is the caller's
  const px = Number(
    triggerFromPct(
      { entry: anchor, lev: leverage, qty: 0, long: args.side === 'buy' },
      'roi',
      String(-costPct),
      12,
    ),
  );
  return px > 0 ? px : undefined;
}

/**
 * How far the stop sits from `price` (same both sides: ROE is symmetric);
 * 0 when it can't be worked out (price / leverage / percent unknown)
 */
export function lossStopDistance(
  price: number,
  leverage: number,
  stopPct: StopPct,
): number {
  const sl = costPctStopPrice({
    side: 'buy',
    anchor: price,
    leverage,
    costPct: stopPct,
  });
  return sl === undefined ? 0 : price - sl;
}

/**
 * What one unit of base size loses when the stop at `stop` fills after an
 * entry at `entry`: the price move, plus — when `feeRate` is given (#2226,
 * the fee-inclusive switch) — the open fee on `entry` and the close fee on
 * `stop`, **both at the taker rate** (user, 2026-12-12: the stop closes as
 * a taker, and a limit entry can fill as one too; a maker rate would
 * understate the fee and let the real loss pass the amount). The one place
 * the loss-amount sizes divide by, so the draft line, the chart pick and
 * the "亏损额" unit agree; 0 when entry and stop coincide
 */
export function lossPerUnit(
  entry: number,
  stop: number,
  feeRate?: number,
): number {
  const move = Math.abs(entry - stop);
  if (!(move > 0)) return 0;
  const f = feeRate !== undefined && feeRate > 0 ? feeRate : 0;
  return move + (entry + stop) * f;
}

/**
 * The fee-inclusive "亏损额" unit's stop for the fee (#2226): the unit has
 * no side, so the close fee is taken at the **short** side's stop (above
 * the price, the larger notional) — the size can only come out a hair
 * small, never let the loss pass the amount
 */
function unitLossPerUnit(
  price: number,
  leverage: number,
  stopPct: StopPct,
  feeRate: number | undefined,
): number {
  const d = lossStopDistance(price, leverage, stopPct);
  return d > 0 ? lossPerUnit(price, price + d, feeRate) : 0;
}

/**
 * Loss amount → base size (unsnapped); 0 when it can't convert — never a
 * fallback number: the caller's block stops the order then
 */
export function perpQuantityForLoss(args: {
  loss: number;
  price: number;
  leverage: number;
  stopPct: StopPct;
  /** Counted only when given (the fee-inclusive switch, #2226) */
  feeRate?: number | undefined;
}): number {
  if (!(args.loss > 0)) return 0;
  const per = unitLossPerUnit(
    args.price,
    args.leverage,
    args.stopPct,
    args.feeRate,
  );
  return per > 0 ? args.loss / per : 0;
}

/** Base size → the loss its stop would take; 0 when it can't convert */
export function perpLossForQuantity(args: {
  quantity: number;
  price: number;
  leverage: number;
  stopPct: StopPct;
  feeRate?: number | undefined;
}): number {
  if (!(args.quantity > 0)) return 0;
  return (
    args.quantity *
    unitLossPerUnit(args.price, args.leverage, args.stopPct, args.feeRate)
  );
}

/**
 * Decimals of the change % written into the strategy. Rounded **down**: the
 * stop lands a hair nearer the entry than X% ÷ leverage, so the loss never
 * exceeds the amount typed (the server then aligns the trigger to the tick,
 * away from the entry — at most one tick)
 */
const STOP_CHANGE_DP = 6;

/**
 * The stop as a price change % (X ÷ leverage), or undefined when there's no
 * usable leverage / percent.
 *
 * Why a change % rather than the ROE rule the user decided on (ROE −X%):
 * `POST /templates/adhoc` refuses ROE / PnL bases (`sizing_required`: the
 * one-off strategy has no order parameters to convert them with), and this
 * change is web-only. At the order's own leverage the two are the same
 * stop, measured from the same anchor. An ATR stop (#2514) is a change %
 * to begin with.
 */
export function lossStopChangePct(
  stopPct: StopPct,
  leverage: number,
): string | undefined {
  const move = stopMovePct(stopPct, leverage);
  if (move === undefined) return undefined;
  const f = 10 ** STOP_CHANGE_DP;
  const v = Math.floor(move * f + 1e-9) / f;
  if (!(v > 0)) return undefined;
  return v.toFixed(STOP_CHANGE_DP).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * The take profit as a price change % (#1974): the stop's change (already
 * floored, `lossStopChangePct`) × the trade settings' reward:risk
 * (`draftRisk.rewardRisk`), floored to the same 6 decimals. Built on the
 * floored stop rather than X ÷ leverage itself so the two legs keep the
 * ratio the user set as nearly as the decimals allow; floored, the TP lands
 * a hair nearer the entry, never past the ratio
 */
export function lossTpChangePct(
  stopPct: StopPct,
  leverage: number,
  rewardRisk: number,
): string | undefined {
  const sl = lossStopChangePct(stopPct, leverage);
  if (sl === undefined || !(rewardRisk > 0)) return undefined;
  const f = 10 ** STOP_CHANGE_DP;
  const v = Math.floor(Number(sl) * rewardRisk * f + 1e-6) / f;
  if (!(v > 0)) return undefined;
  return v.toFixed(STOP_CHANGE_DP).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * The one-off strategy an order under the loss unit carries: one stop and
 * one take profit, each closing 100%, at the new-rule defaults (#1630: the
 * SL on mark price + market, the TP on last price + limit at its trigger).
 * The TP was added by #1974 (user, 2026-12-04: "亏损额单位下所有的单都按盈
 * 亏比带止盈"; #1972 carried the stop alone). The order panel, the market
 * popover and the chart's right-click / ⊕ orders all build it here, so the
 * same percent, leverage and ratio give the same rules byte for byte and
 * the server's adhoc dedupe reuses one row instead of spending the 200 /
 * 24h quota (`adhoc-template-quota.ts`).
 *
 * One SL + one TP, both whole-order: on OKX and Bitget an ordinary order
 * then carries them as the exchange's own attached TP/SL (Bitget's two legs
 * on one order); a plan order's ride on the platform where the exchange
 * can't attach them (Bitget, see the chart pick confirm).
 */
export function lossStopTemplate(
  stopPct: StopPct,
  leverage: number,
  rewardRisk: number,
): PerpAdhocTemplateCreate | undefined {
  const value = lossStopChangePct(stopPct, leverage);
  const tp = lossTpChangePct(stopPct, leverage, rewardRisk);
  if (value === undefined || tp === undefined) return undefined;
  return {
    rules: [
      {
        kind: 'fixed',
        side: 'sl',
        basis: 'change',
        value,
        ratio: '100',
        exec: PERP_NEW_RULE_DEFAULTS.sl.fixed.exec,
      },
      {
        kind: 'fixed',
        side: 'tp',
        basis: 'change',
        value: tp,
        ratio: '100',
        exec: PERP_NEW_RULE_DEFAULTS.tp.fixed.exec,
      },
    ],
    // No trailing rule: the strategy-level type is only the fallback, each
    // side's own type is what triggers it
    triggerPriceType: PERP_RULES_DEFAULT_TRIGGER_SOURCE,
    tpTriggerPriceType: PERP_NEW_RULE_DEFAULTS.tp.fixed.src,
    slTriggerPriceType: PERP_NEW_RULE_DEFAULTS.sl.fixed.src,
  };
}

/**
 * Why one side's loss-unit order can't carry its legs (#1976) — the single
 * verdict for the order panel, the market popover and the chart's orders:
 * - `no-leverage`: the change % can't be worked out (leverage not read);
 * - `atr-unready`: an ATR stop whose candles aren't read / are too few;
 * - `sl-beyond-zero`: an ATR stop of 100% or more, below a long's zero;
 * - `beyond-liquidation`: an ATR stop the position would be liquidated
 *   before (`atrStopBeyondLiq`), isolated margin only;
 * - `tp-beyond-zero`: a short whose take profit needs the price to fall 100%
 *   or more (stop percent ÷ leverage × reward:risk ≥ 100: 50% at 1x with R:R
 *   2, 80% at 2x with 2.5, 50% at 5x with 10). Its TP price is ≤ 0; the
 *   strategy still builds (`lossStopTemplate` has no side, and the adhoc
 *   schema bounds only the SL), and the server then refuses the whole order
 *   (`trigger_beyond_zero`) — after the form had shown "TP 0" or blamed the
 *   leverage for both sides. Only the short is blocked: the long's TP is up.
 *
 * A TP that is positive but under one tick (floored to 0 server-side) isn't
 * judged here: it needs a fall within a tick of 100%, and the server still
 * fails closed on it.
 */
export type LossLegsBlock =
  | 'atr-unready'
  | 'no-leverage'
  | 'sl-beyond-zero'
  | 'tp-beyond-zero'
  | 'beyond-liquidation';

interface LossLegsArgs {
  side: 'buy' | 'sell';
  stopPct: StopPct;
  leverage: number;
  rewardRisk: number;
  /**
   * Only an ATR stop is checked against it. Absent counts as isolated: a
   * caller that forgets it blocks a stop past liquidation rather than
   * letting it out
   */
  marginMode?: 'cross' | 'isolated';
}

/**
 * An ATR stop at or past the estimated liquidation price (#2514). The stop
 * percent is capped at 80% of the margin to stay inside it; an ATR distance
 * has no such cap — 1.5 × ATR(4h) is ~70% of the margin at 20x already. The
 * same estimate as the draft line's guard (draft-risk.ts); it depends on
 * neither the price nor the size, hence the 100. The stop percent isn't
 * judged here: its orders behave as they did before
 */
export function atrStopBeyondLiq(args: {
  side: 'buy' | 'sell';
  stopPct: StopPct;
  leverage: number;
}): boolean {
  if (typeof args.stopPct === 'number') return false;
  const move = stopMovePct(args.stopPct, args.leverage);
  const r = estimatePerpRisk({
    price: 100,
    quantity: 1,
    leverage: args.leverage,
    side: args.side,
  });
  return (
    move !== undefined &&
    r !== null &&
    move >= Math.abs(100 - r.liquidationPrice) - 1e-9
  );
}

/**
 * Under cross margin a stop past the estimate isn't blocked (the real price
 * moves with the account's equity) but the confirm dialogs and hints say so.
 * undefined = nothing to say
 */
export function atrLiqWarning(
  args: LossLegsArgs & { price: number; tick: string | undefined },
): string | undefined {
  if (args.marginMode !== 'cross' || !atrStopBeyondLiq(args)) return undefined;
  const r = estimatePerpRisk({
    price: args.price,
    quantity: 1,
    leverage: args.leverage,
    side: args.side,
  });
  return r
    ? t('perp-chart-draft-risk-beyond-liq-cross-v0', {
        v0: fmtPrice(r.liquidationPrice, args.tick),
      })
    : undefined;
}

export function lossLegsBlock(args: LossLegsArgs): LossLegsBlock | undefined {
  const atr = typeof args.stopPct !== 'number';
  if (atrUnreadyText(args.stopPct) !== undefined) return 'atr-unready';
  // An ATR stop has a price without the leverage, but not the check against
  // the liquidation price below
  if (!(args.leverage > 0)) return 'no-leverage';
  const tp = lossTpChangePct(args.stopPct, args.leverage, args.rewardRisk);
  if (tp === undefined) return 'no-leverage';
  if (
    atr &&
    args.side === 'buy' &&
    Number(lossStopChangePct(args.stopPct, args.leverage)) >= 100
  )
    return 'sl-beyond-zero';
  if (args.side === 'sell' && Number(tp) >= 100) return 'tp-beyond-zero';
  if (args.marginMode !== 'cross' && atrStopBeyondLiq(args))
    return 'beyond-liquidation';
  return undefined;
}

/** `lossLegsBlock` as the reason shown to the user (undefined = no block) */
export function lossLegsBlockText(args: LossLegsArgs): string | undefined {
  const { stopPct } = args;
  const tp = () =>
    lossTpChangePct(stopPct, args.leverage, args.rewardRisk) ?? '';
  const block = lossLegsBlock(args);
  switch (block) {
    case undefined:
      return undefined;
    case 'atr-unready':
      return atrUnreadyText(stopPct);
    case 'no-leverage':
      return t('perp-loss-no-leverage');
    case 'sl-beyond-zero':
      return t('perp-loss-atr-long-sl-beyond-zero-v0', {
        v0: stopPctText(stopPct),
      });
    case 'beyond-liquidation':
      return t('perp-loss-atr-beyond-liq-v0-v1-v2', {
        v0: stopPctText(stopPct),
        v1: `${lossStopChangePctShort(stopPct, args.leverage)}%`,
        v2: `${args.leverage}x`,
      });
    case 'tp-beyond-zero':
      return typeof stopPct === 'number'
        ? t('perp-loss-short-tp-beyond-zero-v0-v1-v2-v3', {
            v0: tp(),
            v1: `${stopPct}%`,
            v2: `${args.leverage}x`,
            v3: args.rewardRisk,
          })
        : t('perp-loss-atr-short-tp-beyond-zero-v0-v1-v2', {
            v0: Number(tp()).toFixed(2),
            v1: stopPctText(stopPct),
            v2: args.rewardRisk,
          });
  }
}

/** The stop's price move to two decimals, for the block reasons */
function lossStopChangePctShort(stop: StopPct, leverage: number): string {
  return Number(lossStopChangePct(stop, leverage) ?? 0).toFixed(2);
}

/**
 * What one side's loss-unit order works out to, for the hints under the size
 * box and the confirm rows. `undefined` stop / TP = not computable (the
 * caller says why)
 */
export interface LossSideOutline {
  side: 'buy' | 'sell';
  /** Stop price (unsnapped) */
  stop: number | undefined;
  /** Signed price move to the stop, in % (−2.5 for a long at 20x / 50%) */
  movePct: number | undefined;
  /** Take-profit price (unsnapped): the stop distance × reward:risk (#1974) */
  tp: number | undefined;
  /** Signed price move to the TP, in % (+5 for that long at R:R 2) */
  tpMovePct: number | undefined;
}

export function lossSideOutline(args: {
  side: 'buy' | 'sell';
  price: number;
  leverage: number;
  stopPct: StopPct;
  /** The trade settings' reward:risk; absent / ≤ 0 = no TP worked out */
  rewardRisk?: number;
}): LossSideOutline {
  const stop = costPctStopPrice({
    side: args.side,
    anchor: args.price,
    leverage: args.leverage,
    costPct: args.stopPct,
  });
  const rr = args.rewardRisk ?? 0;
  const tp =
    stop === undefined || !(rr > 0)
      ? undefined
      : args.price + (args.price - stop) * rr;
  const move = (px: number | undefined) =>
    px === undefined ? undefined : ((px - args.price) / args.price) * 100;
  return {
    side: args.side,
    stop,
    movePct: move(stop),
    tp: tp !== undefined && tp > 0 ? tp : undefined,
    tpMovePct: tp !== undefined && tp > 0 ? move(tp) : undefined,
  };
}

/** The signed price move to the stop, as the hints print it ("−2.50%") */
export function lossMoveText(movePct: number): string {
  return `${movePct > 0 ? '+' : '−'}${Math.abs(movePct).toFixed(2)}%`;
}

/**
 * The confirm dialogs' TP/SL under the loss unit (#1974: the order form,
 * the market popover and the chart's orders), as two rows — "止损 ≈ 47,163.40
 * （价格 −10.00%）" and "止盈 ≈ 62,884.53（价格 +20.00%，盈亏比 2）". The issue
 * wrote them as one row; the dialogs (400px) truncate a row to one line and
 * the TP was cut off in the browser, so each leg gets its own. Undefined
 * when either can't be worked out (the caller says why)
 */
export function lossTpslRows(
  o: Pick<LossSideOutline, 'stop' | 'movePct' | 'tp' | 'tpMovePct'>,
  rewardRisk: number,
  tick: string | undefined,
): [string, string][] | undefined {
  if (
    o.stop === undefined ||
    o.movePct === undefined ||
    o.tp === undefined ||
    o.tpMovePct === undefined
  )
    return undefined;
  return [
    [
      t('perp-chart-sl'),
      t('perp-loss-sl-row-v0-v1', {
        v0: fmtPrice(o.stop, tick),
        v1: lossMoveText(o.movePct),
      }),
    ],
    [
      t('perp-chart-tp'),
      t('perp-loss-tp-row-v0-v1-v2', {
        v0: fmtPrice(o.tp, tick),
        v1: lossMoveText(o.tpMovePct),
        v2: rewardRisk,
      }),
    ],
  ];
}

/**
 * What TP/SL an opening order carries — the one decision the order panel
 * and the market popover share (#1972):
 * - the loss unit: the one-off stop + take profit (`create`, built right
 *   before the order, #1974), **never** the strategy picked in the dropdown
 *   or the default one; `blocked` when this side can't carry it
 *   (`lossLegsBlock`: no leverage, or a short's TP at or below zero) — such
 *   an order is not sent at all;
 * - any other unit: exactly what was chosen before (`templateId`,
 *   undefined = none), unchanged by this feature.
 */
export type OrderStopPlan =
  | { kind: 'loss-stop'; create: PerpAdhocTemplateCreate }
  | { kind: 'blocked' }
  | { kind: 'strategy'; templateId: string | undefined };

export function orderStopPlan(args: {
  unit: string;
  side: 'buy' | 'sell';
  /** The strategy the other units would carry (undefined = none) */
  templateId: string | undefined;
  stopPct: StopPct;
  /** The trade settings' reward:risk (the TP, #1974) */
  rewardRisk: number;
  /** This side's leverage */
  leverage: number;
  /** See LossLegsArgs */
  marginMode?: 'cross' | 'isolated';
}): OrderStopPlan {
  if (args.unit !== 'loss')
    return { kind: 'strategy', templateId: args.templateId };
  if (lossLegsBlock(args)) return { kind: 'blocked' };
  const create = lossStopTemplate(args.stopPct, args.leverage, args.rewardRisk);
  return create ? { kind: 'loss-stop', create } : { kind: 'blocked' };
}

/**
 * A chart-picked order (#1154: right-click / ⊕, confirmation off the line)
 * sized by the market popover's loss amount (#1974, user 2026-12-04: "浮窗
 * 处于亏损额单位时，图上挂单也按亏损额定数量"). It carries the same one-off
 * strategy as the panel and the popover (`lossStopTemplate`), so the size
 * is worked back from where **the server** will measure the legs from — the
 * order's TP/SL anchor, `tpslAnchorPrice`:
 * - a limit: min(limit, mark) for a buy, max for a sell — the limit itself
 *   for one resting off the book (the chart's picks are), the mark when it
 *   is marketable (a limit picked across the price on an index / mark
 *   chart) and would fill there;
 * - a stop: its trigger (market execution);
 * - a stop limit: the more conservative of trigger and limit for the side
 *   (`planFillAnchor`) — the trigger, as a Buy Stop Limit's limit sits
 *   above it.
 * Sizing from that anchor keeps the loss at the stop the amount typed (less
 * the floor of the change % and the lot).
 */
export interface LossPickLegs {
  /** Where the server converts the legs from */
  anchor: number;
  /** Stop / TP prices, unsnapped (the server aligns them to the tick) */
  stop: number;
  tp: number;
  /** The stop's (floored) change %, as the strategy carries it */
  slPct: number;
  /** The strategy the order carries */
  create: PerpAdhocTemplateCreate;
}

export interface LossPick extends LossPickLegs {
  /** Size, floored to the lot (0 = can't be worked out) */
  quantity: number;
}

interface LossPickOrder {
  side: 'buy' | 'sell';
  kind: 'limit' | 'stop' | 'stop-limit';
  /** A limit's price, a stop's trigger */
  price: number;
  /** A stop limit's limit price */
  limitPrice?: number;
  /** The mark price (a limit's anchor reference); ≤ 0 = unknown */
  markPrice?: number;
  leverage: number;
  stopPct: StopPct;
  rewardRisk: number;
  /** See LossLegsArgs */
  marginMode?: 'cross' | 'isolated';
}

/**
 * The legs alone, whatever sizes the order (#1976): under the Loss unit a
 * chart order picked with a **percentage tier** in the popover is sized by
 * that percentage, yet still carries the stop and TP — "亏损额单位下所有的单
 * 都按盈亏比带止盈" (#1974) had left those orders bare, while the popover's
 * own market order at the same tier carried both. Undefined when this side
 * can't carry them (`lossLegsBlock` says why) or the anchor isn't known.
 */
export function lossPickLegs(args: LossPickOrder): LossPickLegs | undefined {
  const { side, kind, price } = args;
  if (!(price > 0) || lossLegsBlock(args)) return undefined;
  const anchor =
    kind === 'limit'
      ? tpslAnchorPrice(side, price, Number(args.markPrice) || 0)
      : tpslAnchorPrice(
          side,
          kind === 'stop-limit' ? args.limitPrice : undefined,
          price,
        );
  const create = lossStopTemplate(args.stopPct, args.leverage, args.rewardRisk);
  if (!create || !(anchor > 0)) return undefined;
  // Measured from the strategy's own (floored) change %, not X ÷ leverage:
  // that is the stop the server places, so the loss stays within the amount
  const slPct = Number(lossStopChangePct(args.stopPct, args.leverage));
  const tpPct = Number(
    lossTpChangePct(args.stopPct, args.leverage, args.rewardRisk),
  );
  const dir = side === 'buy' ? 1 : -1;
  if (!(slPct > 0)) return undefined;
  return {
    anchor,
    stop: anchor - (dir * anchor * slPct) / 100,
    tp: anchor + (dir * anchor * tpPct) / 100,
    slPct,
    create,
  };
}

export function lossPickPlan(
  args: LossPickOrder & {
    loss: number;
    lotSize: number;
    qtyDp: number;
    /** Counted only when given (the fee-inclusive switch, #2226) */
    feeRate?: number | undefined;
  },
): LossPick | undefined {
  if (!(args.loss > 0)) return undefined;
  const legs = lossPickLegs(args);
  if (!legs) return undefined;
  const per = lossPerUnit(legs.anchor, legs.stop, args.feeRate);
  if (!(per > 0)) return undefined;
  const raw = args.loss / per;
  const quantity =
    args.lotSize > 0 ? floorToStep(raw, args.lotSize, args.qtyDp) : raw;
  return { ...legs, quantity: quantity > 0 ? quantity : 0 };
}

/**
 * A pick's legs as the confirm dialog's two rows (`lossTpslRows`), moves
 * measured from the anchor the server converts at
 */
export function lossPickRows(
  legs: LossPickLegs,
  rewardRisk: number,
  tick: string | undefined,
): [string, string][] {
  const move = (px: number) => ((px - legs.anchor) / legs.anchor) * 100;
  return (
    lossTpslRows(
      {
        stop: legs.stop,
        movePct: move(legs.stop),
        tp: legs.tp,
        tpMovePct: move(legs.tp),
      },
      rewardRisk,
      tick,
    ) ?? []
  );
}
