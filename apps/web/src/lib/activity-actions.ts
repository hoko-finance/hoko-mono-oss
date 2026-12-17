import type { ActivityOrder, ExchangeId } from '@hoko/schemas';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { invalidateActivity } from '@/lib/activity';
import { api } from '@/lib/api';
import { useCancelOptionOrder } from '@/lib/option-orders';
import { useCancelPerpOrder, useCancelPerpPlanOrder } from '@/lib/perp-orders';

/**
 * **Write operations** on the activity feed: cancel order, cancel conditional
 * order.
 *
 * In a separate file from the queries to avoid a dependency cycle:
 * `lib/perp-orders.ts` uses `lib/activity.ts`'s query hooks and cache
 * invalidation, while this file in turn uses its cancel mutation. With reads
 * and writes in their own files, the edge goes in only one direction.
 */

/**
 * Cancel order: dispatched by `ref.marketType` to that product's endpoint.
 *
 * Both paths take **exactly the same input shape** (`{exchange, symbol,
 * orderId}`, see `cancelPerpOrderRequest` and `/options/orders/cancel`); they
 * differ only in which exchange endpoint they hit and the error-code copy
 * table. So this is a dispatcher, not a third implementation — neither
 * trading page's hook changed a line; the position management page just
 * picks one of them for the user.
 *
 * Writes were **not** unified under `/positions/*` along with reads:
 * cancelling must actually hit the exchange, so it goes through each
 * product's own route that really issues the instruction.
 */
export function useCancelActivityOrder() {
  const perp = useCancelPerpOrder();
  const option = useCancelOptionOrder();
  return {
    isPending: perp.isPending || option.isPending,
    /**
     * `onSuccess` fires only after an actual cancel: callers use it to close
     * the confirm dialog. On failure the dialog stays so the user can retry —
     * both paths' failure messages are already toasted by their own hooks.
     */
    cancel: (row: ActivityOrder, onSuccess?: () => void) => {
      const req = {
        exchange: row.ref.exchange,
        // Cancel under this row's own account (#830), not the one selected
        // on the page
        accountId: row.accountId,
        symbol: row.ref.symbol,
        orderId: row.orderId,
      };
      const opts = onSuccess ? { onSuccess } : {};
      if (row.ref.marketType === 'perp') {
        perp.mutate(req, opts);
      } else {
        option.mutate(req, opts);
      }
    },
  };
}

/**
 * Cancel a conditional order: the exchange side (plan orders) goes through
 * `/perps/plan-orders/cancel` — it must actually cancel that trigger order
 * at the exchange; the platform side (strategy legs) goes through
 * `/positions/trigger-orders/{id}/cancel` — it only changes the local row,
 * and engine's CAS misses on revision+1 and re-reads.
 *
 * The two must never share one button implementation: even a failed cancel
 * means different things — for the former the exchange rejected it, for the
 * latter the leg already triggered and the order sent on its behalf is in
 * flight.
 */
export function useCancelTriggerOrder() {
  const plan = useCancelPerpPlanOrder();
  const queryClient = useQueryClient();
  /**
   * Cancel one platform-side conditional order; returns the response body on
   * success, throws the translated reason on failure (shared by single and
   * batch cancel)
   */
  const cancelOne = async (id: string) => {
    const res = await api.positions['trigger-orders'][':id'].cancel.$post({
      param: { id },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => undefined);
      const code = body && 'error' in body ? body.error : undefined;
      throw new Error(
        code === 'not_cancelable'
          ? t('order-conditional-order-has-already-triggered-has')
          : // A position-level option leg while its long lives (#1492
            // phase 6): only the position's protection set removes it.
            // "Try again shortly" would send the user round the same 409
            code === 'position_protection_active'
            ? t('tpsl-position-protection-active')
            : t('order-cancel-failed-please-try-again-shortly'),
      );
    }
    return res.json();
  };
  const platform = useMutation({
    mutationKey: ['activity_trigger_cancel'],
    mutationFn: cancelOne,
    onSuccess: (body) => {
      // Only the local list is invalidated here; reconciliation with the
      // exchange is pushed centrally by the MutationCache-level onSuccess in
      // providers.tsx by mutationKey (both `activity_*` products are pushed —
      // this table mixes perp and option rows, and the endpoint only takes a
      // conditional order id, so it can't tell which side this one belongs to)
      invalidateActivity(queryClient);
      // Audit T4: when an entry trigger order is cancelled, the same group's
      // timed close has nothing left to close, so the server cancels it too —
      // two rows vanish from the panel at once, which looks like the wrong
      // thing was cancelled unless we say so
      const siblings =
        body && 'canceledSiblings' in body ? body.canceledSiblings : undefined;
      toast.success(
        siblings
          ? t('order-conditional-order-canceled-siblings-scheduled-close', {
              siblings,
            })
          : t('order-conditional-order-canceled'),
      );
    },
    onError: (e: Error) => toast.error(e.message),
  });
  /**
   * Cancel **a group** of platform-side conditional orders (one row in the
   * panel's "止盈止损" (TP/SL) column = all legs of one order).
   *
   * Sent one at a time, not concurrently: cancelling is a write, and three
   * concurrent requests from one click only make rate limiting and audit
   * logs harder to read, while the count here is in single digits.
   *
   * **One failure doesn't swallow the rest**; the result reports per-leg
   * counts truthfully: one of three having just triggered (uncancellable)
   * really happens, and by then the other two were cancelled — reporting the
   * whole batch as failed makes the user think protection is still there;
   * reporting only success makes them think all three are gone.
   */
  const platformGroup = useMutation({
    mutationKey: ['activity_trigger_cancel_group'],
    mutationFn: async (ids: string[]) => {
      let done = 0;
      const failures: string[] = [];
      for (const id of ids) {
        try {
          await cancelOne(id);
          done++;
        } catch (e) {
          failures.push(e instanceof Error ? e.message : String(e));
        }
      }
      return { done, failures };
    },
    onSuccess: ({ done, failures }) => {
      invalidateActivity(queryClient);
      if (failures.length === 0) {
        toast.success(t('tpsl-done-protective-leg-canceled', { done }));
        return;
      }
      // Invalidate on partial failure too: the successful ones are gone and
      // the panel must catch up
      toast.error(
        t('tpsl-done-canceled-failed-could-not-canceled', {
          done,
          failed: failures.length,
        }),
      );
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return {
    isPending: plan.isPending || platform.isPending || platformGroup.isPending,
    /**
     * `opts.onSuccess` fires only after an actual cancel (same as
     * cancelPlatformSide): callers use it to close the confirm dialog. Both
     * paths must accept this parameter — if only the platform side did, the
     * same dialog wouldn't close when cancelling an exchange-side one, and
     * users, who can't tell the two paths apart, would just think "the
     * cancel didn't work".
     */
    cancelExchangeSide: (
      o: {
        exchange: ExchangeId;
        /** Account owning this plan order (the row's accountId, #830) */
        accountId: string;
        symbol: string;
        planOrderId: string;
      },
      opts?: { onSuccess?: () => void; onError?: (e: Error) => void },
    ) =>
      plan.mutate(
        {
          exchange: o.exchange,
          accountId: o.accountId,
          symbol: o.symbol,
          planOrderId: o.planOrderId,
        },
        opts,
      ),
    cancelPlatformSide: (
      id: string,
      opts?: { onSuccess?: () => void; onError?: (e: Error) => void },
    ) => platform.mutate(id, opts),
    /**
     * Cancel a whole group (all legs placed by one order); the result
     * reports per-leg counts
     */
    cancelPlatformGroup: (
      ids: string[],
      opts?: { onSuccess?: () => void; onError?: (e: Error) => void },
    ) => platformGroup.mutate(ids, opts),
  };
}
