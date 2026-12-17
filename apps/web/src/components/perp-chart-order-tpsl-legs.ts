import type { ActivityOrder } from '@hoko/schemas';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { decStr } from '@/lib/option-format';
import { decimalsOf } from '@/lib/price-format';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import { snapPriceToTick } from '@/lib/vela/order-lines';
import {
  type OrderTpslLegState,
  orderTpslDrawnLegs,
  orderTpslLegEditable,
  orderTpslLegLines,
  orderTpslLineKey,
  orderTpslRefusal,
  parseOrderTpslLineKey,
  settleOrderTpslLegs,
} from '@/lib/vela/order-tpsl';

/** What the order host's TP/SL dialog is asked to open with */
export interface OrderTpslLegDialog {
  orderId: string;
  side: 'tp' | 'sl';
  /** Dragged to: prefills (replaces) that side's trigger */
  trigger?: string;
  /** The ×: that side's leg already removed in the dialog */
  remove?: true;
  /** The line it came from: its in-flight state follows the dialog */
  lineKey: string;
}

const NO_LINES: OrderLineDraw[] = [];

/**
 * Host of the lines for TP/SL attached to resting orders (see
 * lib/vela/order-tpsl.ts, `orderTpslLegLines`): drawing, the drag, the ×
 * and the label tap / double-click — every one of them ends in `open`, which
 * useChartTrading turns into either the order TP/SL dialog or (#1039's
 * switch off, #1664) a direct submit of the dialog's own request; this host
 * only keeps the lines' in-flight states. Keys are `order-tpsl:…`; the chart
 * routes those to the order host, which hands them here.
 */
export function useOrderTpslLegs({
  openOrders,
  tick,
  readOnly,
  compact,
  show,
  open,
}: {
  openOrders: readonly ActivityOrder[];
  tick: string | undefined;
  /** Small screen / tick unknown: drawn, nothing grabbable, no × */
  readOnly: boolean;
  /** Compact tags (#1661 / #1705, the panel's `compactTagsOf`) */
  compact: boolean;
  /** The chart's TP/SL layer toggle */
  show: boolean;
  open: (d: OrderTpslLegDialog) => void;
}) {
  const [ui, setUi] = useState<ReadonlyMap<string, OrderTpslLegState>>(
    () => new Map(),
  );
  const ordersRef = useRef(openOrders);
  ordersRef.current = openOrders;
  const tickRef = useRef(tick);
  tickRef.current = tick;

  const set = (key: string, state: OrderTpslLegState | undefined) =>
    setUi((prev) => {
      const next = new Map(prev);
      if (state) next.set(key, state);
      else next.delete(key);
      return next;
    });

  useEffect(() => {
    setUi((prev) => settleOrderTpslLegs(prev, openOrders, Date.now()));
  }, [openOrders]);
  const busy = [...ui.values()].some(
    (s) =>
      s.phase === 'amending' ||
      s.phase === 'canceling' ||
      s.phase === 'placing',
  );
  useSettleWhileBusy(busy, () =>
    setUi((prev) => settleOrderTpslLegs(prev, ordersRef.current, Date.now())),
  );

  const lines = useMemo(
    () =>
      show
        ? orderTpslLegLines(
            openOrders,
            ui,
            tick,
            readOnly || tick === undefined,
            { compact },
          )
        : NO_LINES,
    [show, openOrders, ui, tick, readOnly, compact],
  );
  const linesRef = useRef(lines);
  linesRef.current = lines;

  const lineOf = (key: string) => linesRef.current.find((l) => l.key === key);
  const legOf = (key: string) => {
    const id = parseOrderTpslLineKey(key);
    const o = id
      ? ordersRef.current.find((x) => x.orderId === id.orderId)
      : undefined;
    const leg =
      id && o
        ? orderTpslDrawnLegs(o).find(
            (l) => l.side === id.side && l.stage === id.stage,
          )
        : undefined;
    return id && o && leg ? { id, order: o, leg: leg.leg } : undefined;
  };
  /** Opening the dialog from a line (not a drag): say why it can't edit */
  const openFrom = (key: string, extra: { remove?: true } = {}) => {
    const l = legOf(key);
    if (!l || lineOf(key)?.phase !== 'idle') return;
    if (!orderTpslLegEditable(l.order) || l.id.stage !== undefined) {
      toast.info(t('perp-chart-order-tpsl-readonly'));
      return;
    }
    open({ orderId: l.order.orderId, side: l.id.side, lineKey: key, ...extra });
  };

  return {
    lines,
    canGrab: (key: string) => {
      const line = lineOf(key);
      return line?.draggable === true && line.phase === 'idle';
    },
    start: (key: string) => {
      const l = legOf(key);
      if (!l) return;
      set(key, {
        phase: 'dragging',
        price: Number(l.leg.triggerPrice),
        since: Date.now(),
      });
    },
    move: (key: string, raw: number) => {
      const px = snapPriceToTick(raw, tickRef.current);
      if (px === undefined) return;
      setUi((prev) => {
        const cur = prev.get(key);
        if (cur?.phase !== 'dragging' || cur.price === px) return prev;
        return new Map(prev).set(key, { ...cur, price: px });
      });
    },
    end: (key: string, raw: number) => {
      const l = legOf(key);
      const px = Number.isFinite(raw)
        ? snapPriceToTick(raw, tickRef.current)
        : undefined;
      // Barely moved / back where it was / the order went away mid-drag
      if (!l || px === undefined || px === Number(l.leg.triggerPrice)) {
        set(key, undefined);
        return;
      }
      const why = orderTpslRefusal(l.order, l.id.side, px);
      if (why) {
        toast.warning(why);
        set(key, undefined);
        return;
      }
      // Waits at the new price while the dialog is open
      set(key, { phase: 'confirming', price: px, since: Date.now() });
      open({
        orderId: l.order.orderId,
        side: l.id.side,
        trigger: decStr(px, decimalsOf(tickRef.current) || 8),
        lineKey: key,
      });
    },
    close: (key: string) => openFrom(key, { remove: true }),
    /** Tap on touch / double-click the label: the dialog on that side */
    open: openFrom,
    canOpen: (key: string) => lineOf(key)?.phase === 'idle',
    orderIdOf: (key: string) => parseOrderTpslLineKey(key)?.orderId,
    /**
     * The dialog's submit was accepted: "改单中 / 撤单中" until the order's
     * legs read back changed (or 20s)
     */
    applied: (d: OrderTpslLegDialog) => {
      const l = legOf(d.lineKey);
      // Opened by a tap / double-click with nothing dragged: the dialog may
      // have changed only the other side, and this line would sit in
      // "改单中" for 20s; the refreshed list moves it anyway
      if (!l || (!d.remove && d.trigger === undefined)) return;
      const before = Number(l.leg.triggerPrice);
      setUi((prev) => {
        const cur = prev.get(d.lineKey);
        const price = d.remove ? before : (cur?.price ?? before);
        return new Map(prev).set(d.lineKey, {
          phase: d.remove ? 'canceling' : 'amending',
          price,
          since: Date.now(),
          from: l.leg.triggerPrice,
        });
      });
    },
    /**
     * A new leg sent straight from the order line's `TP` / `SL` (#1664):
     * "挂单中" at its price until the order reads back a leg on that side
     * (or 20s)
     */
    placing: (orderId: string, side: 'tp' | 'sl', price: number) => {
      const key = orderTpslLineKey(orderId, side);
      // That side already had a leg (a same-price group's picked order did):
      // it's a reprice of the drawn line, settled when its trigger changes
      const had = legOf(key);
      set(
        key,
        had
          ? {
              phase: 'amending',
              price,
              since: Date.now(),
              from: had.leg.triggerPrice,
            }
          : { phase: 'placing', price, since: Date.now() },
      );
    },
    /**
     * A direct submit was refused / rejected: whatever the line was doing
     * (waiting, amending, placing), it goes back to what the order says
     */
    reset: (lineKey: string) => set(lineKey, undefined),
    /** The dialog closed: a line still waiting in it goes back */
    dialogClosed: (lineKey: string) =>
      setUi((prev) =>
        prev.get(lineKey)?.phase === 'confirming'
          ? (() => {
              const next = new Map(prev);
              next.delete(lineKey);
              return next;
            })()
          : prev,
      ),
  };
}
