import type { ExchangeId } from '@hoko/schemas';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from 'react-toastify';
import { PerpPositionTpslDialog } from '@/components/tpsl/perp-position-tpsl-dialog';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import { type PriceLevel, positionIdentity } from '@/lib/chart-overlays';
import { needsConfirmNow } from '@/lib/confirm-prefs';
import { positionCtxOf } from '@/lib/perp-leg-drafts';
import {
  PerpRequestError,
  usePerpPriceGrid,
  useSetPerpProtection,
} from '@/lib/perp-orders';
import {
  breakevenCarried,
  breakevenOnOf,
  ladderOnOf,
  protectionRequest,
  seedProtection,
  tpFilledOf,
} from '@/lib/perp-protection-set';
import { newRule, type PositionRuleDraft } from '@/lib/position-tpsl-rules';
import { decimalsOf } from '@/lib/price-format';
import type { LineActionCallbacks } from '@/lib/vela/chart-trading';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import { snapPriceToTick } from '@/lib/vela/order-lines';
import { positionOfEntryKey } from '@/lib/vela/position-lines';
import {
  type ChartPosition,
  type DragLeg,
  decorateDragButtons,
  dragOutDraft,
  dragPreviewLine,
  dropRefusal,
  legOfButton,
  type PlacingLine,
  placingLineDraw,
  positionDragZone,
  positionHasLeg,
  settlePlacing,
} from '@/lib/vela/tpsl-drag';

/**
 * Host side of dragging a TP / SL out of the perp chart's entry line
 * (#1046, epic #1041). Criteria and copy in lib/vela/tpsl-drag.ts.
 *
 * Releasing opens the position's TP/SL dialog (protection-set editor,
 * `PerpPositionTpslDialog`) with a new leg prefilled — the closest entry
 * point for "add a leg" (the order panel's adhoc dialog is for orders not
 * yet filled). When #1039's "拖出止盈止损" (Drag out TP/SL) confirmation is
 * off, no editor is shown and the **same** protection-set request is
 * submitted directly (`protectionRequest` + `useSetPerpProtection`); but if
 * adding this leg would invalidate active breakeven (TP closing the full
 * position), the editor still opens — that's a side effect the user can't
 * see.
 *
 * Accepted ≠ effective: after submit, "挂单中…" (Placing…) is drawn at that
 * price until the new leg shows in the protection list or 20s times out.
 * Desktop only: touch-dragging a line = panning the chart (#949), and on
 * small screens (readOnly) the entry line has no buttons.
 */
export function useChartTpslDrag({
  exchange,
  feeRate,
  tick,
  positions,
  protection,
  stale,
  readOnly,
  always,
}: {
  exchange: ExchangeId | undefined;
  /** The account's real taker rate (#2225); undefined = default tier */
  feeRate?: number | undefined;
  tick: string | undefined;
  positions: readonly ChartPosition[];
  /**
   * The positions' TP/SL legs, **whether or not the TP/SL layer is drawn**:
   * "this side already has a leg" is read from here, and wrap-up recognizes
   * the new leg in it. Passing it empty with the layer off brought the `TP`
   * / `SL` buttons back on a side that had a full-size leg, and a second
   * full-size one went out (2026-10-21 review)
   */
  protection: readonly PriceLevel[];
  stale: boolean;
  readOnly: boolean;
  /** Buttons always visible (chart settings, follows the account) */
  always: boolean;
}): {
  /**
   * Adds `TP` `SL` to the entry line, plus the in-drag preview line and
   * in-flight lines
   */
  decorate: (lines: readonly OrderLineDraw[]) => OrderLineDraw[];
  lineActions: Pick<
    LineActionCallbacks,
    'buttonDrag' | 'buttonTitle' | 'buttonHover' | 'hover'
  >;
  dialogs: ReactNode;
  /**
   * Open the editor to add a new leg without dragging (small-screen "设止盈 /
   * 设止损" (Set TP / Set SL) from tapping the entry-line price tag, #1050):
   * trigger price left empty for manual entry, quantity = full position;
   * same dialog, same submit path
   */
  openEditor: (who: string, leg: DragLeg) => void;
  /**
   * Place a whole-position leg at `price` without the editor ("保本止损"
   * (Break-even stop), #2527): the caller's own dialog was the confirmation,
   * whatever `drag-tpsl` says. The same request and "挂单中…" (Placing…) line
   * as a confirm-free drag-out. Returns false when not taken (another new
   * leg is open here, the position is gone): the caller has to say so
   */
  placeAt: (who: string, leg: DragLeg, price: number) => boolean;
  /** Positions with a leg from this host pending / in flight */
  busyWhos: ReadonlySet<string>;
} {
  const [hovered, setHovered] = useState<string | undefined>();
  /**
   * The `TP` / `SL` button under the pointer (#1156): its entry line shades
   * where that leg may be released
   */
  const [hoveredButton, setHoveredButton] = useState<{
    key: string;
    id: string;
  }>();
  const [drag, setDrag] = useState<{
    who: string;
    leg: DragLeg;
    price: number;
  } | null>(null);
  const [placing, setPlacing] = useState<readonly PlacingLine[]>([]);
  const [opening, setOpening] = useState<{
    who: string;
    leg: DragLeg;
    price: number;
    draft: PositionRuleDraft;
    direct: boolean;
    /**
     * This side's lines when the leg was dropped: "placed" means a line not
     * among these shows up (settlePlacing). Taken here, not when the editor
     * answers — by then a push or poll may already have listed the new leg,
     * which then counts as "before" and the "挂单中…" (Placing…) line lingers
     * 20s beside it (2026-10-21 review)
     */
    before: readonly string[];
  } | null>(null);
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const protectionRef = useRef(protection);
  protectionRef.current = protection;
  const find = (who: string) =>
    positionsRef.current.find((p) => positionIdentity(p) === who);
  /** This position side's TP/SL line keys on the list right now */
  const sideKeys = (who: string, leg: DragLeg) =>
    protectionRef.current
      .filter((l) => l.who === who && l.kind === leg)
      .map((l) => l.key);

  const settle = () =>
    setPlacing((prev) =>
      prev.length === 0
        ? prev
        : settlePlacing(
            prev,
            protectionRef.current,
            new Set(positionsRef.current.map(positionIdentity)),
            tick,
            Date.now(),
          ),
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads a ref; settle once whenever the list changes
  useEffect(settle, [protection, positions]);
  const busy = placing.length > 0;
  useSettleWhileBusy(busy, settle);

  // The position vanished while the dialog is open (closed elsewhere /
  // liquidated / account switched): close it and say so
  const openingGone =
    opening !== null &&
    !positions.some((p) => positionIdentity(p) === opening.who);
  useEffect(() => {
    if (!openingGone) return;
    setOpening(null);
    toast.info(t('perp-chart-position-gone'));
  }, [openingGone]);

  const canAct = !readOnly && !stale && exchange !== undefined;
  const idle = drag === null && opening === null;
  /**
   * This side has a leg — on the list, or submitted and not yet seen there
   * ("挂单中…" (Placing…), up to 20s): the button came back meanwhile and a
   * second drag seeded a state without the first leg, placing another
   * full-size one
   */
  const hasLeg = useCallback(
    (who: string, leg: DragLeg) =>
      positionHasLeg(protection, who, leg) ||
      placing.some((p) => p.who === who && p.leg === leg),
    [protection, placing],
  );
  const decorate = useMemo(
    () => (lines: readonly OrderLineDraw[]) => {
      const out = decorateDragButtons(lines, {
        hovered,
        always,
        canDrag: (who) =>
          canAct && idle && positions.some((p) => positionIdentity(p) === who),
        hasLeg,
      });
      const position = drag
        ? positions.find((p) => positionIdentity(p) === drag.who)
        : undefined;
      if (drag && position) {
        // The zone rides on the preview line: kept for the whole drag, so a
        // release outside it is visibly "not here" before letting go
        const zone = positionDragZone(position, drag.leg);
        out.push({
          ...dragPreviewLine({
            who: drag.who,
            leg: drag.leg,
            price: drag.price,
            position: { ...position, exchange: position.ref.exchange },
            tick,
            feeRate,
            opposite: protection
              .filter((l) => l.who === drag.who && l.kind !== drag.leg)
              .filter((l) => l.kind === 'tp' || l.kind === 'sl')
              .map((l) => l.price),
          }),
          ...(zone ? { zone } : {}),
        });
      } else if (hoveredButton && idle) {
        // Hovering `TP` / `SL`: shade that leg's zone on its entry line
        const leg = legOfButton(hoveredButton.id);
        const who = positionOfEntryKey(hoveredButton.key);
        const held = who
          ? positions.find((p) => positionIdentity(p) === who)
          : undefined;
        const zone = leg && held ? positionDragZone(held, leg) : undefined;
        const i = out.findIndex((l) => l.key === hoveredButton.key);
        const line = i >= 0 ? out[i] : undefined;
        if (zone && line) out[i] = { ...line, zone };
      }
      for (const p of placing) out.push(placingLineDraw(p, tick));
      return out;
    },
    [
      hovered,
      hoveredButton,
      always,
      canAct,
      idle,
      positions,
      hasLeg,
      drag,
      placing,
      tick,
      protection,
      feeRate,
    ],
  );

  const snap = (price: number) =>
    Number.isFinite(price) ? snapPriceToTick(price, tick) : undefined;
  const target = (key: string, id: string) => {
    const leg = legOfButton(id);
    const who = positionOfEntryKey(key);
    return leg && who ? { leg, who } : undefined;
  };

  const lineActions = {
    buttonDrag: {
      can: (key: string, id: string) => {
        const tg = target(key, id);
        return (
          tg !== undefined &&
          canAct &&
          idle &&
          !hasLeg(tg.who, tg.leg) &&
          find(tg.who) !== undefined
        );
      },
      move: (key: string, id: string, price: number) => {
        const tg = target(key, id);
        const px = snap(price);
        if (tg && px !== undefined) setDrag({ ...tg, price: px });
      },
      /** Esc mid-drag: the preview goes, nothing opens, no hint */
      cancel: () => setDrag(null),
      end: (key: string, id: string, price: number) => {
        setDrag(null);
        const tg = target(key, id);
        if (!tg) return;
        // A tap (didn't move the minimum distance) isn't a drag: say how to
        // use it
        if (Number.isNaN(price)) {
          toast.info(
            t(
              tg.leg === 'tp'
                ? 'perp-chart-drag-tp-title'
                : 'perp-chart-drag-sl-title',
            ),
          );
          return;
        }
        const position = find(tg.who);
        const px = snap(price);
        if (!position || px === undefined || !exchange) return;
        const why = dropRefusal(position, tg.leg, px);
        if (why) {
          toast.warning(why);
          return;
        }
        const trigger = px.toFixed(decimalsOf(tick));
        setOpening({
          ...tg,
          price: px,
          before: sideKeys(tg.who, tg.leg),
          draft: dragOutDraft(tg.leg, trigger, positionCtxOf(position)),
          // Read at the moment of release (in the callback, not during
          // render)
          direct: !needsConfirmNow('drag-tpsl'),
        });
      },
    },
    buttonTitle: (key: string, id: string) => {
      const leg = legOfButton(id);
      if (leg === undefined) return undefined;
      if (leg === 'sl') return t('perp-chart-drag-sl-title');
      // Underwater: the shaded zone has a lighter band (a TP there closes at
      // a loss, 2026-11-13) — the hover that shows it says what it is
      const who = positionOfEntryKey(key);
      const held = who
        ? positions.find((p) => positionIdentity(p) === who)
        : undefined;
      return held && positionDragZone(held, 'tp')?.loss
        ? t('perp-chart-drag-tp-title-loss')
        : t('perp-chart-drag-tp-title');
    },
    buttonHover: (key: string | undefined, id: string | undefined) =>
      setHoveredButton(
        key !== undefined && id !== undefined && legOfButton(id) !== undefined
          ? { key, id }
          : undefined,
      ),
    hover: (key: string | undefined) =>
      setHovered(key?.startsWith('entry:') ? key : undefined),
  } satisfies Pick<
    LineActionCallbacks,
    'buttonDrag' | 'buttonTitle' | 'buttonHover' | 'hover'
  >;

  const markPlacing = (
    who: string,
    leg: DragLeg,
    price: number,
    before: readonly string[],
  ) =>
    setPlacing((prev) => [
      ...prev,
      { who, leg, price, before, since: Date.now() },
    ]);
  const unmark = (who: string, leg: DragLeg, price: number) =>
    setPlacing((prev) =>
      prev.filter(
        (p) => !(p.who === who && p.leg === leg && p.price === price),
      ),
    );

  const position = opening ? find(opening.who) : undefined;
  let dialogs: ReactNode = null;
  if (opening && position && exchange) {
    const { who, leg, price, before } = opening;
    dialogs = opening.direct ? (
      <ChartTpslPlace
        key={opening.draft.id}
        position={position}
        exchange={exchange}
        tick={tick}
        draft={opening.draft}
        onSubmitted={() => markPlacing(who, leg, price, before)}
        onFailed={() => unmark(who, leg, price)}
        onNeedsEditor={() => setOpening({ ...opening, direct: false })}
        onClose={() => setOpening(null)}
      />
    ) : (
      <PerpPositionTpslDialog
        key={opening.draft.id}
        position={position}
        exchange={exchange}
        tick={tick}
        prefill={opening.draft}
        // Manually entered on small screens (openEditor) has no chart
        // price: no in-flight line; wait for the protection list to refresh
        onApplied={() => {
          if (Number.isFinite(price)) markPlacing(who, leg, price, before);
        }}
        onClose={() => setOpening(null)}
      />
    );
  }

  const openEditor = (who: string, leg: DragLeg) => {
    const held = find(who);
    if (!held || opening) return;
    const ctx = positionCtxOf(held);
    setOpening({
      who,
      leg,
      price: Number.NaN,
      before: sideKeys(who, leg),
      draft: newRule(leg, 'fixed', { qty: String(ctx.qty) }),
      direct: false,
    });
  };

  const placeAt = (who: string, leg: DragLeg, price: number) => {
    const held = find(who);
    if (!held || opening) return false;
    setOpening({
      who,
      leg,
      price,
      before: sideKeys(who, leg),
      draft: dragOutDraft(
        leg,
        price.toFixed(decimalsOf(tick)),
        positionCtxOf(held),
      ),
      direct: true,
    });
    return true;
  };

  const busyWhos = useMemo(
    () =>
      new Set([
        ...placing.map((p) => p.who),
        ...(opening === null ? [] : [opening.who]),
      ]),
    [placing, opening],
  );

  return { decorate, lineActions, dialogs, openEditor, placeAt, busyWhos };
}

/**
 * Confirm-free (#1039 "拖出止盈止损" (Drag out TP/SL) off): read the current
 * protection set, merge in this new leg, submit — the same request the
 * editor sends on "确认" (Confirm). Renders nothing; if the read is
 * incomplete, refresh once (same as the editor; never submit a partial
 * current state).
 */
function ChartTpslPlace({
  position,
  exchange,
  tick,
  draft,
  onSubmitted,
  onFailed,
  onNeedsEditor,
  onClose,
}: {
  position: ChartPosition;
  exchange: ExchangeId;
  tick: string | undefined;
  draft: PositionRuleDraft;
  onSubmitted: () => void;
  onFailed: () => void;
  /**
   * Has a side effect the user can't see (breakeven would be turned off):
   * go through the editor instead
   */
  onNeedsEditor: () => void;
  onClose: () => void;
}) {
  const triggers = useActivityTriggerOrders('perp');
  const { priceDp, qtyDp, lotSize } = usePerpPriceGrid(
    exchange,
    position.ref.symbol,
    tick,
  );
  const submit = useSetPerpProtection();
  const ctx = useMemo(() => positionCtxOf(position), [position]);
  const seed = useMemo(
    () =>
      triggers.data ? seedProtection(position, triggers.data, ctx) : undefined,
    [triggers.data, position, ctx],
  );
  const missing = seed !== undefined && seed.missing.length > 0;
  const refetched = useRef(false);
  useEffect(() => {
    if (!missing || refetched.current) return;
    refetched.current = true;
    void triggers.refetch();
  }, [missing, triggers]);

  const fired = useRef(false);
  // Current state stays incomplete (conditional-order query keeps failing):
  // don't leave the chart stuck "awaiting submit"; hand off to the editor,
  // which will say it can't read
  const needsEditorRef = useRef(onNeedsEditor);
  needsEditorRef.current = onNeedsEditor;
  useEffect(() => {
    const id = setTimeout(() => {
      if (!fired.current) {
        fired.current = true;
        needsEditorRef.current();
      }
    }, 10_000);
    return () => clearTimeout(id);
  }, []);
  useEffect(() => {
    if (fired.current || !seed || missing || submit.isPending) return;
    fired.current = true;
    // Seed "保本" (Breakeven) from the platform stop-loss in place (same as
    // the editor): leaving it out would turn off active breakeven
    const breakevenOn = breakevenOnOf(position, triggers.data);
    const tpFilled = tpFilledOf(position, triggers.data);
    const drafts = [...seed.drafts, draft];
    const grid = { qtyDp, lotSize };
    if (
      breakevenCarried(breakevenOn, seed.drafts, ctx, grid, tpFilled) &&
      !breakevenCarried(breakevenOn, drafts, ctx, grid, tpFilled)
    ) {
      onNeedsEditor();
      return;
    }
    const req = protectionRequest({
      p: position,
      drafts,
      existing: seed.existing,
      removed: [],
      breakeven: breakevenOn,
      ladder: ladderOnOf(position, triggers.data),
      tpFilled,
      // A new key each time: same as the editor, retries rely on the
      // server's CAS against current state, not on key convergence
      idempotencyKey: `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      ctx,
      grid: { qtyDp, lotSize, priceDp },
    });
    onSubmitted();
    // mutateAsync rather than mutate's callbacks: a submit-on-mount
    // component gets a simulated unmount / remount under dev StrictMode,
    // mutate's callbacks are dropped with it, onClose never comes, the host
    // keeps thinking it's submitting, and the entry line's TP / SL never
    // appear again (the same pitfall observed in #1049)
    submit
      .mutateAsync(req)
      .then((r) => {
        // Partial failure: the mutation already notified; drop the in-flight
        // line, the list is the source of truth
        if (!r.ok) onFailed();
      })
      .catch((e: unknown) => {
        onFailed();
        if (e instanceof PerpRequestError && e.code === 'protection_stale') {
          toast.warning(t('perp-chart-tpsl-stale'));
          void triggers.refetch();
        }
      })
      .finally(onClose);
  });
  return null;
}
