import { type CandlePriceType, pendingOrderTtlMinutes } from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { ConfirmDetail } from '@/components/confirm-detail';
import { ModalSheet } from '@/components/modal-sheet';
import { PerpTradeSettingsDialog } from '@/components/perp-trade-settings';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { useNeedsConfirm } from '@/lib/confirm-prefs';
import { exchangeName } from '@/lib/exchanges';
import { decStr, fmtSize } from '@/lib/perp-format';
import {
  atrLiqWarning,
  lossLegsBlockText,
  lossPickLegs,
  lossPickPlan,
  lossPickRows,
  stopPctKey,
} from '@/lib/perp-loss-sizing';
import {
  isDeterministicPerpReject,
  perpPlanLossLegsCarrier,
  perpPlanTriggerSourceLabel,
  planPlaceErrorText,
  usePerpIdempotencyKey,
  usePlacePerpOrder,
  usePlacePerpPlanOrder,
} from '@/lib/perp-orders';
import { toastPerpPlaced } from '@/lib/perp-place-toast';
import { fmtPrice } from '@/lib/price-format';
import { useCreatePerpAdhocTemplate } from '@/lib/tpsl-templates';
import { tradeAccountLabel } from '@/lib/trade-account';
import { tradeEnvLabel } from '@/lib/trade-env-label';
import {
  useDraftRisk,
  usePendingOrderTtl,
  useSlippagePct,
} from '@/lib/trade-prefs';
import {
  type DraftRiskSizing,
  draftMargin,
  draftRiskBlock,
  draftRiskState,
  marginText,
} from '@/lib/vela/draft-risk';
import {
  type DraftTpsl,
  draftTpslSignature,
  draftTpslTemplate,
  hasDraftTpsl,
} from '@/lib/vela/draft-tpsl';
import {
  isStopKind,
  type PickOrder,
  pickOrderLabelKey,
  stopLimitCapped,
  stopLimitPrice,
  stopTriggerDirection,
} from '@/lib/vela/pick-orders';
import type { QuickTradeForm } from '@/lib/vela/quick-trade-bridge';
import {
  usePickLossAmount,
  usePickLossUnit,
  usePickQuickQty,
} from '@/lib/vela/quick-trade-qty';
import { useQuickTradeSizing } from '@/lib/vela/quick-trade-sizing';

/** An order picked on the chart, with its price already truncated to tick */
export interface ChartPick {
  order: PickOrder;
  price: string;
  /**
   * Picked by finger (#1161): always confirmed, whatever the quick-order
   * switch says — a fingertip mis-taps a menu item far more often than a
   * mouse does, and with no confirmation that tap is a live order
   */
  touch?: boolean;
  /**
   * Already confirmed on the draft line (#1039 `chart-pick-line`): goes
   * straight out, never a dialog — a real reason it can't (over margin,
   * below minimum…) is a toast instead
   */
  confirmed?: boolean;
  /**
   * A draft's TP / SL dragged out of its line (draft-tpsl.ts): sent with the
   * limit / plan order as a one-off strategy. Only on the draft-line path
   */
  tpsl?: DraftTpsl;
  /**
   * Sized from the loss amount (#1819, draft-risk.ts): stamped by the first
   * TP / SL drag in the loss-amount mode; the size is lossAmount ÷ |price −
   * SL| on the lot, recomputed from the draft wherever it's read. Only on
   * the draft-line path, only with the preset on
   */
  risk?: DraftRiskSizing;
  /**
   * Whether the market popover was on screen when this order was picked
   * (`pickPopoverShown`; user 2026-12-07): it decides how the order is
   * sized — off screen by the trade settings' loss amount, as under the
   * Loss unit (#1974), else by the popover's size — and stays fixed for
   * the pick's life. Opening or collapsing the popover after a draft line
   * is drawn (or while the dialog is up) doesn't change the order the line
   * or the dialog spells out; a new pick reads it afresh. Absent = read
   * the popover as it is now (picks made before this field existed)
   */
  popoverShown?: boolean;
  /**
   * Placed from a long / short position drawing (#2077, position-order.ts):
   * it brings its own legs (`tpsl`, the drawing's stop and target) and its
   * own size (`risk`, the drawing's loss amount, `lossUnit` so the preset
   * switch doesn't matter) — on the draft line and in the dialog alike. The
   * popover's Loss unit doesn't add its legs on top, and it always asks:
   * the quick-order switch is about picking a price on the chart
   */
  source?: 'position';
}

/**
 * How long the no-confirm path waits for the panel / instrument / leverage
 * to be readable before showing the dialog with the reason instead. They're
 * normally already loaded (the order panel sits beside the chart)
 */
const AUTO_SUBMIT_WAIT_MS = 3_000;

/**
 * Places a resting order picked on the chart's right-click / ⊕ menu (#1154,
 * after MT5): Buy / Sell Limit as a plain limit order, Buy / Sell Stop as a
 * plan order (exchange-native trigger, executing at market), Buy / Sell Stop
 * Limit as the same plan order executing as a limit the trade settings'
 * slippage past the trigger (#1166).
 *
 * No size form: the size is the market popover's (quick-trade-qty.ts), or the
 * contract's minimum when the popover holds none — the dialog says which.
 * Margin mode and leverage are the order panel's, as for the popover.
 * Confirmation follows the "快捷下单" (Quick order) item of #1039 like the
 * popover; with it off the order goes out on mount (MT5's one-click
 * trading) — except a touch pick, which always confirms (#1161). That path uses `mutateAsync` and a ref, not `mutate` callbacks:
 * dev StrictMode unmounts and remounts once, which drops `mutate`-level
 * callbacks and would run the effect twice (#1049).
 *
 * A stop carries the direction the user picked (`triggerDirection`): if the
 * price crossed the trigger between the click and the request, the api
 * rejects `trigger_price_crossed` instead of the exchange resting the
 * opposite order.
 */
export function ChartPickOrder({
  exchange,
  symbol,
  pick,
  priceType,
  popoverShown,
  onClose,
}: {
  exchange: QuickTradeForm['exchange'];
  symbol: string;
  pick: ChartPick;
  /**
   * The chart's price basis (#1054): a stop triggers on the price the user
   * saw the line against
   */
  priceType: CandlePriceType;
  /**
   * The market popover is on screen on this chart (`pickPopoverShown`):
   * off it, the order is sized by the trade settings' loss amount and
   * carries its stop + TP, as under the Loss unit (#1974; 2026-12-07).
   * Only for a pick without its own stamp (`ChartPick.popoverShown`)
   */
  popoverShown: boolean;
  onClose: () => void;
}) {
  const { order, price } = pick;
  const { side, kind } = order;
  const px = Number(price);
  /** How this pick is sized: as stamped when it was picked */
  const shown = pick.popoverShown ?? popoverShown;
  const qty = usePickQuickQty(symbol, shown);
  const sizing = useQuickTradeSizing({
    exchange,
    symbol,
    qty,
    order:
      kind === 'limit'
        ? { kind: 'limit', price: px }
        : { kind: 'stop', trigger: px },
    minFallback: true,
  });
  const {
    form,
    inst,
    base,
    quote,
    simulated,
    account,
    accountId,
    lastPrice,
    leverage,
    marginMode,
    qtyUnit,
    qtyDp,
    qtyFor,
    usesMin,
  } = sizing;
  const slippagePct = useSlippagePct();
  /** Trade settings › presets: unfilled after this long = canceled */
  const ttl = usePendingOrderTtl();
  const ttlMinutes = ttl ? pendingOrderTtlMinutes(ttl) : undefined;
  /** Bitget's limit price band, measured from the trigger (#1166) */
  const band = inst?.perp?.priceBand;
  /**
   * A stop limit's limit price, from the slippage as it stands now (shown in
   * the dialog, and what goes out), held to the contract's price band;
   * undefined until the tick is known
   */
  const limitPrice =
    kind === 'stop-limit'
      ? stopLimitPrice(side, px, slippagePct, inst?.tickSize, band)
      : undefined;
  /** The band pulled the limit in: the dialog says the slippage was capped */
  const capped =
    kind === 'stop-limit' &&
    stopLimitCapped(side, px, slippagePct, inst?.tickSize, band);
  const lev = side === 'buy' ? leverage.long : leverage.short;
  /**
   * The risk preset (#1819) on a draft confirmed on the line: the size from
   * the loss amount, and the same guards the line checked at Confirm — again
   * here because max-open may only now be read (the request waits for it).
   * A draft drawn under the popover's Loss unit (#1974) carries its sizing
   * whether or not the preset is on
   */
  const riskPrefs = useDraftRisk();
  const fromPosition = pick.source === 'position';
  const riskState =
    (riskPrefs.enabled || pick.risk?.lossUnit === true) &&
    (pick.confirmed === true || fromPosition) &&
    inst
      ? draftRiskState({
          side,
          anchor: px,
          tpsl: pick.tpsl,
          sizing: pick.risk,
          leverage: lev,
          grid: { lotSize: sizing.lotSize, qtyDp },
          feeRate: sizing.lossFeeRate,
        })
      : undefined;
  const riskQty = riskState?.qty;
  /**
   * The popover in the "亏损额" (Loss) unit (#1974, user 2026-12-04): a
   * right-click / ⊕ order is sized from its loss amount and carries the
   * same one-off stop + TP as the panel and the popover (lossPickPlan). Not
   * a draft confirmed on the line — that one was sized and given its legs
   * on the line (draft-risk.ts `lossUnitDraftLegs`).
   *
   * Two things, kept apart (#1976): `lossLegsOn` — the order carries the
   * stop + TP, whenever the popover is in the Loss unit; `lossLed` — it is
   * also sized from the amount. With a percentage tier picked there is no
   * amount: the size is the tier's, the legs still ride
   */
  const pickLoss = usePickLossAmount(symbol, shown);
  const lossLegsOn =
    usePickLossUnit(shown) && pick.confirmed !== true && !fromPosition;
  const lossLed = lossLegsOn && pickLoss !== undefined;
  const lossOrder = {
    side,
    kind,
    price: px,
    ...(limitPrice ? { limitPrice: Number(limitPrice) } : {}),
    ...(form?.markPrice ? { markPrice: form.markPrice } : {}),
    leverage: lev,
    stopPct: sizing.stopPct,
    rewardRisk: riskPrefs.rewardRisk,
    marginMode,
  };
  const lossPick = lossLed
    ? lossPickPlan({
        ...lossOrder,
        loss: pickLoss,
        lotSize: sizing.lotSize,
        qtyDp,
        feeRate: sizing.lossFeeRate,
      })
    : undefined;
  /** The stop + TP this order carries (with or without the loss-led size) */
  const lossLegs =
    lossPick ?? (lossLegsOn ? lossPickLegs(lossOrder) : undefined);
  const lossLiqWarn = lossLegs
    ? atrLiqWarning({
        ...lossOrder,
        price: lossLegs.anchor,
        tick: inst?.tickSize,
      })
    : undefined;
  /**
   * The Loss unit's own checks: the legs for every order under it, then —
   * loss-led only — what sizeBlock does for a typed size
   */
  const lossBlock = ((): string | undefined => {
    if (!lossLegsOn) return undefined;
    if (!lossLegs)
      // Why this side can't carry them (a short's TP at or below zero says
      // so, #1976); anything else unreadable is the leverage
      return (
        lossLegsBlockText({
          side,
          stopPct: sizing.stopPct,
          leverage: lev,
          rewardRisk: riskPrefs.rewardRisk,
          marginMode,
        }) ?? t('perp-loss-no-leverage')
      );
    if (!lossPick) return undefined;
    const q = lossPick.quantity;
    if (!(q > 0) || (sizing.minSize > 0 && q < sizing.minSize * (1 - 1e-9)))
      return t('perp-below-min-order-size', {
        v0: fmtSize(sizing.minSize),
        base,
      });
    const cap = sizing.maxFor(side);
    if (cap > 0 && q > cap * (1 + 1e-9))
      return t('perp-exceeds-available-margin-most-v0-base', {
        v0: fmtSize(cap),
        base,
      });
    return undefined;
  })();
  const block =
    sizing.commonBlock ??
    // Only once the tick is known (the stop limit's own check below)
    (lossLegsOn && !(kind === 'stop-limit' && inst && !limitPrice)
      ? lossBlock
      : undefined) ??
    (riskState
      ? draftRiskBlock({
          state: riskState,
          marginMode,
          minSize: sizing.minSize,
          maxQty: sizing.maxFor(side),
          base,
        })
      : undefined) ??
    (riskQty !== undefined || lossLed ? undefined : sizing.sizeBlock(side)) ??
    // Only once the tick is known: a Sell Stop Limit whose limit would be
    // zero or below (a trigger of one tick)
    (kind === 'stop-limit' && inst && !limitPrice
      ? t('perp-chart-pick-no-limit-price')
      : undefined);
  /**
   * Still reading what the order needs (the bridge form, leverage, contract
   * rules): the no-confirm path waits rather than reporting a reason that is
   * about to go away
   */
  const loading =
    !form?.leverageSynced ||
    !inst ||
    !sizing.accountReady ||
    // The ATR stop's candles (#2514): on their way, unlike failed / too few
    (lossLegsOn &&
      typeof sizing.stopPct !== 'number' &&
      sizing.stopPct.unready === 'loading') ||
    // A typed / percentage size is capped by the exchange's max-open; the
    // minimum fallback isn't (a loss-amount size is, #1819 / #1974)
    ((!usesMin || riskQty !== undefined || lossLed) && !sizing.maxOpenReady);
  const quickOrderConfirm = useNeedsConfirm('quick-order');
  const needsConfirm =
    pick.confirmed !== true &&
    (quickOrderConfirm || pick.touch === true || fromPosition);
  const place = usePlacePerpOrder();
  const placePlan = usePlacePerpPlanOrder();
  const createTpsl = useCreatePerpAdhocTemplate();
  const pending =
    place.isPending || placePlan.isPending || createTpsl.isPending;
  const tpsl = hasDraftTpsl(pick.tpsl) ? pick.tpsl : undefined;
  const triggerSource = priceType;
  const direction = stopTriggerDirection(side);

  const idem = usePerpIdempotencyKey([
    'chart-pick',
    exchange,
    accountId,
    symbol,
    qty,
    qtyUnit,
    marginMode,
    leverage,
    `${kind}:${side}:${price}:${limitPrice ?? ''}:${triggerSource}`,
    draftTpslSignature(tpsl),
    riskQty ?? '',
    ttlMinutes ?? '',
    // The Loss unit (#1974): another amount / percent / ratio is another
    // order ("tier" = sized by the popover's percentage, already in `qty`)
    lossLegsOn
      ? `${pickLoss ?? 'tier'}:${stopPctKey(sizing.stopPct)}:${riskPrefs.rewardRisk}:${lossPick?.quantity ?? ''}`
      : '',
  ]);

  const submitted = useRef(false);
  const submit = async () => {
    if (submitted.current || block || !form) return;
    submitted.current = true;
    const quantity = decStr(
      riskQty !== undefined
        ? Number(riskQty)
        : lossPick
          ? lossPick.quantity
          : qtyFor(side),
      qtyDp || 8,
    );
    // The Loss unit (#1974): the stop + TP strategy first; if it can't be
    // saved nothing is placed — an order sized on a stop it doesn't carry is
    // the naked position the unit exists to avoid. No retry (trade mutation)
    let lossTemplateId: string | undefined;
    if (lossLegs) {
      try {
        lossTemplateId = (await createTpsl.mutateAsync(lossLegs.create)).id;
      } catch (e) {
        toast.error(
          t('perp-loss-tpsl-failed', { v0: String((e as Error).message) }),
        );
        onClose();
        return;
      }
    }
    try {
      // The legs ride as a one-off strategy (identical rules reuse the same
      // row server-side), converted from the draft's own price — a limit's
      // limit, a stop's trigger (draft-tpsl.ts). If it can't be saved
      // nothing is placed: an order going out without the stop-loss the user
      // drew is worse than no order
      const templateId =
        lossTemplateId ??
        (tpsl
          ? (
              await createTpsl.mutateAsync(
                draftTpslTemplate(order, tpsl, px, Number(inst?.tickSize) || 0),
              )
            ).id
          : undefined);
      if (kind === 'limit') {
        const r = await place.mutateAsync({
          idempotencyKey: `${idem.key}-${side}`,
          exchange,
          accountId,
          symbol,
          side,
          type: 'limit',
          price,
          quantity,
          marginMode,
          leverage: lev,
          ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
          ...(templateId ? { templateId } : {}),
        });
        toastPerpPlaced(r, { side, reducing: false, base });
      } else {
        const r = await placePlan.mutateAsync({
          idempotencyKey: `${idem.key}-${side}`,
          exchange,
          accountId,
          symbol,
          side,
          quantity,
          triggerPrice: price,
          triggerSource,
          triggerDirection: direction,
          ...(kind === 'stop-limit' && limitPrice
            ? { execution: 'limit' as const, price: limitPrice }
            : { execution: 'market' as const }),
          marginMode,
          leverage: lev,
          ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
          ...(templateId ? { templateId } : {}),
        });
        toast.success(
          t('perp-trigger-order-placed-when-v0-reaches', {
            v0: perpPlanTriggerSourceLabel(triggerSource),
            v1: fmtPrice(Number(r.triggerPrice), inst?.tickSize),
            v2: side === 'buy' ? t('order-buy') : t('order-sell'),
            v3: fmtSize(r.quantity),
            base,
            v5: r.tpsl?.attached.length
              ? t('perp-tp-sl-attached-once-fills')
              : '',
          }),
        );
      }
      // Sized from the loss amount: say so (#1819) — the size isn't the
      // quick-trade one the user may expect. Not for the popover's Loss
      // unit (#1974): the size there is the one the popover implies
      if (riskQty !== undefined && pick.risk && !pick.risk.lossUnit)
        toast.info(
          t('perp-chart-draft-risk-sized-v0-v1', {
            v0: `${fmtSize(riskQty)} ${base}`,
            v1: `${pick.risk.lossAmount} ${quote}`,
          }),
        );
      idem.reset();
    } catch (e) {
      toast.error(
        isStopKind(kind) ? planPlaceErrorText(e) : String((e as Error).message),
      );
      // Deterministic rejects get a new key (ackUnknown doesn't, so a retry
      // can't become a duplicate order)
      if (isDeterministicPerpReject(e as Error)) idem.reset();
    }
    // Accepted ≠ filled / triggered: the order / plan line and the orders
    // table keep showing it
    onClose();
  };

  // No confirmation: place as soon as everything is readable; with a real
  // reason (over margin, below minimum…) fall back to the dialog, which
  // shows it
  const [waitedOut, setWaitedOut] = useState(false);
  /**
   * The stop-limit hint's "交易设置 › 预设" link (#1830): the settings open
   * over this confirm, and the limit price above re-reads the slippage, so
   * closing them lands back on an up-to-date confirm
   */
  const [presetsOpen, setPresetsOpen] = useState(false);
  useEffect(() => {
    if (needsConfirm) return;
    const id = setTimeout(() => setWaitedOut(true), AUTO_SUBMIT_WAIT_MS);
    return () => clearTimeout(id);
  }, [needsConfirm]);
  const autoSubmit = !needsConfirm && !loading && !block;
  // biome-ignore lint/correctness/useExhaustiveDependencies: submit reads the latest render; the trigger is "ready to go"
  useEffect(() => {
    if (autoSubmit) void submit();
  }, [autoSubmit]);
  // Confirmed on the draft line: never a dialog — the user already pressed
  // Confirm on the chart, a box popping up after that reads as a second
  // confirmation. A real reason it can't go out is a toast, and the draft
  // goes with it (pick again once fixed)
  const refused = pick.confirmed === true && (loading ? waitedOut : !!block);
  // biome-ignore lint/correctness/useExhaustiveDependencies: fires once when it can't go out; the text reads the latest render
  useEffect(() => {
    // Already sent: a block appearing mid-request (the popover's size edited
    // past the cap…) must not report "can't place" for an accepted order
    if (!refused || submitted.current) return;
    toast.error(block ?? t('perp-chart-draft-not-ready'));
    onClose();
  }, [refused]);
  if (pick.confirmed === true) return null;
  if (!needsConfirm && (autoSubmit || (loading && !waitedOut))) return null;

  const label = t(pickOrderLabelKey(order));
  const sideText = side === 'buy' ? t('perp-open-long') : t('perp-open-short');
  /**
   * The limit sits on the far side of the last price (the menu split on the
   * chart's own price, which may be mark / index): it fills at once
   */
  const fillsNow =
    kind === 'limit' &&
    lastPrice > 0 &&
    (side === 'buy' ? px > lastPrice : px < lastPrice);
  const env = tradeEnvLabel(simulated);
  const q =
    riskQty !== undefined
      ? Number(riskQty)
      : lossPick
        ? lossPick.quantity
        : qtyFor(side);
  /** The minimum-size fallback: never for a loss-led order */
  const showMin = usesMin && !lossLed && riskQty === undefined;
  /**
   * Bitget can't attach TP/SL to a plan order: the platform places the legs
   * once it fills (#1974) — the gap is said in the dialog. OKX attaches them
   */
  const platformLegs =
    lossLegsOn &&
    isStopKind(kind) &&
    perpPlanLossLegsCarrier(exchange) === 'platform';
  /** What the order ties up once filled at its price (#1819 follow-up) */
  const margin = draftMargin(q, px, lev);
  const rows: [string, string][] = [
    [
      t('perp-quick-row-account'),
      `${exchangeName(exchange)}${account ? ` · ${tradeAccountLabel(account)}` : ''} · ${env}`,
    ],
    [t('order-contract'), symbol],
    [t('order-side'), sideText],
    [t('perp-quick-row-type'), label],
    [
      t('order-quantity'),
      lossLed || (fromPosition && pick.risk)
        ? t('perp-chart-pick-loss-size-v0-v1', {
            v0: `${q > 0 ? fmtSize(q) : '—'} ${base}`,
            v1: `${lossLed ? pickLoss : Number(pick.risk?.lossAmount.toFixed(2))} ${quote}`,
          })
        : `${q > 0 ? fmtSize(q) : '—'} ${base}${usesMin ? ` (${t('perp-chart-pick-min-size')})` : ''}`,
    ],
    [
      t('perp-quick-row-margin'),
      `${marginMode === 'cross' ? t('positions-cross') : t('positions-isolated')} · ${lev}x${margin === undefined ? '' : ` · ${marginText(margin, quote)}`}`,
    ],
    kind === 'limit'
      ? [t('order-order-price'), `${fmtPrice(px, inst?.tickSize)} ${quote}`]
      : [
          t('perp-chart-pick-row-trigger'),
          `${perpPlanTriggerSourceLabel(triggerSource)} ${direction === 'risesTo' ? '≥' : '≤'} ${fmtPrice(px, inst?.tickSize)} ${quote}`,
        ],
    ...(lossLegs
      ? lossPickRows(lossLegs, riskPrefs.rewardRisk, inst?.tickSize)
      : []),
    ...(lossLiqWarn
      ? [[t('perp-loss-row-note'), lossLiqWarn] satisfies [string, string]]
      : []),
    // The drawing's legs (#2077): what the one-off strategy will carry
    ...(fromPosition && tpsl
      ? ([
          ...(tpsl.tp ?? []).map(
            (x) =>
              [
                t('perp-chart-position-order-row-tp'),
                `${fmtPrice(Number(x.price), inst?.tickSize)} ${quote}`,
              ] satisfies [string, string],
          ),
          ...(tpsl.sl !== undefined
            ? [
                [
                  t('perp-chart-position-order-row-sl'),
                  `${fmtPrice(Number(tpsl.sl), inst?.tickSize)} ${quote}`,
                ] satisfies [string, string],
              ]
            : []),
        ] satisfies [string, string][])
      : []),
    ...(kind === 'stop-limit'
      ? [
          [
            t('perp-chart-pick-row-limit'),
            limitPrice
              ? `${fmtPrice(Number(limitPrice), inst?.tickSize)} ${quote} (${
                  capped && band
                    ? t('perp-chart-pick-slippage-v0-capped-at-v1', {
                        v0: `${slippagePct}%`,
                        v1: `${Number((band[side] * 100).toFixed(4))}%`,
                      })
                    : t('perp-chart-pick-slippage-v0', {
                        v0: `${slippagePct}%`,
                      })
                })`
              : '—',
          ] satisfies [string, string],
        ]
      : []),
    [
      t('option-order-lifetime'),
      ttl
        ? t('perp-chart-pick-ttl-v0-v1', {
            v0: ttl.value,
            v1: t(ttl.unit === 'hour' ? 'option-hours' : 'option-minutes'),
          })
        : t('option-unlimited'),
    ],
  ];
  const hint =
    kind === 'stop'
      ? t('perp-chart-pick-stop-hint')
      : kind === 'stop-limit'
        ? tNodes('perp-chart-pick-stop-limit-hint', {
            link: (
              <button
                type='button'
                onClick={() => setPresetsOpen(true)}
                className='text-primary hover:underline'
              >
                {t('perp-chart-pick-settings-presets')}
              </button>
            ),
          })
        : fillsNow
          ? side === 'buy'
            ? t('perp-chart-limit-fills-now-buy')
            : t('perp-chart-limit-fills-now-sell')
          : undefined;

  return (
    <>
      <ModalSheet onClose={onClose} className='md:w-100'>
        <div className='flex flex-col gap-3 p-4'>
          <div className='font-semibold text-sm'>
            {t('perp-chart-pick-confirm-v0', { v0: label })}
          </div>
          {hint || showMin || lossLegsOn || fromPosition ? (
            <div className='flex flex-col gap-1 text-[11px] text-muted-foreground'>
              {fromPosition ? (
                <div>{t('perp-chart-position-order-hint')}</div>
              ) : null}
              {hint ? (
                <div className={cn(fillsNow && 'text-warning')}>{hint}</div>
              ) : null}
              {showMin ? <div>{t('perp-chart-pick-min-size-hint')}</div> : null}
              {lossLegsOn ? (
                <div>
                  {lossLed
                    ? t('perp-chart-pick-loss-hint')
                    : t('perp-chart-pick-loss-legs-hint')}
                </div>
              ) : null}
              {platformLegs ? (
                <div className='text-warning'>
                  {t('perp-chart-pick-loss-platform-tpsl')}
                </div>
              ) : null}
            </div>
          ) : null}
          <ConfirmDetail rows={rows} />
          {block && !loading ? (
            <div className='text-[11px] text-destructive'>{block}</div>
          ) : null}
          <div className='flex gap-2.5'>
            <button
              type='button'
              onClick={onClose}
              className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
            >
              {t('order-cancel')}
            </button>
            <button
              type='button'
              // Contract rules / leverage still unread (or failed): a typed size
              // would go out unaligned and unchecked against the minimum
              disabled={Boolean(block) || pending || loading}
              onClick={() => void submit()}
              className={cn(
                'flex-1 rounded-lg py-2.5 font-bold text-sm text-white hover:brightness-110 disabled:opacity-60',
                side === 'buy' ? 'bg-up' : 'bg-down',
              )}
            >
              {label}
            </button>
          </div>
        </div>
      </ModalSheet>
      {presetsOpen ? (
        <PerpTradeSettingsDialog
          initialTab='presets'
          onClose={() => setPresetsOpen(false)}
        />
      ) : null}
    </>
  );
}
