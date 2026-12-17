import type {
  AmendPerpPlanOrderTpslRequest,
  ExchangeId,
  PerpPlanOrder,
} from '@hoko/schemas';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { planOrderText } from '@/lib/chart-overlays';
import { needsConfirmNow } from '@/lib/confirm-prefs';
import { decStr } from '@/lib/perp-format';
import {
  useAmendPerpPlanOrder,
  useAmendPerpPlanOrderTpsl,
  useCancelPerpPlanOrder,
} from '@/lib/perp-orders';
import { planTpslLegRequest } from '@/lib/perp-plan-tpsl-patch';
import { decimalsOf } from '@/lib/price-format';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import { snapPriceToTick } from '@/lib/vela/order-lines';
import {
  type PlanAmendUi,
  type PlanTpslUi,
  parsePlanTpslLineKey,
  planAmendBlocked,
  planAmendBlockedText,
  planDragAmend,
  planLineDraws,
  planOfLineKey,
  planOfTpslLineKey,
  planTpslButtons,
  planTpslChartEditable,
  planTpslLegEditable,
  planTpslLineDraws,
  planTpslLineKey,
  planTpslPreviewLine,
  planTpslRefusal,
  planTpslSideOfButton,
  planTpslZone,
  settlePlanAmends,
  settlePlanCancels,
  settlePlanTpsl,
} from '@/lib/vela/plan-lines';
import { ModalSheet } from './modal-sheet';
import { AmendPlanOrderDialog } from './tpsl/perp-plan-amend-dialog';
import { AmendPlanTpslDialog } from './tpsl/perp-plan-tpsl-amend-dialog';

type ChartPlan = PerpPlanOrder & { accountId: string };

/**
 * The chart may change this plan's attached legs itself (#1665): desktop,
 * grid known (a drag would otherwise send the raw pointer price), native legs
 * on an exchange that amends them (`planTpslChartEditable`), no cancel /
 * trigger amend of the plan in flight
 */
function legsEditable(
  p: ChartPlan,
  env: {
    canAct: boolean;
    tick: string | undefined;
    exchange: ExchangeId | undefined;
    canceling: ReadonlyMap<string, unknown>;
    amending: ReadonlyMap<string, unknown>;
  },
): boolean {
  return (
    env.canAct &&
    env.tick !== undefined &&
    planTpslChartEditable(p, env.exchange) &&
    !env.canceling.has(p.planOrderId) &&
    !env.amending.has(p.planOrderId)
  );
}

/**
 * Host side of the perp chart's plan order lines and × (#1048, epic #1041).
 * Criteria and copy live in lib/vela/plan-lines.ts.
 *
 * × cancels through the same mutation as the order table's "计划委托" (Plan
 * orders) tab (`useCancelPerpPlanOrder`; the server also cancels the attached
 * platform TP/SL). That tab cancels plan orders without a dialog; on the chart
 * × is more prone to mis-taps than a table button, so it is governed by
 * #1039's "撤单" (Cancel order) toggle (`cancel-order`, the same setting as the
 * chart order-line ×): on → show a confirm, off → cancel on tap. Accepted ≠
 * effective: after submit the line reads "撤单中…" (Canceling…) until the
 * order disappears from the list or 20s times out. Small screens (readOnly)
 * are read-only: drawn, no ×, no drag.
 *
 * Dragging the line amends the trigger price (2026-10-21): released at a
 * new price, #1039's `drag-amend` (the same toggle as dragging order and
 * TP/SL lines) decides between the order table's own AmendPlanOrderDialog,
 * prefilled, and amending straight away — the same mutation either way
 * (`useAmendPerpPlanOrder`). The line is refused before anything is sent
 * when the trigger would cross the current price (planDragAmend: the server
 * only checks orders whose direction it recorded), and a limit order's
 * post-trigger price moves with the trigger. The server still snaps the
 * trigger away from the current price and rejects `trigger_price_crossed`
 * for recorded directions.
 *
 * The TP/SL attached to a plan order get lines of their own
 * (`planTpslLineDraws`, keys `plan-tpsl:…`, 2026-11-13); a double click / the
 * tap menu opens the orders table's `AmendPlanTpslDialog` (`amendTpsl`) for
 * native legs.
 *
 * TP / SL on the chart (#1665), where the chart can edit them
 * (`planTpslChartEditable`: native legs, OKX): the plan line grows `TP` / `SL`
 * for a side with no leg (hover, or "线旁按钮常显"), pressed and dragged out
 * like the order line's (#1047); a native leg line drags to a new trigger.
 * Both are judged against where the plan fills (`planTpslRefusal`, the
 * server's anchor) and go through `/plan-orders/tpsl/amend` (naming a leg the
 * order lacks adds it): with #1039's switch on (`drag-tpsl` for a new leg,
 * `drag-amend` for a moved one) `AmendPlanTpslDialog` opens prefilled, off =
 * the dialog's own request (`planTpslLegRequest`) is sent from here. A click
 * (no drag) opens the dialog empty. Accepted ≠ applied: "挂单中 / 改单中"
 * until the plan reads back the leg (`settlePlanTpsl`) or 20s. Bitget's
 * platform legs stay read-only — the reasons are on `planTpslChartEditable`.
 */
export function useChartPlanOrders({
  exchange,
  base,
  tick,
  plans,
  readOnly,
  compact = false,
  showTpsl,
  alwaysButtons = false,
}: {
  exchange: ExchangeId | undefined;
  base: string;
  tick: string | undefined;
  /**
   * Those for the current account, current contract, "计划委托" (Plan orders)
   * tab (already filtered by chartPlanOrders)
   */
  plans: readonly ChartPlan[];
  readOnly: boolean;
  /**
   * Compact tags (#1661 / #1705): the panel's `compactTagsOf`, not
   * `readOnly` — compact desktop lines stay draggable
   */
  compact?: boolean;
  /** The chart's TP/SL layer toggle: the plans' attached legs follow it */
  showTpsl: boolean;
  /** "线旁按钮常显": `TP` `SL` without hovering the plan line */
  alwaysButtons?: boolean;
}): {
  lines: OrderLineDraw[];
  /** × tapped on a plan order line; returns false if it isn't one */
  close: (key: string) => boolean;
  /** Dragging a plan line (keys `plan:…`; the caller routes by prefix) */
  drag: {
    start: (key: string) => void;
    move: (key: string, price: number) => void;
    /** `ref`: the chart's current price at release (planDragAmend) */
    end: (key: string, price: number, ref: number | undefined) => void;
  };
  /**
   * Open the amend dialog as it stands (no dragged price): the tap menu's
   * "修改" (Amend) and the desktop price-tag double click (2026-10-30) — the
   * chart's way to a plan order's quantity, which a drag can't change
   */
  amend: { can: (key: string) => boolean; open: (key: string) => void };
  /**
   * An attached TP/SL line (`plan-tpsl:…`): open the plan's TP/SL dialog.
   * `open` on a leg that can't be edited here says why (platform-carried /
   * exchange can't amend) instead of doing nothing
   */
  amendTpsl: { can: (key: string) => boolean; open: (key: string) => void };
  /** Hovering a line (any key; others clear) shows a plan line's `TP` `SL` */
  hover: (key: string | undefined) => void;
  /** The plan line's `TP` / `SL` (ids: `planTpslSideOfButton`) */
  buttonDrag: {
    can: (key: string, id: string) => boolean;
    move: (key: string, id: string, price: number) => void;
    end: (key: string, id: string, price: number) => void;
    cancel: (key: string, id: string) => void;
  };
  buttonHover: (key: string | undefined, id: string | undefined) => void;
  buttonTitle: (key: string, id: string) => string | undefined;
  /** Dragging an attached leg line (keys `plan-tpsl:…`) */
  legDrag: {
    start: (key: string) => void;
    move: (key: string, price: number) => void;
    end: (key: string, price: number) => void;
  };
  lineTitle: (key: string) => string | undefined;
  dialogs: ReactNode;
} {
  const [canceling, setCanceling] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [confirming, setConfirming] = useState<string | null>(null);
  const [amending, setAmending] = useState<ReadonlyMap<string, PlanAmendUi>>(
    () => new Map(),
  );
  /**
   * The plan whose amend dialog is open, with the released price (absent:
   * opened from the menu / a double click, the order's own values)
   */
  /**
   * The plan whose attached-TP/SL dialog is open; `initial` = a dragged leg
   * (prefilled), `lineKey` = that leg's line, waiting at the price
   */
  const [tpslDialog, setTpslDialog] = useState<{
    id: string;
    initial?: { side: 'tp' | 'sl'; trigger: string };
    lineKey?: string;
  } | null>(null);
  /** Attached legs being dragged / confirmed / submitted (#1665) */
  const [tpslUi, setTpslUi] = useState<ReadonlyMap<string, PlanTpslUi>>(
    () => new Map(),
  );
  /** A `TP` / `SL` being dragged out of a plan line */
  const [tpslDrag, setTpslDrag] = useState<{
    id: string;
    side: 'tp' | 'sl';
    price: number;
  } | null>(null);
  /** Which plan line the pointer is over (its `TP` `SL` show) */
  const [hoveredKey, setHoveredKey] = useState<string | undefined>();
  /** The plan line's `TP` / `SL` under the pointer: shades its zone */
  const [hoveredButton, setHoveredButton] = useState<{
    key: string;
    side: 'tp' | 'sl';
  } | null>(null);
  const amendTpslM = useAmendPerpPlanOrderTpsl();
  const tickRef = useRef(tick);
  tickRef.current = tick;
  const [amendDialog, setAmendDialog] = useState<{
    id: string;
    trigger?: string;
    /** The limit order's post-trigger price, moved with the trigger */
    price?: string;
  } | null>(null);
  const cancel = useCancelPerpPlanOrder();
  const amend = useAmendPerpPlanOrder();
  const plansRef = useRef(plans);
  plansRef.current = plans;

  useEffect(() => {
    setCanceling((prev) => settlePlanCancels(prev, plans, Date.now()));
    setAmending((prev) => settlePlanAmends(prev, plans, Date.now()));
    setTpslUi((prev) => settlePlanTpsl(prev, plans, Date.now()));
  }, [plans]);
  const busy = canceling.size > 0 || amending.size > 0 || tpslUi.size > 0;
  useSettleWhileBusy(busy, () => {
    setCanceling((prev) =>
      settlePlanCancels(prev, plansRef.current, Date.now()),
    );
    setAmending((prev) => settlePlanAmends(prev, plansRef.current, Date.now()));
    setTpslUi((prev) => settlePlanTpsl(prev, plansRef.current, Date.now()));
  });

  const canAct = !readOnly && exchange !== undefined;
  const lines = useMemo(() => {
    const byId = new Map(plans.map((p) => [p.planOrderId, p]));
    const env = { canAct, tick, exchange, canceling, amending };
    const planLines = planLineDraws(plans, {
      base,
      tick,
      canceling,
      amending,
      canAct,
      compact,
    }).map((l) => {
      const p = byId.get(planOfLineKey(l.key) ?? '');
      // `TP` `SL` only on an idle, hovered (or always-shown) line, with no
      // leg being dragged out, and not for a side already in flight
      const buttons =
        p &&
        showTpsl &&
        l.phase === 'idle' &&
        tpslDrag === null &&
        legsEditable(p, env) &&
        (alwaysButtons || hoveredKey === l.key)
          ? planTpslButtons(p, exchange)?.filter(
              (b) =>
                !tpslUi.has(
                  planTpslLineKey(
                    p.planOrderId,
                    planTpslSideOfButton(b.id) ?? 'tp',
                  ),
                ),
            )
          : undefined;
      const zone =
        p && buttons?.length && hoveredButton?.key === l.key
          ? planTpslZone(p, hoveredButton.side)
          : undefined;
      return {
        ...l,
        ...(buttons?.length ? { buttons } : {}),
        ...(zone ? { zone } : {}),
      };
    });
    if (!showTpsl) return planLines;
    const held = tpslDrag ? byId.get(tpslDrag.id) : undefined;
    return [
      ...planLines,
      ...planTpslLineDraws(plans, {
        tick,
        canceling,
        compact,
        ui: tpslUi,
        editable: (id) => {
          const p = byId.get(id);
          return p !== undefined && legsEditable(p, env);
        },
      }),
      ...(held && tpslDrag
        ? [planTpslPreviewLine(held, tpslDrag.side, tpslDrag.price, tick)]
        : []),
    ];
  }, [
    plans,
    base,
    tick,
    canceling,
    amending,
    canAct,
    showTpsl,
    compact,
    exchange,
    tpslUi,
    tpslDrag,
    hoveredKey,
    hoveredButton,
    alwaysButtons,
  ]);

  const setUi = (id: string, ui: PlanAmendUi | undefined) =>
    setAmending((prev) => {
      const next = new Map(prev);
      if (ui) next.set(id, ui);
      else next.delete(id);
      return next;
    });
  const planOfKey = (key: string) => {
    const id = planOfLineKey(key);
    return id === undefined
      ? undefined
      : plansRef.current.find((x) => x.planOrderId === id);
  };
  const submitAmend = (
    p: ChartPlan,
    req: { trigger: string; price?: string },
    price: number,
  ) => {
    if (!exchange) return;
    setUi(p.planOrderId, {
      phase: 'amending',
      price,
      from: p.triggerPrice,
      since: Date.now(),
    });
    // Reject reason (crossed, gone…) is the mutation's toast; the line goes
    // back to the order's real price. A promise rather than mutate's
    // callbacks: every plan line shares this mutation, and dragging a second
    // line before the first answers would drop the first one's revert
    amend
      .mutateAsync({
        exchange,
        accountId: p.accountId,
        symbol: p.symbol,
        planOrderId: p.planOrderId,
        triggerPrice: req.trigger,
        ...(req.price ? { price: req.price } : {}),
      })
      .catch(() => setUi(p.planOrderId, undefined));
  };
  const drag = {
    start: (key: string) => {
      const p = planOfKey(key);
      if (!p || canceling.has(p.planOrderId)) return;
      setUi(p.planOrderId, {
        phase: 'dragging',
        price: Number(p.triggerPrice),
        from: p.triggerPrice,
        since: Date.now(),
      });
    },
    move: (key: string, raw: number) => {
      const p = planOfKey(key);
      const px = snapPriceToTick(raw, tick);
      if (!p || px === undefined) return;
      setAmending((prev) => {
        const ui = prev.get(p.planOrderId);
        if (ui?.phase !== 'dragging') return prev;
        const next = new Map(prev);
        next.set(p.planOrderId, { ...ui, price: px });
        return next;
      });
    },
    end: (key: string, raw: number, ref: number | undefined) => {
      const p = planOfKey(key);
      if (!p) {
        // The order went mid-drag (triggered / canceled elsewhere): drop the
        // drag state too, or it stays "busy" and the 1s settle timer runs
        // until the panel unmounts (2026-10-21 review)
        const id = planOfLineKey(key);
        if (id !== undefined) setUi(id, undefined);
        return;
      }
      const px = Number.isFinite(raw) ? snapPriceToTick(raw, tick) : undefined;
      // Barely moved / same price after snapping: back as it was
      if (px === undefined || px === Number(p.triggerPrice)) {
        setUi(p.planOrderId, undefined);
        return;
      }
      // Its platform TP/SL arrived mid-drag (the line was grabbed before the
      // list said so): the server would refuse, say why instead (#1678)
      if (planAmendBlocked(p)) {
        setUi(p.planOrderId, undefined);
        toast.info(planAmendBlockedText());
        return;
      }
      const next = planDragAmend(p, px, ref, decimalsOf(tick));
      if (!next.ok) {
        setUi(p.planOrderId, undefined);
        toast.info(
          t(
            next.reason === 'crossed'
              ? 'perp-chart-plan-drag-crossed'
              : 'perp-chart-plan-drag-no-ref',
          ),
        );
        return;
      }
      // Read in the callback (not during render)
      if (needsConfirmNow('drag-amend')) {
        setUi(p.planOrderId, {
          phase: 'confirming',
          price: px,
          from: p.triggerPrice,
          since: Date.now(),
        });
        setAmendDialog({
          id: p.planOrderId,
          trigger: next.trigger,
          ...(next.price ? { price: next.price } : {}),
        });
      } else {
        submitAmend(p, next, px);
      }
    },
  };

  const amendOpen = {
    can: (key: string) => {
      const p = planOfKey(key);
      return (
        p !== undefined &&
        exchange !== undefined &&
        !canceling.has(p.planOrderId) &&
        !amending.has(p.planOrderId)
      );
    },
    open: (key: string) => {
      const p = planOfKey(key);
      if (!p || !amendOpen.can(key)) return;
      // Platform-carried TP/SL: the server refuses any amend (#1678). Say so
      // rather than open a dialog that can only end in a rejection
      if (planAmendBlocked(p)) {
        toast.info(planAmendBlockedText());
        return;
      }
      setAmendDialog({ id: p.planOrderId });
    },
  };

  const tpslPlanOfKey = (key: string) => {
    const id = planOfTpslLineKey(key);
    return id === undefined
      ? undefined
      : plansRef.current.find((x) => x.planOrderId === id);
  };
  const amendTpsl = {
    can: (key: string) => {
      const p = tpslPlanOfKey(key);
      return (
        p !== undefined &&
        planTpslLegEditable(p, exchange) &&
        !canceling.has(p.planOrderId)
      );
    },
    open: (key: string) => {
      const p = tpslPlanOfKey(key);
      if (!p || canceling.has(p.planOrderId)) return;
      if (!planTpslLegEditable(p, exchange)) {
        toast.info(
          t(
            p.tpsl?.carrier === 'platform'
              ? 'perp-tp-sl-carried-hoko-edited-tp'
              : 'perp-bitget-does-not-yet-support-managing',
          ),
        );
        return;
      }
      setTpslDialog({ id: p.planOrderId });
    },
  };

  const setLeg = (key: string, ui: PlanTpslUi | undefined) =>
    setTpslUi((prev) => {
      if (!ui && !prev.has(key)) return prev;
      const next = new Map(prev);
      if (ui) next.set(key, ui);
      else next.delete(key);
      return next;
    });
  const editablePlan = (id: string) => {
    const p = plansRef.current.find((x) => x.planOrderId === id);
    return p &&
      legsEditable(p, {
        canAct,
        tick: tickRef.current,
        exchange,
        canceling,
        amending,
      })
      ? p
      : undefined;
  };
  /**
   * One attached-leg change from the chart, released at a valid `trigger`:
   * a new leg (`lineKey` absent before; from `TP` / `SL`) or a moved one.
   * #1039's switch on → the dialog prefilled, the line waiting at the price;
   * off → the dialog's request goes out from here
   */
  const beginLeg = (p: ChartPlan, side: 'tp' | 'sl', trigger: number) => {
    if (!exchange) return;
    const key = planTpslLineKey(p.planOrderId, side);
    const cur = side === 'tp' ? p.tpTriggerPrice : p.slTriggerPrice;
    const existing = Number(cur) > 0;
    const dp = decimalsOf(tickRef.current);
    const price = decStr(trigger, dp || 8);
    // Read in the callback (not during render)
    if (needsConfirmNow(existing ? 'drag-amend' : 'drag-tpsl')) {
      setLeg(key, { phase: 'confirming', price: trigger, since: Date.now() });
      setTpslDialog({
        id: p.planOrderId,
        initial: { side, trigger: price },
        lineKey: key,
      });
      return;
    }
    const req = planTpslLegRequest({
      order: p,
      exchange,
      side,
      price,
      tickSize: Number(tickRef.current) || 0,
      priceDp: dp,
    });
    // Same price once snapped: nothing to send, the line goes back
    if (!req) {
      setLeg(key, undefined);
      return;
    }
    setLeg(key, {
      phase: existing ? 'amending' : 'placing',
      price: trigger,
      ...(existing && cur ? { from: cur } : {}),
      since: Date.now(),
    });
    // A promise, not mutate's callbacks: the mutation is shared by every
    // line, and a second submit before this one answers would drop the
    // first one's revert (same as submitAmend). Rejections (tp/sl side,
    // carrier conflict…) are the mutation's toast; the line goes back
    amendTpslM.mutateAsync(req).catch(() => setLeg(key, undefined));
  };
  /** After the dialog's submit: the sent sides wait at their prices */
  const tpslApplied = (p: ChartPlan, sent: AmendPerpPlanOrderTpslRequest) => {
    for (const side of ['tp', 'sl'] as const) {
      const px =
        side === 'tp' ? sent.takeProfitTriggerPrice : sent.stopLossTriggerPrice;
      if (px === undefined) continue;
      const cur = side === 'tp' ? p.tpTriggerPrice : p.slTriggerPrice;
      const existing = Number(cur) > 0;
      setLeg(planTpslLineKey(p.planOrderId, side), {
        phase: existing ? 'amending' : 'placing',
        price: Number(px),
        ...(existing && cur ? { from: cur } : {}),
        since: Date.now(),
      });
    }
  };

  const hover = (key: string | undefined) => {
    const plan = key !== undefined && planOfLineKey(key) !== undefined;
    setHoveredKey((cur) => (plan ? key : cur === undefined ? cur : undefined));
  };
  const buttonDrag = {
    can: (key: string, id: string) => {
      const planId = planOfLineKey(key);
      return (
        planTpslSideOfButton(id) !== undefined &&
        planId !== undefined &&
        editablePlan(planId) !== undefined
      );
    },
    move: (key: string, id: string, raw: number) => {
      const side = planTpslSideOfButton(id);
      const planId = planOfLineKey(key);
      const px = snapPriceToTick(raw, tickRef.current);
      if (!side || planId === undefined || px === undefined) return;
      setTpslDrag((d) =>
        d
          ? d.price === px
            ? d
            : { ...d, price: px }
          : { id: planId, side, price: px },
      );
    },
    end: (key: string, id: string, raw: number) => {
      setTpslDrag(null);
      const side = planTpslSideOfButton(id);
      const planId = planOfLineKey(key);
      const p = planId === undefined ? undefined : editablePlan(planId);
      if (!side || !p) return;
      // Not dragged (a click): the dialog, as it stands
      if (Number.isNaN(raw)) {
        setTpslDialog({ id: p.planOrderId });
        return;
      }
      const px = snapPriceToTick(raw, tickRef.current);
      if (px === undefined) return;
      const why = planTpslRefusal(p, side, px, tickRef.current);
      if (why) {
        toast.warning(why);
        return;
      }
      beginLeg(p, side, px);
    },
    // Esc mid-drag: the preview goes, nothing opens (end(NaN) is a click)
    cancel: () => setTpslDrag(null),
  };
  const buttonHover = (key: string | undefined, id: string | undefined) => {
    const side =
      key === undefined || planOfLineKey(key) === undefined || id === undefined
        ? undefined
        : planTpslSideOfButton(id);
    setHoveredButton((cur) =>
      key === undefined || side === undefined
        ? cur === null
          ? cur
          : null
        : cur?.key === key && cur.side === side
          ? cur
          : { key, side },
    );
  };
  const buttonTitle = (key: string, id: string) => {
    const side = planTpslSideOfButton(id);
    if (!side || planOfLineKey(key) === undefined) return undefined;
    return t(
      side === 'tp' ? 'perp-chart-plan-tp-add' : 'perp-chart-plan-sl-add',
    );
  };
  const legDrag = {
    start: (key: string) => {
      const id = parsePlanTpslLineKey(key);
      const p = id ? editablePlan(id.planOrderId) : undefined;
      const cur =
        !id || !p
          ? undefined
          : id.side === 'tp'
            ? p.tpTriggerPrice
            : p.slTriggerPrice;
      if (!id || !p || !(Number(cur) > 0) || tpslUi.has(key)) return;
      setLeg(key, {
        phase: 'dragging',
        price: Number(cur),
        since: Date.now(),
      });
    },
    move: (key: string, raw: number) => {
      const px = snapPriceToTick(raw, tickRef.current);
      if (px === undefined) return;
      setTpslUi((prev) => {
        const ui = prev.get(key);
        if (ui?.phase !== 'dragging' || ui.price === px) return prev;
        const next = new Map(prev);
        next.set(key, { ...ui, price: px });
        return next;
      });
    },
    end: (key: string, raw: number) => {
      const id = parsePlanTpslLineKey(key);
      const p = id ? editablePlan(id.planOrderId) : undefined;
      const cur =
        !id || !p
          ? undefined
          : id.side === 'tp'
            ? p.tpTriggerPrice
            : p.slTriggerPrice;
      const px = Number.isFinite(raw)
        ? snapPriceToTick(raw, tickRef.current)
        : undefined;
      // Barely moved / Esc / same price / the plan went: back as it was
      if (!id || !p || px === undefined || px === Number(cur)) {
        setLeg(key, undefined);
        return;
      }
      const why = planTpslRefusal(p, id.side, px, tickRef.current);
      if (why) {
        setLeg(key, undefined);
        toast.warning(why);
        return;
      }
      beginLeg(p, id.side, px);
    },
  };
  const lineTitle = (key: string) => {
    // A plan line that can't be dragged for its platform TP/SL says why
    // (#1678); on the small screen nothing is dragged, so nothing to explain
    const plan = planOfKey(key);
    if (plan)
      return canAct && planAmendBlocked(plan)
        ? planAmendBlockedText()
        : undefined;
    const id = parsePlanTpslLineKey(key);
    return id && editablePlan(id.planOrderId)
      ? t('perp-chart-plan-tpsl-line-title')
      : undefined;
  };

  const mark = (id: string, on: boolean) =>
    setCanceling((prev) => {
      const next = new Map(prev);
      if (on) next.set(id, Date.now());
      else next.delete(id);
      return next;
    });
  const submit = (p: ChartPlan) => {
    if (!exchange) return;
    mark(p.planOrderId, true);
    cancel
      .mutateAsync({
        exchange,
        accountId: p.accountId,
        symbol: p.symbol,
        planOrderId: p.planOrderId,
      })
      // Reject reason comes from the mutation's toast; the line reverts, the
      // list is the source of truth (same promise reasoning as submitAmend)
      .catch(() => mark(p.planOrderId, false))
      // Only this one's confirm: another line's may be open by now
      .finally(() => setConfirming((c) => (c === p.planOrderId ? null : c)));
  };

  const close = (key: string) => {
    const id = planOfLineKey(key);
    if (id === undefined) return false;
    const p = plansRef.current.find((x) => x.planOrderId === id);
    if (!p || canceling.has(id)) return true;
    // Read in the callback (not during render)
    if (needsConfirmNow('cancel-order')) setConfirming(id);
    else submit(p);
    return true;
  };

  const plan = confirming
    ? plans.find((p) => p.planOrderId === confirming)
    : undefined;
  // The order vanished while the confirm is open (triggered / canceled
  // elsewhere): close it and say so
  const gone = confirming !== null && !plan && !cancel.isPending;
  useEffect(() => {
    if (!gone) return;
    setConfirming(null);
    toast.info(t('perp-chart-order-gone'));
  }, [gone]);

  const pending = cancel.isPending;
  const dialogs = plan ? (
    <ModalSheet
      onClose={() => {
        if (!pending) setConfirming(null);
      }}
      closable={!pending}
      className='md:w-100'
    >
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {t('perp-chart-plan-cancel-title')}
        </div>
        <div className='rounded-md border border-border px-3 py-2 font-mono text-xs'>
          {planOrderText(plan, base, tick)}
        </div>
        {/* With platform-carried TP/SL, the server-side cancel also cancels
            those (same as the hint on the order table's button) */}
        {plan.tpsl?.carrier === 'platform' ? (
          <div className='text-[11px] text-muted-foreground'>
            {t('perp-attached-tp-sl-not-yet-effect')}
          </div>
        ) : null}
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={() => setConfirming(null)}
            disabled={pending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('perp-not-now')}
          </button>
          <button
            type='button'
            disabled={pending}
            onClick={() => submit(plan)}
            className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
          >
            {pending
              ? t('perp-chart-canceling')
              : t('order-cancel-order-action')}
          </button>
        </div>
      </div>
    </ModalSheet>
  ) : null;

  const amendPlan = amendDialog
    ? plans.find((p) => p.planOrderId === amendDialog.id)
    : undefined;
  // The order vanished while the amend dialog is open: close it and say so
  const amendGone = amendDialog !== null && !amendPlan;
  useEffect(() => {
    if (!amendGone || !amendDialog) return;
    setAmending((prev) => {
      if (!prev.has(amendDialog.id)) return prev;
      const next = new Map(prev);
      next.delete(amendDialog.id);
      return next;
    });
    setAmendDialog(null);
    toast.info(t('perp-chart-order-gone'));
  }, [amendGone, amendDialog]);
  const amendDialogNode =
    amendPlan && amendDialog && exchange ? (
      <AmendPlanOrderDialog
        // A new release is a new form: re-seed the prefilled trigger
        key={`${amendDialog.id}:${amendDialog.trigger ?? ''}`}
        order={amendPlan}
        exchange={exchange}
        {...(amendDialog.trigger
          ? { initialTrigger: amendDialog.trigger }
          : {})}
        {...(amendDialog.price ? { initialPrice: amendDialog.price } : {})}
        // "改单中" (Amending) at the trigger the dialog actually sent: drawn
        // at the dragged price, a reverted trigger (only the limit / size
        // changed) sat on a price never submitted for 20s (2026-10-21
        // review). No trigger change = the line has nothing to wait for
        onAmended={(sent) =>
          setUi(
            amendPlan.planOrderId,
            sent.triggerPrice
              ? {
                  phase: 'amending',
                  price: Number(sent.triggerPrice),
                  from: amendPlan.triggerPrice,
                  since: Date.now(),
                }
              : undefined,
          )
        }
        onClose={() => {
          // Closed without amending: the line goes back. After onAmended the
          // phase is `amending` and stays
          setAmending((prev) => {
            const ui = prev.get(amendPlan.planOrderId);
            if (ui?.phase !== 'confirming') return prev;
            const next = new Map(prev);
            next.delete(amendPlan.planOrderId);
            return next;
          });
          setAmendDialog(null);
        }}
      />
    ) : null;

  const tpslPlan = tpslDialog
    ? plans.find((p) => p.planOrderId === tpslDialog.id)
    : undefined;
  // The order vanished while the dialog is open: close it and say so (the
  // waiting leg goes with the plan in settlePlanTpsl)
  const tpslGone = tpslDialog !== null && !tpslPlan;
  useEffect(() => {
    if (!tpslGone) return;
    setTpslDialog(null);
    toast.info(t('perp-chart-order-gone'));
  }, [tpslGone]);
  const tpslDialogNode =
    tpslPlan && tpslDialog && exchange ? (
      <AmendPlanTpslDialog
        // A new release is a new form: re-seed the prefilled trigger
        key={`${tpslDialog.id}:${tpslDialog.initial?.side ?? ''}:${tpslDialog.initial?.trigger ?? ''}`}
        order={tpslPlan}
        exchange={exchange}
        {...(tpslDialog.initial ? { initial: tpslDialog.initial } : {})}
        onAmended={(sent) => tpslApplied(tpslPlan, sent)}
        onClose={() => {
          // Closed without submitting: the waiting line goes back. After
          // onAmended its phase is amending / placing and stays
          const key = tpslDialog.lineKey;
          if (key)
            setTpslUi((prev) => {
              if (prev.get(key)?.phase !== 'confirming') return prev;
              const next = new Map(prev);
              next.delete(key);
              return next;
            });
          setTpslDialog(null);
        }}
      />
    ) : null;

  return {
    lines,
    close,
    drag,
    amend: amendOpen,
    amendTpsl,
    hover,
    buttonDrag,
    buttonHover,
    buttonTitle,
    legDrag,
    lineTitle,
    dialogs: (
      <>
        {dialogs}
        {amendDialogNode}
        {tpslDialogNode}
      </>
    ),
  };
}
