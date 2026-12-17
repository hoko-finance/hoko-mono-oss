import type { TpslTemplateUpsert } from '@hoko/schemas';
import { useState } from 'react';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  fetchInflightPage,
  type InflightOrderRow,
  type InflightSummary,
  useAbandonPropagation,
  usePropagateWithEdit,
  usePropagationRun,
  useRetryPropagation,
} from '@/lib/tpsl-propagate';

/**
 * Three-way dialog when editing a template: **new orders only / sync-update
 * N in-flight orders / cancel**.
 *
 * "Sync" goes through `propagate-with-edit` (one transaction edits the
 * template + creates a run); after the 202 it polls the run to render
 * per-order progress — execution runs asynchronously in the engine's
 * long-running worker.
 *
 * The dialog must show **how many orders fall in each of the four excluded
 * categories**, otherwise the "N 笔" (N orders) the user sees won't match
 * their own sense of the in-flight count and they'll think some were missed:
 * - triggered (the leg already hit the exchange; changing the trigger price
 *   can't affect it);
 * - protection canceled (what the user explicitly canceled can't be revived
 *   by propagation);
 * - gap orders (legs never built; protection recovery goes through the
 *   attach entry point);
 * - protection on the exchange side (can't be taken over in this phase).
 */
export function PropagateDialog({
  templateId,
  templateVersion,
  inflight,
  payload,
  runId,
  onRunStarted,
  onOnlyNew,
  saving = false,
  onClose,
}: {
  templateId: string;
  /** "The old version I saw" — the CAS precondition */
  templateVersion: number;
  inflight: InflightSummary;
  payload: TpslTemplateUpsert;
  /** The run already created (after clicking sync): renders progress if set */
  runId?: string;
  onRunStarted: (runId: string) => void;
  /** "仅新订单生效" (New orders only) is a plain PUT, run by the caller */
  onOnlyNew: () => void;
  /**
   * Whether the caller's PUT is in flight: all three buttons lock meanwhile;
   * a double click would send twice (the second always 409s)
   */
  saving?: boolean;
  onClose: () => void;
}) {
  const propagate = usePropagateWithEdit();
  const run = usePropagationRun(runId);
  const retry = useRetryPropagation();
  const abandon = useAbandonPropagation();
  const excluded = inflight.excluded;
  /**
   * Rows appended from later pages (the first page comes from props; later
   * pages are fetched via "加载更多" (Load more))
   */
  const [extraOrders, setExtraOrders] = useState<InflightOrderRow[]>([]);
  const [nextCursor, setNextCursor] = useState(inflight.cursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const shownOrders = [...inflight.orders, ...extraOrders];
  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await fetchInflightPage(templateId, nextCursor);
      setExtraOrders((prev) => [...prev, ...page.orders]);
      setNextCursor(page.cursor);
    } catch {
      // On failure leave the button in place for the user to retry; the list
      // itself is unaffected (sync covers everything)
    } finally {
      setLoadingMore(false);
    }
  };
  // In-flight perp orders aren't listed (propagation only plans options,
  // audit W-L3); older api versions don't send this field
  const perpUnsupported = excluded.perpUnsupported ?? 0;
  const excludedTotal =
    excluded.triggered +
    excluded.tpslCanceled +
    excluded.noLegs +
    excluded.exchangeAttached +
    perpUnsupported;

  if (runId) {
    const data = run.data;
    const counts = data?.counts ?? {};
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const done = (counts.succeeded ?? 0) + (counts.skipped ?? 0);
    const failed = counts.failed ?? 0;
    return (
      <ModalSheet onClose={onClose} className='md:w-115'>
        <div className={MODAL_BODY}>
          <div className='mb-1 font-bold text-base'>
            {t('tpsl-sync-progress')}
          </div>
          <div className='mb-3 text-[11px] text-muted-foreground'>
            {tNodes('tpsl-v0-total-processed-v2', {
              v0: done + failed,
              total,
              v2: data?.status ? ` · ${data.status}` : '',
            })}
          </div>
          <div className='max-h-64 overflow-y-auto rounded-md border border-input'>
            {(data?.items ?? []).map((i, idx) => (
              <div
                key={i.localOrderId}
                className={`flex items-center justify-between gap-2 p-2 text-[11px] ${
                  idx ? 'border-border border-t' : ''
                }`}
              >
                <span className='font-mono'>{i.localOrderId.slice(0, 8)}</span>
                <span
                  className={
                    i.status === 'succeeded'
                      ? 'text-success'
                      : i.status === 'failed'
                        ? 'text-destructive'
                        : 'text-muted-foreground'
                  }
                >
                  {i.status === 'succeeded'
                    ? i.partial
                      ? t('tpsl-partially-applied')
                      : t('tpsl-synced')
                    : i.status === 'failed'
                      ? t('tpsl-failed-v0', {
                          v0: i.error
                            ? t('tpsl-error', { error: i.error })
                            : '',
                        })
                      : i.status === 'skipped'
                        ? t('tpsl-skipped-v0', {
                            v0: i.error
                              ? t('tpsl-error', { error: i.error })
                              : '',
                          })
                        : t('tpsl-waiting')}
                </span>
              </div>
            ))}
          </div>
          <div className='mt-3 flex gap-2.5'>
            <button
              type='button'
              onClick={onClose}
              className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
            >
              {t('order-close')}
            </button>
            {failed > 0 && (
              <button
                type='button'
                onClick={() => retry.mutate(runId)}
                disabled={retry.isPending}
                className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm disabled:opacity-60'
              >
                {t('tpsl-retry-failures')}
              </button>
            )}
            {data?.status === 'partial' && (
              <button
                type='button'
                onClick={() => abandon.mutate(runId)}
                disabled={abandon.isPending}
                className='rounded-lg border border-destructive/60 px-3 py-2.5 text-destructive text-sm disabled:opacity-60'
              >
                {t('tpsl-stop')}
              </button>
            )}
          </div>
        </div>
      </ModalSheet>
    );
  }

  // "Submitting" has two sources: this dialog's propagate, and the caller's
  // "仅新订单生效" (New orders only) PUT. Checking only the former leaves all
  // three buttons clickable while the PUT is in flight
  const busy = propagate.isPending || saving;
  return (
    <ModalSheet onClose={onClose} closable={!busy} className='md:w-115'>
      <div className={MODAL_BODY}>
        <div className='mb-1 font-bold text-base'>
          {t('tpsl-which-orders-should-change-apply')}
        </div>
        <div className='mb-3 text-[11px] text-muted-foreground'>
          {tNodes('tpsl-v0-order-flight-currently-protected-strategy', {
            v0: <b>{inflight.count}</b>,
            v1:
              inflight.count > shownOrders.length &&
              t('tpsl-length-shown-all-count-still-synced', {
                length: shownOrders.length,
                count: inflight.count,
              }),
          })}
        </div>

        {shownOrders.length > 0 && (
          <div className='max-h-40 overflow-y-auto rounded-md border border-input text-[11px]'>
            {shownOrders.map((o, i) => (
              <div
                key={o.localOrderId}
                className={`flex justify-between gap-2 p-2 ${i ? 'border-border border-t' : ''}`}
              >
                <span className='font-mono'>{o.symbol}</span>
                <span className='text-muted-foreground'>
                  {tNodes('tpsl-v0-leg', { v0: o.legs })}
                </span>
              </div>
            ))}
          </div>
        )}
        {/* If the server returns a cursor, someone must consume it —
            otherwise "展示前 50 笔" (Showing first 50) is a dead end and a
            heavy user can never see order #51 to check it */}
        {nextCursor && (
          <button
            type='button'
            disabled={loadingMore}
            onClick={loadMore}
            className='mt-1.5 w-full rounded-md border border-input py-1.5 text-[11px] text-muted-foreground hover:border-primary disabled:opacity-60'
          >
            {loadingMore
              ? t('shell-loading')
              : t('tpsl-load-more-orders-flight')}
          </button>
        )}

        {excludedTotal > 0 && (
          <div className='mt-2 text-[11px] text-faint leading-relaxed'>
            {tNodes('tpsl-excludedtotal-more-excluded-from-sync-v1', {
              excludedTotal,
              v1:
                excluded.triggered > 0 &&
                t('tpsl-triggered-already-fired', {
                  triggered: excluded.triggered,
                }),
              v2:
                excluded.tpslCanceled > 0 &&
                t('tpsl-tpslcanceled-had-protection-removed', {
                  tpslCanceled: excluded.tpslCanceled,
                }),
              v3:
                excluded.noLegs > 0 &&
                t('tpsl-nolegs-have-no-managed-legs', {
                  noLegs: excluded.noLegs,
                }),
              v4:
                excluded.exchangeAttached > 0 &&
                t('tpsl-exchangeattached-protected-exchange-side', {
                  exchangeAttached: excluded.exchangeAttached,
                }),
              v5:
                perpUnsupported > 0 &&
                t('tpsl-perpunsupported-perp-orders-flight-they-not', {
                  perpUnsupported,
                }),
            })}
          </div>
        )}

        <div className='mt-3.5 flex flex-col gap-2'>
          <button
            type='button'
            disabled={busy}
            onClick={() =>
              propagate.mutate(
                {
                  templateId,
                  expectedVersion: templateVersion,
                  input: payload,
                },
                { onSuccess: (r) => onRunStarted(r.runId) },
              )
            }
            className='w-full rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
          >
            {propagate.isPending
              ? t('auth-submitting')
              : t('tpsl-update-these-count-order-flight', {
                  count: inflight.count,
                })}
          </button>
          <button
            type='button'
            disabled={busy}
            onClick={onOnlyNew}
            className='w-full rounded-lg border border-input py-2.5 text-sm disabled:opacity-60'
          >
            {saving
              ? t('tpsl-saving')
              : t('tpsl-new-orders-only-orders-flight-keep')}
          </button>
          <button
            type='button'
            disabled={busy}
            onClick={onClose}
            className='w-full py-1.5 text-muted-foreground text-xs'
          >
            {t('order-cancel')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
