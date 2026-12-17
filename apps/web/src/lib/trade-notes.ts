import type { TradeNoteDoc, TradeNoteView } from '@hoko/schemas';
import {
  type QueryClient,
  type QueryKey,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { t } from '@/i18n';
import { api } from './api';

/**
 * Trade-note writes (#1984; reused by the review page, #1985).
 *
 * Notes have no read endpoint: they ride on the rows they belong to
 * (positions, open / history orders, plan orders, review rows), so a write
 * only has to refetch those lists — see `tradeNoteQueryKeys`.
 */

/**
 * Where a note is stored. One per anchor kind of `/trade-notes/*`:
 * - `order`    hoko.orders.id (`localOrderId` on order rows)
 * - `plan`     the plan order's ledger row (`planRequestId` on trigger rows)
 * - `position` a lot of the position (`noteAnchorLotId` on position rows,
 *              `id` on review rows)
 */
export type TradeNoteTarget =
  | { kind: 'order'; orderId: string }
  | { kind: 'plan'; planRequestId: string }
  | { kind: 'position'; anchorLotId: string };

export interface SaveTradeNoteVars {
  target: TradeNoteTarget;
  /** `null` = delete (what TradeNoteDialog sends for Delete and empty Save) */
  doc: TradeNoteDoc | null;
}

/**
 * The note of `notes` that is stored on `target`'s layer — the one an
 * editor on that row edits. A position row lists its open / add order notes
 * too; only the `position` note is its own (and it may sit on another lot
 * of the position than `noteAnchorLotId`, so it's matched by kind, not id)
 */
export function ownTradeNote(
  target: TradeNoteTarget,
  notes: readonly TradeNoteView[] | undefined,
): TradeNoteView | undefined {
  if (!notes) return undefined;
  switch (target.kind) {
    case 'position':
      return notes.find((n) => n.kind === 'position');
    case 'order':
      return notes.find((n) => n.orderId === target.orderId);
    case 'plan':
      return notes.find((n) => n.planRequestId === target.planRequestId);
  }
}

/**
 * The anchor to write to: an existing position note is rewritten on the lot
 * it already sits on — writing `noteAnchorLotId` instead would create a
 * second position note beside it
 */
export function writeTargetOf(
  target: TradeNoteTarget,
  notes: readonly TradeNoteView[] | undefined,
): TradeNoteTarget {
  if (target.kind !== 'position') return target;
  const own = ownTradeNote(target, notes);
  return own?.anchorLotId
    ? { kind: 'position', anchorLotId: own.anchorLotId }
    : target;
}

/**
 * Lists that carry notes of `target`'s layer, as query-key prefixes:
 * - every layer shows on the position rows (`perp-positions`,
 *   `option-positions`: order notes are listed there as open / add) and the
 *   review rows (`positions-history`);
 * - order and plan notes also sit on the order tables (`activity`: open
 *   orders, order history, trigger orders all live under it).
 */
export function tradeNoteQueryKeys(target: TradeNoteTarget): QueryKey[] {
  const keys: QueryKey[] = [
    ['perp-positions'],
    ['option-positions'],
    ['positions-history'],
  ];
  if (target.kind !== 'position') keys.push(['activity']);
  return keys;
}

export function invalidateTradeNoteQueries(
  queryClient: QueryClient,
  target: TradeNoteTarget,
): Promise<void> {
  return Promise.all(
    tradeNoteQueryKeys(target).map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  ).then(() => undefined);
}

/** Error text by status, shared by PUT and DELETE */
function failure(status: number, deleting: boolean): Error {
  if (status === 404) return new Error(t('trade-note-table-not-found'));
  if (status === 400) return new Error(t('trade-note-invalid'));
  if (status === 429) return new Error(t('trade-note-table-rate-limited'));
  return new Error(
    deleting
      ? t('trade-note-table-delete-failed')
      : t('trade-note-table-save-failed'),
  );
}

/**
 * `PUT /trade-notes/...`: writes (or overwrites) the note on `target`.
 * Returns the stored note; `undefined` when the doc was empty (the server
 * deleted instead)
 */
export async function putTradeNote(
  target: TradeNoteTarget,
  doc: TradeNoteDoc,
): Promise<TradeNoteView | undefined> {
  const notes = api['trade-notes'];
  const json = { doc };
  const res =
    target.kind === 'order'
      ? await notes.orders[':orderId'].$put({
          param: { orderId: target.orderId },
          json,
        })
      : target.kind === 'plan'
        ? await notes['plan-orders'][':planRequestId'].$put({
            param: { planRequestId: target.planRequestId },
            json,
          })
        : await notes.positions[':anchorLotId'].$put({
            param: { anchorLotId: target.anchorLotId },
            json,
          });
  if (res.status !== 200) throw failure(res.status, false);
  const body = (await res.json()) as { note?: TradeNoteView };
  return body.note;
}

/** `DELETE /trade-notes/...` (idempotent: no note is still ok) */
export async function deleteTradeNote(target: TradeNoteTarget): Promise<void> {
  const notes = api['trade-notes'];
  const res =
    target.kind === 'order'
      ? await notes.orders[':orderId'].$delete({
          param: { orderId: target.orderId },
        })
      : target.kind === 'plan'
        ? await notes['plan-orders'][':planRequestId'].$delete({
            param: { planRequestId: target.planRequestId },
          })
        : await notes.positions[':anchorLotId'].$delete({
            param: { anchorLotId: target.anchorLotId },
          });
  if (res.status !== 200) throw failure(res.status, true);
}

/**
 * Save or delete one note: `doc: null` → DELETE, otherwise PUT (the dialog
 * already turns an empty doc into `null`, so the server's "empty PUT
 * deletes" rule is never relied on).
 *
 * Never retried (`retry: 0`): a write is the user's explicit action, and the
 * error stays in the dialog for them to resend — an automatic resend after
 * an unknown outcome could overwrite a newer save from another tab. Lists
 * are refetched on success only; on failure nothing changed server-side
 * that the rows would show.
 */
export function useSaveTradeNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['trade_note_save'],
    retry: 0,
    mutationFn: async ({ target, doc }: SaveTradeNoteVars) => {
      if (doc === null) {
        await deleteTradeNote(target);
        return undefined;
      }
      return putTradeNote(target, doc);
    },
    onSuccess: (_note, { target }) =>
      invalidateTradeNoteQueries(queryClient, target),
  });
}
