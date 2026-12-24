import type { ExchangeId, PerpPanelPosition } from '@hoko/schemas';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { positionIdentity } from '@/lib/chart-overlays';
import { needsConfirmNow } from '@/lib/confirm-prefs';
import { useReversePerpPosition } from '@/lib/perp-orders';
import type { LineActionCallbacks } from '@/lib/vela/chart-trading';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import {
  BREAK_EVEN_BUTTON,
  decorateEntryLines,
  type PositionLinePhase,
  type PositionLineUi,
  type PositionLineUiMap,
  positionOfEntryKey,
  REVERSE_BUTTON,
  settlePositionLines,
} from '@/lib/vela/position-lines';
import {
  type PositionConfirmMode,
  PositionMarketConfirm,
  reverseRequestOf,
  usePositionMarketClose,
} from './perp-positions-panel';

/**
 * Host side of actions on the perp chart's entry line (#1043, epic #1041):
 * × = market close all, the hover "⇅" = reverse.
 *
 * Decision (#1035 item 1): both open the **same** confirm dialog as the
 * position table (`PositionMarketConfirm`) and submit through the same
 * mutation (`usePositionMarketClose` / `useReversePerpPosition` +
 * `reverseRequestOf`) — no new path. Confirmation (#1039): × is governed by
 * the "市价全平" (Market close all) toggle (`close-all`, the same setting as
 * position rows); when off, tapping closes immediately — still the same
 * mutation, just without the dialog; reverse always confirms (`reverse`
 * can't be turned off). The tap menu's "保本全平" (Close all at break-even)
 * always confirms too: the "市价全平" toggle doesn't cover it — whether it
 * fills now or rests as a limit depends on the price at that moment, and the
 * dialog is the only place that says which.
 *
 * Accepted ≠ effective: after confirming, the line shows "平仓中… / 反手中…"
 * (Closing… / Reversing…) until that position changes in the position list
 * or 20s times out (criteria in lib/vela/position-lines.ts). Desktop only:
 * on small screens (readOnly) the entry line stays read-only; see the
 * small-screen Issue.
 */
export function useChartPositionActions({
  exchange,
  simulated,
  tick,
  positions,
  stale,
  readOnly,
  alwaysButtons = false,
}: {
  exchange: ExchangeId | undefined;
  simulated: boolean | undefined;
  tick: string | undefined;
  /**
   * Positions for the current account and contract (already filtered by
   * useChartOverlayData)
   */
  positions: readonly PerpPanelPosition[];
  /**
   * Position data can't be trusted right now (last refresh failed, what's
   * left is an old snapshot): same as the position row's `stale`, actions
   * are blocked — reverse is "close then open", and reversing against a
   * position long gone opens a brand-new exposure out of nowhere
   */
  stale: boolean;
  readOnly: boolean;
  /**
   * Entry-line buttons always visible (chart settings "常显" (Always show),
   * #1046); by default they appear on hover
   */
  alwaysButtons?: boolean;
}): {
  /**
   * Adds the entry line's × / "⇅" and in-flight state to the layer's lines
   * (other lines unchanged)
   */
  decorate: (lines: readonly OrderLineDraw[]) => OrderLineDraw[];
  lineActions: LineActionCallbacks;
  dialogs: ReactNode;
} {
  const [ui, setUi] = useState<PositionLineUiMap>(() => new Map());
  const [hovered, setHovered] = useState<string | undefined>();
  /**
   * Which position, asking about what. Stored by identity (not the position
   * object): numbers in the confirm dialog must follow list refreshes
   */
  const [confirming, setConfirming] = useState<{
    who: string;
    mode: PositionConfirmMode;
    /**
     * This item's confirmation is turned off in settings (#1039): no dialog,
     * submit on mount
     */
    direct: boolean;
  } | null>(null);
  /**
   * The one confirmed in the dialog whose request is in flight (matched by
   * object, like onClose's "only clear your own"). Not judged by
   * `ui.has(who)`: as soon as the position leaves the list,
   * settlePositionLines clears the in-flight state on that tick, and the
   * next tick would still treat it as "gone"
   */
  const [submitted, setSubmitted] = useState<typeof confirming>(null);
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const find = (who: string) =>
    positionsRef.current.find((p) => positionIdentity(p) === who);

  useEffect(() => {
    setUi((prev) => settlePositionLines(prev, positions, Date.now()));
  }, [positions]);
  // While in flight, check the timeout every second: even if the re-check
  // never catches up, the line must not stay at "平仓中" (Closing) forever
  const inFlight = ui.size > 0;
  useSettleWhileBusy(inFlight, () =>
    setUi((prev) =>
      settlePositionLines(prev, positionsRef.current, Date.now()),
    ),
  );
  // The position vanished while the confirm is open and not yet submitted
  // (closed elsewhere / liquidated / account switched): close it and say so.
  // The confirm-free one is being submitted, and the position vanishing is
  // exactly the result it wants, so that isn't "gone"; the same goes for
  // one already submitted from the dialog (#1084): the private WS often
  // refreshes the list ahead of the HTTP response (the server holds it for
  // the terminal-state re-check) — the position vanishes after close-all,
  // the side flips after reverse — and prompting "可能已平仓或被强平" (May
  // have been closed or liquidated) right after the user's own action is a
  // false alarm, so just close the dialog. Nor can the dialog stay open
  // waiting for the response to clear it: a lingering confirming would pop
  // the dialog again when the next position with the same identity appears
  // (same family as #1080)
  const confirmingGone =
    confirming !== null &&
    !confirming.direct &&
    !positions.some((p) => positionIdentity(p) === confirming.who)
      ? submitted === confirming
        ? 'own'
        : 'elsewhere'
      : null;
  useEffect(() => {
    if (!confirmingGone) return;
    setConfirming(null);
    if (confirmingGone === 'elsewhere')
      toast.info(t('perp-chart-position-gone'));
  }, [confirmingGone]);

  const canAct = !readOnly && !stale && exchange !== undefined;
  const decorate = useMemo(
    () => (lines: readonly OrderLineDraw[]) =>
      decorateEntryLines(lines, {
        ui,
        hovered,
        canAct,
        tick,
        always: alwaysButtons,
      }),
    [ui, hovered, canAct, tick, alwaysButtons],
  );

  const open = (key: string, mode: PositionConfirmMode) => {
    const who = positionOfEntryKey(key);
    if (!who || !find(who) || ui.has(who)) return;
    // Read at the moment of the tap (in the callback, not during render);
    // reverse and break-even always confirm
    const direct = mode === 'closeAll' && !needsConfirmNow('close-all');
    setConfirming({ who, mode, direct });
  };
  const lineActions: LineActionCallbacks = {
    close: (key) => open(key, 'closeAll'),
    button: (key, id) => {
      if (id === REVERSE_BUTTON) open(key, 'reverse');
      else if (id === BREAK_EVEN_BUTTON) open(key, 'breakEven');
    },
    hover: (key) => setHovered(key?.startsWith('entry:') ? key : undefined),
  };

  const position = confirming ? find(confirming.who) : undefined;
  const mark = (who: string, phase: PositionLinePhase, quantity: string) =>
    setUi((prev) => {
      const next = new Map(prev);
      const line: PositionLineUi = { phase, since: Date.now(), quantity };
      next.set(who, line);
      return next;
    });
  /** The request answered: from now on a size change counts as landed */
  const answered = (who: string) =>
    setUi((prev) => {
      const line = prev.get(who);
      if (!line || line.answered) return prev;
      const next = new Map(prev);
      next.set(who, { ...line, answered: true });
      return settlePositionLines(next, positionsRef.current, Date.now());
    });
  const unmark = (who: string) =>
    setUi((prev) => {
      if (!prev.has(who)) return prev;
      const next = new Map(prev);
      next.delete(who);
      return next;
    });

  const dialogs =
    confirming && position && exchange ? (
      <ChartPositionConfirm
        // A different position gets a different idempotency key
        // (usePositionMarketClose derives it from the position signature)
        key={`${confirming.who}:${confirming.mode}`}
        position={position}
        exchange={exchange}
        simulated={simulated}
        tick={tick}
        mode={confirming.mode}
        direct={confirming.direct}
        onSubmitted={() => {
          setSubmitted(confirming);
          mark(
            confirming.who,
            confirming.mode === 'reverse' ? 'reversing' : 'closing',
            position.quantity,
          );
        }}
        onAnswered={() => answered(confirming.who)}
        onFailed={() => {
          // Rejected: the dialog stays for retry; if the position vanishes
          // after this, that's "elsewhere" again
          const mine = confirming;
          setSubmitted((c) => (c === mine ? null : c));
          unmark(mine.who);
        }}
        // Only clear your own: by the time the request settles, the
        // component may be long unmounted and the user may have opened a new
        // dialog on another position (#1080)
        onClose={() => {
          const mine = confirming;
          setConfirming((c) => (c === mine ? null : c));
        }}
      />
    ) : null;

  return { decorate, lineActions, dialogs };
}

/**
 * Confirm dialog + submit for one position. A separate component because
 * the close-all idempotency key (usePositionMarketClose) follows that
 * position and can only be created once it's known which one.
 */
function ChartPositionConfirm({
  position,
  exchange,
  simulated,
  tick,
  mode,
  direct,
  onSubmitted,
  onAnswered,
  onFailed,
  onClose,
}: {
  position: PerpPanelPosition;
  exchange: ExchangeId;
  simulated: boolean | undefined;
  tick: string | undefined;
  mode: PositionConfirmMode;
  /**
   * Confirm-free (#1039): renders no confirm dialog, submits on mount, and
   * is unmounted by onClose after the request settles
   */
  direct: boolean;
  onSubmitted: () => void;
  /** Accepted: the line may now settle on a size change (see `answered`) */
  onAnswered: () => void;
  onFailed: () => void;
  onClose: () => void;
}) {
  const { close, closeAll } = usePositionMarketClose(position, exchange);
  const reverse = useReversePerpPosition();
  const pending = close.isPending || reverse.isPending;
  const submit = (breakEvenPrice?: string) => {
    // Enter in-flight first: while the request is in flight the line should
    // read "平仓中" (Closing); revert on reject (the reject reason comes from
    // the mutation's toast, the dialog stays for retry). A break-even close
    // that rests doesn't move the position: the line settles back after the
    // usual timeout and the resting order shows as its own order line
    onSubmitted();
    if (mode === 'reverse') {
      // mutateAsync: the settle callback isn't lost on unmount (same as
      // closeAll, #1080)
      reverse.mutateAsync(reverseRequestOf(position, exchange)).then(() => {
        onAnswered();
        onClose();
      }, onFailed);
    } else {
      closeAll(
        {
          // Confirm-free ones are already cleared below; clearing again here
          // is a no-op (onClose only clears its own)
          onSuccess: () => {
            onAnswered();
            onClose();
          },
          onError: onFailed,
        },
        breakEvenPrice,
      );
    }
  };
  // Confirm-free submits only once: under StrictMode the effect runs twice;
  // a ref blocks the second one
  const fired = useRef(false);
  useEffect(() => {
    if (!direct || fired.current) return;
    fired.current = true;
    submit();
    // Clear on submit (#1080): in-flight is managed by the line's ui state,
    // not by this confirming waiting to settle. Previously it was cleared
    // only in the callback; when the position left the list before the
    // response, the component unmounted, the callback was dropped, and
    // confirming stayed on this `who` forever — as soon as the next position
    // with the same side and margin mode appeared (another open / a limit
    // fill / switching to another contract), the component remounted with a
    // fresh ref and sent another market close-all on the spot
    onClose();
  });
  if (direct) return null;
  return (
    <PositionMarketConfirm
      position={position}
      exchange={exchange}
      simulated={simulated}
      tick={tick}
      mode={mode}
      pending={pending}
      onConfirm={() => submit()}
      onBreakEven={(price) => submit(price)}
      onClose={onClose}
    />
  );
}
