import type {
  ActivityOrder,
  ExchangeId,
  PerpPanelPosition,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { orderGroupInfo } from '@/lib/chart-line-info';
import { orderGroupText } from '@/lib/chart-overlays';
import { type ConfirmAction, needsConfirmNow } from '@/lib/confirm-prefs';
import { fmtHms, fmtMonthDay, sameZonedDay } from '@/lib/display-time';
import { decStr } from '@/lib/option-format';
import { fmtSize, orderLeverageBadge } from '@/lib/perp-format';
import {
  orderTpslGrid as gridOf,
  planOrderTpslDirect,
} from '@/lib/perp-order-tpsl-patch';
import {
  useAmendPerpOrder,
  useAmendPerpOrderTpsl,
  useCancelPerpOrder,
} from '@/lib/perp-orders';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import {
  type GroupInput,
  groupLabelInput,
  groupOrders,
  type OrderGroup,
} from '@/lib/vela/order-groups';
import type { OrderDragCallbacks } from '@/lib/vela/order-interaction';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import {
  isDraggableOrder,
  isTriggeredOrderId,
  type LineUi,
  type LineUiMap,
  orderLineModels,
  releaseDrag,
  settleLines,
  snapPriceToTick,
  startAmend,
  startCancel,
  triggeredTpslInputs,
} from '@/lib/vela/order-lines';
import {
  hasOrderTpslLeg,
  orderTpslButtons,
  orderTpslEligible,
  orderTpslLineKey,
  orderTpslPreviewLine,
  orderTpslRefusal,
  orderTpslSideOfButton,
  orderTpslZone,
} from '@/lib/vela/order-tpsl';
import { useOrderHover } from '@/stores/order-hover';
import { ModalSheet } from './modal-sheet';
import {
  LineInfoCard,
  OrderInfoRows,
  useLabelHoverCard,
} from './perp-chart-line-info';
import { useOrderTpslLegs } from './perp-chart-order-tpsl-legs';
import {
  AmendOrderDialog,
  CancelOrderConfirmDialog,
  submitPerpCancel,
} from './perp-positions-panel';
import { PerpOrderTpslDialog } from './tpsl/perp-order-tpsl-dialog';

/**
 * An attached TP/SL change asked for on the chart: from the order line's
 * `TP` / `SL` (`trigger` = where it was dragged to; none = a click) or from
 * a leg line (`lineKey`; dragged = `trigger`, × = `remove`)
 */
interface TpslAsk {
  orderId: string;
  side: 'tp' | 'sl';
  trigger?: string;
  /** From an attached leg line's × (see useOrderTpslLegs) */
  remove?: true;
  /** From an attached leg line: its in-flight state follows the request */
  lineKey?: string;
}

/**
 * Host side of on-chart trading (#942): order lines' in-flight state, drag
 * callbacks, amend / cancel dialogs.
 *
 * Decision: the chart only "picks the price"; amend and cancel both open
 * the two existing confirm dialogs from the order table, and submit,
 * snapping and reject notices all go through the existing path. Criteria
 * for how lines are drawn and when they snap back live in
 * lib/vela/order-lines.ts (with tests).
 */
export function useChartTrading({
  exchange,
  feeRate,
  simulated,
  base,
  tick,
  openOrders,
  readOnly = false,
  compact = false,
  positions = NO_POSITIONS,
  alwaysButtons = false,
  showTpsl = true,
  ordersStale = false,
}: {
  exchange: ExchangeId | undefined;
  /** The account's real taker rate (#2225); undefined = default tier */
  feeRate?: number | undefined;
  simulated: boolean | undefined;
  base: string;
  tick: string | undefined;
  /**
   * Open orders for the current account and contract (already filtered by
   * account and contract in useChartOverlayData)
   */
  openOrders: readonly ActivityOrder[];
  /**
   * Read-only: lines are drawn the same (merging, staggering, reduce-only
   * marks), but nothing can be grabbed and no ×. Used by the small-screen
   * chart page (on touch, dragging a line and panning the chart are the same
   * gesture, #949)
   */
  readOnly?: boolean;
  /**
   * Compact price tags (#1661 / #1705): the panel's one switch
   * (`compactTagsOf`), not `readOnly` — a tablet or a narrow cell 1 on the
   * desktop layout is compact and still fully tradable
   */
  compact?: boolean;
  /**
   * Positions on the current contract: leverage fallback for the attached
   * TP/SL dialog (when the order didn't freeze leverage; same as the order
   * table's orderLeverageBadge)
   */
  positions?: readonly PerpPanelPosition[];
  /**
   * Buttons beside lines always visible (chart settings, #1046 / #1047); by
   * default `TP` `SL` appear only on the hovered line
   */
  alwaysButtons?: boolean;
  /**
   * The chart's TP/SL layer toggle: also governs the lines of TP/SL attached
   * to resting orders (they're TP/SL, just not a position's yet)
   */
  showTpsl?: boolean;
  /**
   * The open-order list's last refresh failed (what's held is an old
   * snapshot): attached TP/SL never submits straight from the chart then
   * (#1664) — the request is computed from the legs the list says the order
   * has, and a stale list would overwrite what's really there. The dialog
   * opens instead (it has its own stale check against the next refresh)
   */
  ordersStale?: boolean;
}): {
  /**
   * Lines for all open orders (including read-only ones), drawn by group;
   * the static overlay layer no longer draws any order lines
   */
  orderLines: OrderLineDraw[];
  orderDrag: OrderDragCallbacks;
  dialogs: ReactNode;
} {
  const [ui, setUi] = useState<LineUiMap>(() => new Map());
  /**
   * `submitted` = confirm already clicked, request in flight: the order
   * disappearing afterwards is the expected result, not "order gone"
   */
  const [amending, setAmending] = useState<{
    order: ActivityOrder;
    price: string;
    submitted: boolean;
  } | null>(null);
  const [canceling, setCanceling] = useState<{
    order: ActivityOrder;
    submitted: boolean;
  } | null>(null);
  const cancel = useCancelPerpOrder();
  const amend = useAmendPerpOrder();
  /**
   * After a same-price merged group (#951) is dragged or its × tapped, first
   * pick which order. `amend` carries the release target price; `cancel` can
   * pick one, or "全部撤单" (Cancel all) (with its own confirm)
   */
  const [picking, setPicking] = useState<
    | { mode: 'amend'; orderIds: string[]; price?: number }
    | { mode: 'cancel'; orderIds: string[] }
    | {
        mode: 'tpsl';
        orderIds: string[];
        side: 'tp' | 'sl';
        trigger?: string;
      }
    | null
  >(null);
  /**
   * `TP` `SL` on a limit order line (#1047): opens the open-order TP/SL
   * dialog focused on that side; `trigger` = the price it was dragged out to
   */
  const [tpsl, setTpsl] = useState<TpslAsk | null>(null);
  /**
   * Lines of the TP/SL attached to resting orders (2026-11-13): drag / × /
   * tap go where `TP` / `SL` go (beginTpsl: the dialog above, or a direct
   * submit with #1039's switch off)
   */
  const legs = useOrderTpslLegs({
    openOrders,
    tick,
    readOnly,
    compact,
    show: showTpsl,
    open: (d) => beginTpsl(d),
  });
  const tpslAmend = useAmendPerpOrderTpsl();
  const ordersStaleRef = useRef(ordersStale);
  ordersStaleRef.current = ordersStale;
  /**
   * A `TP` / `SL` being dragged out of an order line: the group's orders
   * (recorded at the first move, like draggingIds) and the snapped price.
   * The preview's direction and zone come from the first one — a group
   * shares side and price
   */
  const [tpslDrag, setTpslDrag] = useState<{
    orderIds: string[];
    side: 'tp' | 'sl';
    price: number;
  } | null>(null);
  /** The order line's `TP` / `SL` under the pointer: shades its zone (#1156) */
  const [hoveredButton, setHoveredButton] = useState<{
    key: string;
    side: 'tp' | 'sl';
  } | null>(null);
  /**
   * Which group the pointer is over (`TP` `SL` appear only on hover); the
   * group key includes the phase, so once it changes it no longer matches
   * and the buttons collapse naturally
   */
  const [hoveredKey, setHoveredKey] = useState<string | undefined>();
  /**
   * Info card over a group's price label body (desktop): only idle groups —
   * a group being dragged / amended / canceled is about to change
   */
  const infoCard = useLabelHoverCard(
    (key) => groupsRef.current.find((g) => g.key === key)?.phase === 'idle',
  );
  /**
   * A price tag tapped on touch (#1005): first choose "修改 / 撤单" (Amend /
   * Cancel). `orderIds` only contains those amendable/cancelable on the
   * chart (isDraggableOrder); `label` is the text on that group's tag,
   * copied into the menu title so users recognize which one they tapped
   */
  const [acting, setActing] = useState<{
    orderIds: string[];
    label: string;
    /**
     * The whole group (read-only members too) for the info rows, and the
     * chart's price at the tap — the rows read the orders live by id
     */
    groupIds: string[];
    ref?: number;
  } | null>(null);
  const [cancelingAll, setCancelingAll] = useState<{
    orderIds: string[];
    running: boolean;
  } | null>(null);
  /**
   * Only what the chart draws from: rows the table lit up. Reading the whole
   * store re-rendered the whole chart panel on every hover, including the
   * chart's own (2026-10-21 review)
   */
  const tableHoverIds = useOrderHover((s) =>
    s.source === 'table' ? s.ids : NO_IDS,
  );
  const setHover = useOrderHover((s) => s.set);
  const clearHover = useOrderHover((s) => s.clear);

  const ordersRef = useRef(openOrders);
  ordersRef.current = openOrders;
  /** Lookup by id (each group member / action looked up linearly before) */
  const byId = useMemo(
    () => new Map(openOrders.map((o) => [o.orderId, o])),
    [openOrders],
  );
  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  const tickRef = useRef(tick);
  tickRef.current = tick;

  const setLine = (id: string, line: LineUi | undefined) =>
    setUi((prev) => {
      const next = new Map(prev);
      if (line) next.set(id, line);
      else next.delete(id);
      return next;
    });

  // Wrap up whenever the order list changes: amend landed / order vanished
  // (accepted ≠ filled; the re-check is authoritative)
  useEffect(() => {
    setUi((prev) => settleLines(prev, openOrders, Date.now()));
  }, [openOrders]);
  // The order vanished while the dialog is open and confirm not yet clicked
  // (filled / canceled elsewhere / account switched): the line is already
  // cleared above; close the dialog too and say so — otherwise the user
  // confirms against a nonexistent order and only gets the exchange's reject
  useEffect(() => {
    const gone = (id: string) => !openOrders.some((o) => o.orderId === id);
    if (amending && !amending.submitted && gone(amending.order.orderId)) {
      setAmending(null);
      toast.info(t('perp-chart-order-gone'));
    }
    if (canceling && !canceling.submitted && gone(canceling.order.orderId)) {
      setCanceling(null);
      toast.info(t('perp-chart-order-gone'));
    }
    // Pick menu: close only when none are left; with some remaining, the
    // menu lists only those (the list is read live by id)
    if (picking?.orderIds.every(gone)) {
      setPicking(null);
      toast.info(t('perp-chart-order-gone'));
    }
    // The order vanished while the attached TP/SL dialog is open (filled /
    // canceled): once filled, those legs are the position's protection and
    // can't be changed here
    if (tpsl && gone(tpsl.orderId)) {
      setTpsl(null);
      toast.info(t('perp-chart-order-gone'));
    }
    // The "修改 / 撤单" (Amend / Cancel) menu and the cancel-all confirm too:
    // left open, Amend did nothing and the confirm read "撤单 0 笔" (Cancel
    // 0 orders) (2026-10-21 review). A cancel-all already running finishes
    // on its own
    // An info-only dialog (no actionable orders) closes with its group
    if (
      acting &&
      (acting.orderIds.length ? acting.orderIds : acting.groupIds).every(gone)
    ) {
      setActing(null);
      toast.info(t('perp-chart-order-gone'));
    }
    if (
      cancelingAll &&
      !cancelingAll.running &&
      cancelingAll.orderIds.every(gone)
    ) {
      setCancelingAll(null);
      toast.info(t('perp-chart-order-gone'));
    }
  }, [openOrders, amending, canceling, picking, tpsl, acting, cancelingAll]);
  // While in flight, check the timeout every second: even if the re-check
  // never catches up, the line must not stay on a fake price forever
  const inFlight = [...ui.values()].some(
    (l) => l.phase === 'amending' || l.phase === 'canceling',
  );
  useSettleWhileBusy(inFlight, () =>
    setUi((prev) => settleLines(prev, ordersRef.current, Date.now())),
  );

  /**
   * Price drawn on the chart: in flight / dragging uses the target price,
   * otherwise the order's actual price (rules in orderLineModels)
   */
  const inputs = useMemo<GroupInput[]>(
    () =>
      // Until the tick is known, lines are read-only: a drag would snap to
      // nothing and send the raw pointer price (8 decimals, off the grid)
      [
        ...orderLineModels(openOrders, ui, {
          readOnly: readOnly || tick === undefined,
        }),
        // Orders the exchange placed for a triggered limit TP / SL that still
        // rest (read-only; not in the open-order list, see
        // triggeredTpslInputs)
        ...triggeredTpslInputs(positions),
      ],
    [openOrders, ui, readOnly, tick, positions],
  );
  const groups = useMemo(() => groupOrders(inputs, tick), [inputs, tick]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  /**
   * The orders being dragged. A group's key includes phase and price
   * (groupOrders): it changes from `…:idle` to `…:dragging` once dragging
   * starts and again on every tick step — move / end still carry the key
   * from pointer-down, so a lookup by key would miss and the line would get
   * stuck "dragging". So record the ids at pointer-down and rely only on
   * those afterwards
   */
  const draggingIds = useRef<string[]>([]);

  const orderLines = useMemo<OrderLineDraw[]>(
    () =>
      groups.map((g) => {
        // `TP` `SL` (#1047): only on an idle, actionable, hovered line (or
        // always-visible); not shown if no order in the group can take them
        const buttons =
          g.phase === 'idle' &&
          g.interactive &&
          tpslDrag === null &&
          (alwaysButtons || hoveredKey === g.key)
            ? orderTpslButtons(
                g.orders.flatMap((m) => {
                  const o = byId.get(m.orderId);
                  return o && m.interactive ? [o] : [];
                }),
              )
            : undefined;
        const zoneOrder =
          buttons && hoveredButton?.key === g.key
            ? g.orders.map((m) => byId.get(m.orderId)).find((o) => o)
            : undefined;
        const zone =
          zoneOrder && hoveredButton
            ? orderTpslZone(zoneOrder, hoveredButton.side)
            : undefined;
        return {
          key: g.key,
          kind: 'order' as const,
          price: g.price,
          tone: g.side === 'buy' ? ('up' as const) : ('down' as const),
          // A triggered stop's order wears the stop's colour on its tag, so
          // it doesn't pass for an ordinary buy (groupLabelInput's triggered)
          ...triggeredTone(g),
          phase: g.phase,
          interactive: g.interactive,
          label: groupLabel(g, base, tick, compact),
          // Only highlight when triggered from "the other side": no need to
          // highlight again when hovering on the chart itself
          highlighted: g.orders.some((o) => tableHoverIds.includes(o.orderId)),
          ...(buttons ? { buttons } : {}),
          ...(zone ? { zone } : {}),
        };
      }),
    [
      groups,
      base,
      tick,
      compact,
      tableHoverIds,
      alwaysButtons,
      hoveredKey,
      byId,
      tpslDrag,
      hoveredButton,
    ],
  );
  /** The leg being dragged out, appended after the order lines */
  const tpslPreview = useMemo(() => {
    const o = tpslDrag?.orderIds[0]
      ? byId.get(tpslDrag.orderIds[0])
      : undefined;
    return o && tpslDrag
      ? orderTpslPreviewLine(o, tpslDrag.side, tpslDrag.price, tick)
      : undefined;
  }, [tpslDrag, byId, tick]);
  const linesWithPreview = useMemo(
    () => [...orderLines, ...legs.lines, ...(tpslPreview ? [tpslPreview] : [])],
    [orderLines, legs.lines, tpslPreview],
  );

  const find = (id: string) => byIdRef.current.get(id);
  const groupOf = (key: string) => groupsRef.current.find((g) => g.key === key);
  /**
   * Orders in the group that can be grabbed and canceled (read-only ones
   * stay out of the pick menu)
   */
  const grabbable = (g: OrderGroup) =>
    g.orders.filter((o) => o.interactive).map((o) => o.orderId);
  /** Orders in the group that can take attached TP/SL (#1047) */
  const tpslable = (g: OrderGroup) =>
    g.orders.flatMap((m) => {
      const o = find(m.orderId);
      return m.interactive && o && orderTpslEligible(o) ? [o.orderId] : [];
    });

  /**
   * Open the attached TP/SL dialog for a group's `TP` / `SL` (a click, or a
   * drag released at `trigger`): one order goes straight in, a same-price
   * merged group picks which first (same as #951's amend / cancel)
   */
  const openTpsl = (
    ids: readonly string[],
    side: 'tp' | 'sl',
    trigger?: string,
  ) => {
    const at = trigger === undefined ? {} : { trigger };
    if (ids.length === 1 && ids[0]) beginTpsl({ orderId: ids[0], side, ...at });
    else if (ids.length > 1)
      setPicking({ mode: 'tpsl', orderIds: [...ids], side, ...at });
  };

  /**
   * One order's attached TP/SL change from the chart (#1664): a new leg
   * dragged out of `TP` / `SL`, a leg line dragged, or a leg's ×. With the
   * #1039 switch for it off, the dialog's own request (planOrderTpslDirect)
   * is sent from here; otherwise — or when the chart can't judge it alone —
   * the dialog opens as before. Same-price groups have already picked their
   * order (openTpsl → picker → here), so the switch is read after the pick.
   *
   * Always the dialog: a plain click (nothing dragged), removing a stop
   * (`cancel-stop-loss` is locked on), a stale order list, an order the
   * request can't touch (platform legs, reduce-only, no price — the dialog
   * says why).
   */
  const beginTpsl = (d: TpslAsk) => {
    const action: ConfirmAction = d.remove
      ? d.side === 'tp'
        ? 'cancel-take-profit'
        : 'cancel-stop-loss'
      : d.lineKey
        ? 'drag-amend'
        : 'drag-tpsl';
    const o = find(d.orderId);
    if (
      !exchange ||
      !o ||
      (d.trigger === undefined && !d.remove) ||
      ordersStaleRef.current ||
      needsConfirmNow(action)
    ) {
      setTpsl(d);
      return;
    }
    // Computed on the order as the list has it now (at release), not as it
    // was when the drag started
    const plan = planOrderTpslDirect({
      order: o,
      exchange,
      edit: d.remove
        ? { removeSide: d.side }
        : { focusSide: d.side, trigger: d.trigger, shiftLimit: true },
      grid: gridOf(tickRef.current),
      leverage: orderLeverageBadge(o, positionOf(o)).leverage,
    });
    if (plan.kind === 'dialog') {
      setTpsl(d);
      return;
    }
    if (plan.kind !== 'submit') {
      if (plan.kind === 'refused') toast.warning(plan.reason);
      if (d.lineKey) legs.reset(d.lineKey);
      return;
    }
    if (d.lineKey) legs.applied({ ...d, lineKey: d.lineKey });
    else if (d.trigger !== undefined)
      legs.placing(d.orderId, d.side, Number(d.trigger));
    const lineKey = d.lineKey;
    // A promise, not mutate's callbacks: the mutation is shared by every
    // line, and a second submit before this one answers would drop the
    // first one's revert (same as beginDragAmend). Rejections (409
    // amend_in_progress, 422 …) are toasted by the mutation itself; the line
    // goes back to what the order says
    tpslAmend.mutateAsync(plan.req).catch(() => {
      legs.reset(lineKey ?? orderTpslLineKey(d.orderId, d.side));
    });
  };

  const openAmend = (orderId: string, price: number) => {
    const o = find(orderId);
    if (!o) return;
    setAmending({
      order: o,
      price: decStr(price, decimalsOf(tickRef.current) || 8),
      submitted: false,
    });
  };
  /**
   * Amend from a price-tag tap (#1005): dialog prefilled with the original
   * price. The line first enters "awaiting confirm" — startAmend only
   * accepts lines coming from that state, otherwise after submit the line
   * wouldn't show "改单中" (Amending); if the user cancels, onClose clears it
   * as usual
   */
  const openAmendInPlace = (orderId: string) => {
    const o = find(orderId);
    if (!o) return;
    const price = Number(o.price);
    setLine(orderId, { phase: 'confirming', price, since: Date.now() });
    openAmend(orderId, price);
  };

  /**
   * × / pick menu chose an order to cancel: if the "撤单" (Cancel order)
   * confirmation is off in settings (#1039), cancel directly — the order
   * table's same submitPerpCancel; the line still enters "撤单中"
   * (Canceling) and snaps back on failure
   */
  const beginCancel = (o: ActivityOrder) => {
    if (!exchange || needsConfirmNow('cancel-order')) {
      setCanceling({ order: o, submitted: false });
      return;
    }
    setLine(o.orderId, startCancel(Date.now()));
    submitPerpCancel(cancel, exchange, o, {
      onError: () => setLine(o.orderId, undefined),
    });
  };
  /**
   * Line released (or one order picked from several at the same price): if
   * "拖动委托线后直接改单" (Amend directly after dragging an order line) is
   * off in settings (#1039), submit the amend dialog's mutation directly at
   * the release price (quantity unchanged); otherwise open the dialog with
   * the new price prefilled
   */
  const beginDragAmend = (orderId: string, price: number) => {
    const o = find(orderId);
    if (!o) return;
    if (!exchange || needsConfirmNow('drag-amend')) {
      openAmend(orderId, price);
      return;
    }
    const newPrice = decStr(price, decimalsOf(tickRef.current) || 8);
    setUi((prev) => {
      const next = new Map(prev);
      const line = startAmend(
        prev.get(orderId),
        Number(o.price),
        newPrice,
        Date.now(),
      );
      if (line) next.set(orderId, line);
      else next.delete(orderId);
      return next;
    });
    // Rejected / timed out: the line snaps back to the actual price; the
    // notice comes from the mutation's toast (same as the dialog's onFailed).
    // A promise, not mutate's callbacks: the mutation is shared by every
    // line, and a second drag before this one answers would drop them (see
    // submitPerpCancel)
    amend
      .mutateAsync({
        exchange,
        accountId: o.accountId,
        symbol: o.ref.symbol,
        orderId: o.orderId,
        newPrice,
      })
      .catch(() => setLine(orderId, undefined));
  };

  const groupDrag: OrderDragCallbacks = {
    canGrab: (key) => {
      const g = groupOf(key);
      return !!g && g.phase === 'idle' && g.interactive;
    },
    start: (key) => {
      const g = groupOf(key);
      if (!g) return;
      draggingIds.current = grabbable(g);
      // A group drags together: same-price orders are drawn on one line
      // anyway; pick the specific one after release
      setUi((prev) => {
        const next = new Map(prev);
        for (const id of draggingIds.current) {
          next.set(id, {
            phase: 'dragging',
            price: g.price,
            since: Date.now(),
          });
        }
        return next;
      });
    },
    move: (_key, raw) => {
      // Jump by tick while dragging: whichever tick the line stops at is
      // what the release uses
      const p = snapPriceToTick(raw, tickRef.current);
      const ids = draggingIds.current;
      if (p === undefined || ids.length === 0) return;
      setUi((prev) => {
        let next: Map<string, LineUi> | undefined;
        for (const id of ids) {
          const line = prev.get(id);
          if (line?.phase !== 'dragging' || line.price === p) continue;
          next ??= new Map(prev);
          next.set(id, { ...line, price: p });
        }
        return next ?? prev;
      });
    },
    end: (_key, raw) => {
      const dragged = draggingIds.current;
      draggingIds.current = [];
      // The ones still there: one of a group filling mid-drag used to drop
      // the whole drag if it was the first (2026-10-21 review)
      const ids = dragged.filter((id) => find(id) !== undefined);
      const first = ids[0] ? find(ids[0]) : undefined;
      if (!first) {
        setUi((prev) => {
          const next = new Map(prev);
          for (const id of dragged) next.delete(id);
          return next;
        });
        return;
      }
      const line = releaseDrag(
        raw,
        Number(first.price),
        tickRef.current,
        Date.now(),
      );
      setUi((prev) => {
        const next = new Map(prev);
        for (const id of dragged) next.delete(id);
        for (const id of ids) if (line) next.set(id, line);
        return next;
      });
      if (line?.price === undefined) return;
      if (ids.length === 1) {
        beginDragAmend(first.orderId, line.price);
      } else {
        setPicking({
          mode: 'amend',
          orderIds: ids,
          price: line.price,
        });
      }
    },
    close: (key) => {
      const g = groupOf(key);
      if (!g) return;
      const ids = grabbable(g);
      if (ids.length === 1 && ids[0]) {
        const o = find(ids[0]);
        if (o) beginCancel(o);
      } else if (ids.length > 1) {
        setPicking({ mode: 'cancel', orderIds: ids });
      }
    },
    tap: (key, ref) => {
      const g = groupOf(key);
      // In-flight groups (amending / canceling) don't respond: the result is
      // about to come back, and another dialog would only stack two requests
      if (g?.phase !== 'idle') return;
      const ids = g.orders.flatMap((m) => {
        const o = find(m.orderId);
        return o && isDraggableOrder(o) ? [o.orderId] : [];
      });
      const groupIds = g.orders.map((m) => m.orderId);
      // Only exchange-placed orders of a triggered TP / SL: nothing Hoko
      // can act on or describe beyond the label, so say where to handle it
      if (groupIds.every(isTriggeredOrderId)) {
        toast.info(t('perp-chart-triggered-tpsl-order-readonly'));
        return;
      }
      // Nothing here can be amended / canceled from the chart: still open the
      // dialog when there's something to read (touch has no hover card —
      // a post-only order's info would otherwise never show); the dialog
      // then says why there are no buttons
      if (ids.length === 0 && !infoRows(groupIds, ref)) {
        toast.info(t('perp-chart-tap-readonly'));
        return;
      }
      setActing({
        orderIds: ids,
        // The dialog's title keeps the full wording on small screens too:
        // the compact tag (#1661) only shortens what's drawn on the line
        label: groupLabel(g, base, tick, false),
        groupIds,
        ...(ref !== undefined ? { ref } : {}),
      });
    },
    amend: {
      can: (key) => {
        const g = groupOf(key);
        return (
          !readOnly &&
          !!g &&
          g.phase === 'idle' &&
          g.interactive &&
          grabbable(g).length > 0
        );
      },
      // Same as the tag menu's "修改" (Amend): one order goes straight to the
      // dialog, a same-price group picks first
      open: (key) => {
        const g = groupOf(key);
        if (!g) return;
        const ids = grabbable(g);
        if (ids.length === 1 && ids[0]) openAmendInPlace(ids[0]);
        else if (ids.length > 1) setPicking({ mode: 'amend', orderIds: ids });
      },
    },
    button: (key, id) => {
      const side = orderTpslSideOfButton(id);
      const g = groupOf(key);
      if (!side || g?.phase !== 'idle') return;
      openTpsl(tpslable(g), side);
    },
    // Dragged out of `TP` / `SL` (see lib/vela/order-tpsl.ts): a preview
    // line while held, the dialog prefilled on a valid release. A
    // finger drags them too (a tablet); lifted in place it taps (tapPresses)
    buttonDrag: {
      can: (key, id) => {
        const g = groupOf(key);
        return (
          !readOnly &&
          orderTpslSideOfButton(id) !== undefined &&
          g?.phase === 'idle' &&
          tpslable(g).length > 0
        );
      },
      move: (key, id, raw) => {
        const side = orderTpslSideOfButton(id);
        const px = snapPriceToTick(raw, tickRef.current);
        if (!side || px === undefined) return;
        setTpslDrag((d) => {
          if (d) return d.price === px ? d : { ...d, price: px };
          const g = groupOf(key);
          const ids = g ? tpslable(g) : [];
          return ids.length > 0 ? { orderIds: ids, side, price: px } : null;
        });
      },
      end: (key, id, raw) => {
        const held = tpslDrag;
        setTpslDrag(null);
        const side = orderTpslSideOfButton(id);
        if (!side) return;
        // Not dragged (a click): the dialog, empty, as before
        if (Number.isNaN(raw)) {
          const g = groupOf(key);
          if (g?.phase === 'idle') openTpsl(tpslable(g), side);
          return;
        }
        // The group's key doesn't change during a button drag (the order line
        // itself isn't dragged), so it still finds the group if the release
        // came before the first move rendered
        const g = groupOf(key);
        const ids = (held?.orderIds ?? (g ? tpslable(g) : [])).filter((oid) =>
          find(oid),
        );
        const first = ids[0] ? find(ids[0]) : undefined;
        const px = snapPriceToTick(raw, tickRef.current);
        if (!first || px === undefined) return;
        const why = orderTpslRefusal(first, side, px);
        if (why) {
          toast.warning(why);
          return;
        }
        openTpsl(ids, side, decStr(px, decimalsOf(tickRef.current) || 8));
      },
      // Esc mid-drag: the preview goes; no dialog (end(NaN) would open the
      // empty one, as a click does)
      cancel: () => setTpslDrag(null),
    },
    buttonHover: (key, id) => {
      const side = id === undefined ? undefined : orderTpslSideOfButton(id);
      setHoveredButton((cur) =>
        key === undefined || side === undefined
          ? cur === null
            ? cur
            : null
          : cur?.key === key && cur.side === side
            ? cur
            : { key, side },
      );
    },
    buttonTitle: (key, id) => {
      const side = orderTpslSideOfButton(id);
      const g = groupOf(key);
      if (!side || !g) return undefined;
      const set = tpslable(g).every((oid) => {
        const o = find(oid);
        return o !== undefined && hasOrderTpslLeg(o, side);
      });
      return t(
        side === 'tp'
          ? set
            ? 'perp-chart-order-tp-edit'
            : 'perp-chart-order-tp-add'
          : set
            ? 'perp-chart-order-sl-edit'
            : 'perp-chart-order-sl-add',
      );
    },
    hover: (key) => {
      setHoveredKey(key);
      const g = key ? groupOf(key) : undefined;
      if (g)
        setHover(
          g.orders.map((o) => o.orderId),
          'chart',
        );
      else clearHover('chart');
    },
    labelHover: infoCard.labelHover,
  };
  /**
   * Attached-leg lines (`order-tpsl:…`, routed here by the chart) go to their
   * host; order groups as before. Hovering a leg line lights its order's row
   * in the orders table
   */
  const isLeg = (key: string | undefined) =>
    key !== undefined && legs.orderIdOf(key) !== undefined;
  const orderDrag: OrderDragCallbacks = {
    ...groupDrag,
    canGrab: (key) => (isLeg(key) ? legs.canGrab(key) : groupDrag.canGrab(key)),
    start: (key) => (isLeg(key) ? legs.start(key) : groupDrag.start(key)),
    move: (key, price, perPx) =>
      isLeg(key) ? legs.move(key, price) : groupDrag.move(key, price, perPx),
    end: (key, price, perPx) =>
      isLeg(key) ? legs.end(key, price) : groupDrag.end(key, price, perPx),
    close: (key) => (isLeg(key) ? legs.close(key) : groupDrag.close(key)),
    tap: (key, ref) =>
      isLeg(key) ? legs.open(key) : groupDrag.tap?.(key, ref),
    amend: {
      can: (key) =>
        isLeg(key)
          ? !readOnly && legs.canOpen(key)
          : groupDrag.amend?.can(key) === true,
      open: (key) => (isLeg(key) ? legs.open(key) : groupDrag.amend?.open(key)),
    },
    hover: (key) => {
      if (!isLeg(key)) {
        groupDrag.hover?.(key);
        return;
      }
      setHoveredKey(undefined);
      const id = key === undefined ? undefined : legs.orderIdOf(key);
      if (id) setHover([id], 'chart');
    },
    labelHover: (key, anchor, ref) =>
      infoCard.labelHover(isLeg(key) ? undefined : key, anchor, ref),
    lineTitle: (key) =>
      isLeg(key) ? t('perp-chart-order-tpsl-line-title') : undefined,
  };

  /**
   * Pick menu closed without choosing (or the other one chosen): the rest go
   * from "awaiting confirm" back to the original price
   */
  const releasePicked = (keepId?: string) => {
    if (!picking) return;
    setUi((prev) => {
      const next = new Map(prev);
      for (const id of picking.orderIds) {
        if (id !== keepId && prev.get(id)?.phase === 'confirming') {
          next.delete(id);
        }
      }
      return next;
    });
    setPicking(null);
    // Hover highlight on menu rows: mouseleave may not fire when the overlay
    // unmounts, leaving that table row lit forever
    clearHover('chart');
  };

  const cancelAll = async (ids: string[]) => {
    if (!exchange) return;
    setCancelingAll({ orderIds: ids, running: true });
    // Cancel one by one: the cancel API is single-order, and firing
    // concurrently hits the same account's rate limit; whichever fails goes
    // back to idle
    for (const id of ids) {
      const o = find(id);
      if (!o) continue;
      setLine(id, startCancel(Date.now()));
      try {
        await cancel.mutateAsync({
          exchange,
          accountId: o.accountId,
          symbol: o.ref.symbol,
          orderId: o.orderId,
        });
      } catch {
        setLine(id, undefined);
      }
    }
    setCancelingAll(null);
  };

  const tpslOrder = tpsl ? find(tpsl.orderId) : undefined;
  /**
   * The order being amended, as the list has it now: the dialog compares
   * against its price and "改单中" (Amending) waits for the list to move off
   * it. The snapshot taken when the dialog opened went stale when the order
   * was amended elsewhere meanwhile — the line then dropped "Amending" at
   * once and snapped back before the amend landed (2026-10-21 review)
   */
  const amendOrder = amending
    ? (find(amending.order.orderId) ?? amending.order)
    : undefined;
  /**
   * Position for the leverage fallback (same as the order table's
   * matchOrderPosition: a buy that isn't reduce-only guesses long)
   */
  const positionOf = (o: ActivityOrder) => {
    const wantLong = o.reduceOnly ? o.side === 'sell' : o.side === 'buy';
    return (
      positions.find((p) => p.side === (wantLong ? 'long' : 'short')) ??
      positions[0]
    );
  };

  /**
   * Info rows for a group's orders (hover card / tap dialog), read live by
   * id: a partial fill or an amend landing updates the open card
   */
  const infoRows = (ids: readonly string[], ref: number | undefined) => {
    const orders = ids.flatMap((id) => {
      const o = find(id);
      return o ? [o] : [];
    });
    // A group of exchange-placed triggered TP / SL orders has no listed
    // order to describe (triggeredTpslInputs): no card
    if (orders.length === 0) return undefined;
    const info = exchange
      ? orderGroupInfo(orders, positions, ref, exchange, feeRate)
      : undefined;
    return info ? (
      <OrderInfoRows info={info} orders={orders} tick={tick} base={base} />
    ) : undefined;
  };
  const shownGroup = infoCard.shown
    ? groups.find((g) => g.key === infoCard.shown?.key)
    : undefined;
  const hoverRows =
    infoCard.shown && shownGroup?.phase === 'idle'
      ? infoRows(
          shownGroup.orders.map((m) => m.orderId),
          infoCard.shown.ref,
        )
      : undefined;
  const dialogs = (
    <>
      {infoCard.shown && hoverRows ? (
        <LineInfoCard anchor={infoCard.shown.anchor}>{hoverRows}</LineInfoCard>
      ) : null}
      {amending && exchange ? (
        <AmendOrderDialog
          order={amendOrder ?? amending.order}
          exchange={exchange}
          initialPrice={amending.price}
          onSubmitted={(sent) => {
            setAmending((a) => (a ? { ...a, submitted: true } : a));
            setUi((prev) => {
              const id = amending.order.orderId;
              const next = new Map(prev);
              // Draw at the price the dialog actually sent (the user may have
              // changed the price again / only the quantity)
              const line = startAmend(
                prev.get(id),
                Number((amendOrder ?? amending.order).price),
                sent.newPrice,
                Date.now(),
              );
              if (line) next.set(id, line);
              else next.delete(id);
              return next;
            });
          }}
          // Rejected / timed out: the line snaps back to the actual price
          // and the dialog closes too (notice from the mutation's toast); to
          // retry, drag again
          onFailed={() => {
            setLine(amending.order.orderId, undefined);
            setAmending(null);
          }}
          onClose={() => {
            // Success also lands here: by then the line is "改单中"
            // (Amending), left to await the re-check. Only lines still
            // "awaiting confirm" (user canceled) snap back
            setUi((prev) => {
              const line = prev.get(amending.order.orderId);
              if (line?.phase !== 'confirming') return prev;
              const next = new Map(prev);
              next.delete(amending.order.orderId);
              return next;
            });
            setAmending(null);
          }}
        />
      ) : null}
      {canceling && exchange ? (
        <CancelOrderConfirmDialog
          order={canceling.order}
          exchange={exchange}
          simulated={simulated}
          base={base}
          tick={tick}
          cancel={cancel}
          onSubmitted={() => {
            setCanceling((c) => (c ? { ...c, submitted: true } : c));
            setLine(canceling.order.orderId, startCancel(Date.now()));
          }}
          onFailed={() => {
            // Cancel rejected: the dialog stays (retry or keep the order),
            // back to "not submitted" — if the order vanishes later, notify
            // as usual
            setCanceling((c) => (c ? { ...c, submitted: false } : c));
            setLine(canceling.order.orderId, undefined);
          }}
          onClose={() => setCanceling(null)}
        />
      ) : null}
      {acting ? (
        <OrderActionDialog
          title={acting.label}
          count={acting.orderIds.length}
          info={infoRows(acting.groupIds, acting.ref)}
          onAmend={() => {
            const ids = acting.orderIds;
            setActing(null);
            if (ids.length === 1 && ids[0]) openAmendInPlace(ids[0]);
            else setPicking({ mode: 'amend', orderIds: ids });
          }}
          onCancel={() => {
            const ids = acting.orderIds;
            setActing(null);
            const o = ids.length === 1 && ids[0] ? find(ids[0]) : undefined;
            if (o) beginCancel(o);
            else setPicking({ mode: 'cancel', orderIds: ids });
          }}
          onClose={() => setActing(null)}
        />
      ) : null}
      {picking ? (
        <OrderPickerDialog
          mode={picking.mode}
          orders={picking.orderIds.flatMap((id) => {
            const o = find(id);
            return o ? [o] : [];
          })}
          base={base}
          tick={tick}
          {...(picking.mode === 'tpsl' ? { side: picking.side } : {})}
          {...(picking.mode === 'amend' && picking.price !== undefined
            ? { toPrice: picking.price }
            : {})}
          onPick={(id) => {
            const p = picking;
            releasePicked(id);
            if (p.mode === 'tpsl') {
              beginTpsl({
                orderId: id,
                side: p.side,
                ...(p.trigger === undefined ? {} : { trigger: p.trigger }),
              });
            } else if (p.mode === 'amend') {
              // From a drag it carries the target price; from a tag tap it
              // doesn't, so open at the original price
              if (p.price === undefined) openAmendInPlace(id);
              else beginDragAmend(id, p.price);
            } else {
              const o = find(id);
              if (o) beginCancel(o);
            }
          }}
          onCancelAll={() => {
            const ids = picking.orderIds;
            setPicking(null);
            clearHover('chart');
            setCancelingAll({ orderIds: ids, running: false });
          }}
          onClose={() => releasePicked()}
        />
      ) : null}
      {tpslOrder && tpsl && exchange ? (
        <PerpOrderTpslDialog
          // Reseed on a different order / side (the dialog's draft is frozen
          // at mount)
          key={`${tpsl.orderId}:${tpsl.side}:${tpsl.trigger ?? ''}:${tpsl.remove ? 'rm' : ''}`}
          // List polling: while the dialog is open the latest snapshot wins
          // (same as the order table)
          order={tpslOrder}
          exchange={exchange}
          tick={tick}
          leverage={
            orderLeverageBadge(tpslOrder, positionOf(tpslOrder)).leverage
          }
          focusSide={tpsl.remove ? undefined : tpsl.side}
          initialTrigger={tpsl.trigger}
          removeSide={tpsl.remove ? tpsl.side : undefined}
          onApplied={() => {
            if (tpsl.lineKey) legs.applied({ ...tpsl, lineKey: tpsl.lineKey });
          }}
          onClose={() => {
            if (tpsl.lineKey) legs.dialogClosed(tpsl.lineKey);
            setTpsl(null);
          }}
        />
      ) : null}
      {cancelingAll ? (
        <CancelAllConfirmDialog
          orders={cancelingAll.orderIds.flatMap((id) => {
            const o = find(id);
            return o ? [o] : [];
          })}
          base={base}
          tick={tick}
          running={cancelingAll.running}
          onConfirm={() => void cancelAll(cancelingAll.orderIds)}
          onClose={() => setCancelingAll(null)}
        />
      ) : null}
    </>
  );

  return { orderLines: linesWithPreview, orderDrag, dialogs };
}

const NO_POSITIONS: readonly PerpPanelPosition[] = [];
/** Stable empty for the hover selector (a new [] per call re-renders) */
const NO_IDS: readonly string[] = [];

/**
 * A group's price-tag text: side, order count (only when more than one),
 * total quantity, reduce-only mark, price. In-flight groups show their
 * state ("改单中 / 撤单中" (Amending / Canceling)).
 */
function groupLabel(
  g: OrderGroup,
  base: string,
  tick: string | undefined,
  /** The compact tag (#1661 / #1705) */
  compact: boolean,
): string {
  if (g.phase === 'amending') {
    return `${t('perp-chart-amending')} ${fmtPrice(g.price, tick)}`;
  }
  // Canceling also includes the price (#964): when several groups at the
  // same price are staggered, text alone can't tell which one is canceling
  if (g.phase === 'canceling') {
    return `${t('perp-chart-canceling')} ${fmtPrice(g.price, tick)}`;
  }
  return orderGroupText(groupLabelInput(g), base, tick, { compact });
}

/**
 * Tag colour of a group placed by a triggered TP / SL leg: the leg's
 * colour (TP up, SL down), whatever the order side
 */
function triggeredTone(g: OrderGroup): { labelTone?: 'up' | 'down' } {
  const leg = groupLabelInput(g).triggered;
  if (!leg) return {};
  return { labelTone: leg === 'tp' ? 'up' : 'down' };
}

/**
 * Today's orders show only h:m:s; orders resting across days include
 * month/day, otherwise two "09:41:30" can't be told apart by day
 */
function fmtTime(ts: number): string {
  const time = fmtHms(ts);
  if (sameZonedDay(ts, Date.now())) return time;
  return `${fmtMonthDay(ts)} ${time}`;
}

/**
 * One row in the pick menu: order time, exchange order id suffix,
 * quantity, reduce-only. The suffix is for "two same-size orders placed in
 * the same second" (observed: orders from scripts / rapid clicks have
 * identical times)
 */
function OrderRow({ order, base }: { order: ActivityOrder; base: string }) {
  return (
    <span className='flex min-w-0 items-center gap-3 font-mono text-xs'>
      <span className='text-muted-foreground'>
        {fmtTime(order.exchangeCreatedTs ?? order.createdTs)}
      </span>
      <span className='text-muted-foreground'>#{order.orderId.slice(-6)}</span>
      <span>
        {fmtSize(order.quantity)} {base}
      </span>
      {order.reduceOnly ? (
        <span className='rounded bg-secondary px-1 py-0.25 font-sans text-[10px] text-muted-foreground'>
          {t('perp-chart-reduce-only')}
        </span>
      ) : null}
    </span>
  );
}

/**
 * After a same-price merged group is dragged / × tapped: pick the specific
 * order (#951). Cancel mode also has "全部撤单" (Cancel all), which still
 * requires one more confirm (CancelAllConfirmDialog).
 */
function OrderPickerDialog({
  mode,
  orders,
  base,
  tick,
  toPrice,
  side,
  onPick,
  onCancelAll,
  onClose,
}: {
  mode: 'amend' | 'cancel' | 'tpsl';
  orders: ActivityOrder[];
  base: string;
  tick: string | undefined;
  toPrice?: number;
  /** `tpsl` mode: whether `TP` or `SL` was tapped (#1047) */
  side?: 'tp' | 'sl';
  onPick: (orderId: string) => void;
  onCancelAll: () => void;
  onClose: () => void;
}) {
  const price = orders[0]?.price;
  const setHover = useOrderHover((s) => s.set);
  const clearHover = useOrderHover((s) => s.clear);
  return (
    <ModalSheet onClose={onClose} className='md:w-100'>
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {mode === 'amend'
            ? t('perp-chart-pick-amend-title')
            : mode === 'tpsl'
              ? t('perp-chart-pick-tpsl-title')
              : t('perp-chart-pick-cancel-title')}
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {mode === 'tpsl'
            ? t('perp-chart-pick-tpsl-hint', {
                n: orders.length,
                price: fmtPrice(price, tick),
              })
            : mode === 'amend'
              ? toPrice === undefined
                ? t('perp-chart-pick-amend-hint-same', {
                    n: orders.length,
                    price: fmtPrice(price, tick),
                  })
                : t('perp-chart-pick-amend-hint', {
                    n: orders.length,
                    from: fmtPrice(price, tick),
                    to: fmtPrice(toPrice, tick),
                  })
              : t('perp-chart-pick-cancel-hint', {
                  n: orders.length,
                  price: fmtPrice(price, tick),
                })}
        </div>
        <ul className='flex flex-col divide-y divide-border rounded-md border border-border'>
          {orders.map((o) => (
            <li key={o.orderId}>
              <button
                type='button'
                onClick={() => onPick(o.orderId)}
                // Hovering a row lights the matching row in the order table
                // (dimmed by the overlay but visible): the table has no order
                // id suffix, so this is how to match which order it is
                onMouseEnter={() => setHover([o.orderId], 'chart')}
                onMouseLeave={() => clearHover('chart')}
                className='flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-secondary/60'
              >
                <OrderRow order={o} base={base} />
                <span
                  className={cn(
                    'shrink-0 text-xs',
                    mode === 'cancel' ? 'text-destructive' : 'text-primary',
                  )}
                >
                  {mode === 'tpsl'
                    ? side && hasOrderTpslLeg(o, side)
                      ? t(
                          side === 'tp'
                            ? 'perp-chart-order-tp-edit'
                            : 'perp-chart-order-sl-edit',
                        )
                      : t(
                          side === 'sl'
                            ? 'perp-chart-order-sl-add'
                            : 'perp-chart-order-tp-add',
                        )
                    : mode === 'amend'
                      ? t('option-amend')
                      : t('order-cancel-order-action')}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {mode === 'cancel' ? (
          <button
            type='button'
            onClick={onCancelAll}
            className='rounded-lg border border-destructive/60 py-2.5 font-semibold text-destructive text-sm hover:bg-destructive/10'
          >
            {t('perp-chart-cancel-all', { n: orders.length })}
          </button>
        ) : null}
      </div>
    </ModalSheet>
  );
}

/**
 * Action menu after tapping a price tag on touch (#1005): amend / cancel.
 * Both buttons open the order table's two existing dialogs (via the pick
 * menu first when there are several); it submits nothing itself. The title
 * is the text on that group's price tag
 */
function OrderActionDialog({
  title,
  count,
  info,
  onAmend,
  onCancel,
  onClose,
}: {
  title: string;
  count: number;
  /** The info rows the desktop hover card shows (perp-chart-line-info) */
  info?: ReactNode;
  onAmend: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  return (
    // A pure action menu: tapping outside / Esc closes it (2026-11-13)
    <ModalSheet onClose={onClose} dismissible className='md:w-100'>
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        {/* pr-8 clears the shell's absolute ✕ (same as ChartTapMenu) */}
        <div className='break-words pr-8 font-mono font-semibold text-sm'>
          {title}
        </div>
        {count > 1 ? (
          <div className='text-[11px] text-muted-foreground'>
            {t('perp-chart-tap-multi-hint', { n: count })}
          </div>
        ) : null}
        {info ? (
          <div className='max-h-[45dvh] overflow-y-auto rounded-md border border-border p-2.5 text-[11px]'>
            {info}
          </div>
        ) : null}
        {count === 0 ? (
          <div className='text-[11px] text-muted-foreground'>
            {t('perp-chart-tap-readonly')}
          </div>
        ) : null}
        <div className={cn('flex gap-2.5', count === 0 && 'hidden')}>
          <button
            type='button'
            onClick={onAmend}
            className='flex-1 rounded-lg border border-input py-2.5 font-semibold text-sm hover:bg-secondary/60'
          >
            {t('option-amend')}
          </button>
          <button
            type='button'
            onClick={onCancel}
            className='flex-1 rounded-lg border border-destructive/60 py-2.5 font-semibold text-destructive text-sm hover:bg-destructive/10'
          >
            {t('order-cancel-order-action')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}

/**
 * Confirm for "全部撤单" (Cancel all): lists these orders, and after
 * confirming each goes through the same cancel path one by one
 */
function CancelAllConfirmDialog({
  orders,
  base,
  tick,
  running,
  onConfirm,
  onClose,
}: {
  orders: ActivityOrder[];
  base: string;
  tick: string | undefined;
  running: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ModalSheet
      onClose={() => {
        if (!running) onClose();
      }}
      closable={!running}
      className='md:w-100'
    >
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {t('perp-chart-cancel-all-confirm-title', { n: orders.length })}
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {t('perp-chart-cancel-all-confirm-hint')}
        </div>
        <ul className='flex flex-col divide-y divide-border rounded-md border border-border'>
          {orders.map((o) => (
            <li
              key={o.orderId}
              className='flex items-center justify-between gap-3 px-3 py-2'
            >
              <OrderRow order={o} base={base} />
              <span className='font-mono text-xs'>
                {fmtPrice(o.price, tick)}
              </span>
            </li>
          ))}
        </ul>
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={running}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-keep-order')}
          </button>
          <button
            type='button'
            onClick={onConfirm}
            disabled={running}
            className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
          >
            {running
              ? t('order-canceling')
              : t('perp-chart-cancel-all-confirm')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
