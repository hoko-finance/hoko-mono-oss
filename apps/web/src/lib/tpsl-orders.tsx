import type {
  ConditionalAmendRequest,
  OptionProtectionSetReceipt,
  OptionProtectionSetRequestInput,
  ProtectionReceiptItem,
  TpslCancelResult,
} from '@hoko/schemas';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { syncActivityAfterMutation } from '@/lib/activity-sync';
import { api } from '@/lib/api';
import { patchConditionalLegCache } from '@/lib/tpsl-cache-patch';

/**
 * The TP/SL loop **after** placing an order: amend one managed leg, and the
 * option position's protection set. The per-order attach / cancel / rebind /
 * position batch attach hooks went with #1492 stage 7 (option TP/SL is
 * edited per position).
 *
 * Endpoints are always keyed by semantic ids (`conditionalOrderId`, never a
 * bare id) — panel rows carry the exchange orderId, the local order id and
 * the leg id, and wiring the wrong one costs a silent 404.
 */

/**
 * Server error code → user-readable copy (codes with different remediation
 * advice must not be merged)
 */
export const TPSL_ERROR_TEXT: Record<string, string> = {
  order_not_found: t('tpsl-order-not-found-refresh-try-again'),
  not_option_order: t('tpsl-not-option-order'),
  not_open_position_order: t('tpsl-only-entry-orders-can-have-tp'),
  order_not_open_or_filled: t('tpsl-order-canceled-expired-so-tp-sl'),
  tpsl_already_active: t('tpsl-order-already-has-active-tp-sl'),
  exchange_attached_tpsl: t('tpsl-orders-tp-sl-rests-exchange-hoko'),
  position_gone: t('tpsl-there-no-position-contract-any-more'),
  position_lots_ambiguous: t('tpsl-position-contract-does-not-line-up'),
  position_lots_pending: t('perp-just-filled-entry-lot-still-being'),
  // Since the lot ledger went live, `scope_not_available` is no longer
  // produced by the server ("应用到全部仓位" (Apply to all positions) is
  // enabled); the copy stays for compatibility with servers not yet updated
  // during the gradual rollout
  scope_not_available: t('tpsl-apply-all-positions-not-supported-yet'),
  position_partially_foreign: t('tpsl-part-position-not-opened-through-hoko'),
  position_ledger_unavailable: t('tpsl-accounts-entry-lot-ledger-still-being'),
  no_position: t('tpsl-no-matching-position-found-sync-try'),
  anchor_unavailable: t('tpsl-no-usable-anchor-order-price-average'),
  tpsl_legs_in_flight: t('tpsl-tp-sl-orders-already-placed-flight'),
  child_order_cancel_failed: t('tpsl-failed-cancel-tp-sl-orders-already'),
  revision_conflict: t('tpsl-leg-just-changed-refresh-try-again'),
  invalid_status: t('tpsl-leg-has-already-triggered-has-ended'),
  field_not_amendable: t('tpsl-field-cannot-amended-staged-ratios-trigger'),
  trailing_activated: t('tpsl-trailing-tp-sl-already-active-so'),
  /**
   * Audit M3: the new trigger price lands on the wrong side of the current
   * price, and once stored the engine closes the position on its next round.
   * Replying "修改失败" (amend failed) makes users think it's a network issue;
   * it must say clearly "this price would fill right now".
   */
  trigger_price_crossed: t('tpsl-new-trigger-sits-side-would-fire'),
  /**
   * #225: the hard stop price was amended to the wrong side of the current
   * price. Worded separately from trigger_price_crossed: a trailing leg's
   * "触发价" (trigger price) is the activation price, and saying "trigger
   * price" would send users to edit the wrong field.
   */
  hard_stop_crossed: t('tpsl-new-hard-stop-side-would-trigger'),
  /**
   * Platform-leg PATCH has long returned this code (SL amended beyond the
   * liquidation line, review item 7), but this table didn't have it, so users
   * only saw the fallback "操作失败（sl_beyond_liquidation）" (operation
   * failed). Same sentence as the order table.
   */
  sl_beyond_liquidation: t('perp-stop-sits-beyond-liquidation-price-so'),
  no_changes: t('tpsl-nothing-changed'),
  // —— Plan order amend (#1454): entry triggers and timed closes ——
  // An entry's direction is derived from the current price, so without it
  // the server refuses rather than guess
  trigger_reference_unavailable: t(
    'tpsl-trigger-source-price-unavailable-direction',
  ),
  close_at_in_past: t('option-scheduled-close-time-has-passed-pick'),
  close_at_after_expiry: t(
    'option-scheduled-close-cannot-later-than-contracts',
  ),
  custom_price_required: t('option-enter-valid-custom-order-price'),
  invalid_quantity: t('perp-invalid-order-size-please-enter'),
  min_size_not_met: t('perp-size-below-contracts-minimum-order-size'),
  invalid_quantity_step: t('perp-size-does-not-match-contracts-step'),
  contract_not_found: t('perp-contract-has-delisted-not-tradable-pick'),
  close_in_progress: t('tpsl-close-flight-contract-please-try-again'),
  // The few seconds when a leg just fired and its proxy order is being sent:
  // any judgment now is illusory; all we can do is wait for it to settle
  tpsl_leg_triggering: t('tpsl-tp-sl-just-fired-order-being'),
  lock_lost: t('tpsl-operation-took-too-long-lock-released'),
  tpsl_order_busy: t('tpsl-orders-tp-sl-being-changed-elsewhere'),
  // Pre-write read timeout (#560): nothing was submitted to the exchange;
  // same sentence as perp-orders
  pre_write_timeout: t('tpsl-exchange-timed-out-nothing-sent-safe'),
  lock_unavailable: t('tpsl-service-busy-lock-service-unavailable-please'),
  template_not_found: t('perp-tp-sl-strategy-no-longer-exists'),
  template_scope_mismatch: t('tpsl-selected-strategy-does-not-apply-options'),
  template_mode_mismatch: t('perp-selected-strategy-does-not-apply-pro'),
  template_invalid: t('perp-selected-strategys-rules-unavailable-pick-another'),
  ref_price_unavailable: t(
    'tpsl-trigger-sources-reference-price-underlying-index',
  ),
  // The two auth kinds used to fall to the fallback "操作失败（invalid_key）"
  // (operation failed); same basis as the order table
  invalid_key: t('perp-api-key-no-longer-valid-connect'),
  // The Key is fine and rebinding won't help (Issue #410); same copy as the
  // options panel, with the egress IP in the workbench's top notice
  ip_rejected: t('option-exchange-rejected-hokos-server-ip-add'),
  /**
   * #1492: the option position's TP/SL is a protection set now, and the
   * per-leg writers refuse to change it on their own (a single leg's PATCH,
   * a single leg's cancel). This bundle routes those edits to the set
   * editor, so the code mostly reaches a dialog opened before the switch, or
   * a race with the first save
   */
  position_protection_active: t('tpsl-position-protection-active'),
};

function tpslMessage(
  status: number,
  code: string | undefined,
  texts: Readonly<Record<string, string>> = TPSL_ERROR_TEXT,
): string {
  if (code && texts[code]) return texts[code];
  if (status === 429) return t('perp-too-many-requests-please-try-again');
  if (status === 503) return t('tpsl-service-busy-please-try-again-shortly');
  return t('tpsl-operation-failed-v0-please-try-again', {
    v0: code ? t('option-code', { code }) : '',
  });
}

/**
 * Error thrown on failure: carries the server's context (list of in-flight
 * child orders / current version)
 */
export class TpslError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly body: {
      inFlight?: TpslCancelResult['inFlight'];
      currentRevision?: number;
      orders?: { localOrderId: string; filledBaseQty: string }[];
    },
  ) {
    super(message);
    this.name = 'TpslError';
  }
}

async function unwrap<T>(
  res: {
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  },
  texts?: Readonly<Record<string, string>>,
): Promise<T> {
  const body = (await res.json().catch(() => undefined)) as
    | (Record<string, unknown> & { error?: string })
    | undefined;
  if (!res.ok || !body || 'error' in body) {
    const code = body?.error as string | undefined;
    throw new TpslError(tpslMessage(res.status, code, texts), code, {
      ...(body?.inFlight
        ? { inFlight: body.inFlight as TpslCancelResult['inFlight'] }
        : {}),
      ...(typeof body?.currentRevision === 'number'
        ? { currentRevision: body.currentRevision }
        : {}),
      ...(body?.orders
        ? {
            orders: body.orders as {
              localOrderId: string;
              filledBaseQty: string;
            }[],
          }
        : {}),
    });
  }
  return body as T;
}

/**
 * ## The failure path must refresh too
 *
 * The success path is pushed uniformly by providers.tsx's MutationCache-level
 * onSuccess (criteria in lib/post-mutation-sync.ts), but **failures don't go
 * through that exit** — and the reject reasons of these endpoints are mostly
 * precisely "the data in your hands is stale": `revision_conflict` (the leg
 * was just changed elsewhere), `invalid_status` / `tpsl_leg_triggering` (the
 * leg already fired), `order_not_found` / `order_not_open_or_filled` (the
 * order is terminal), `tpsl_already_active`, `position_gone`. The copy tells
 * users to "refresh and retry", yet nothing refreshes, so retrying right away
 * just hits the same 409 again until the panel's 10s poll fixes it on its own.
 *
 * So every onError also calls invalidate, the same trade-off as the perp-side
 * hooks of the same kind (see the usePerpInvalidate comment in
 * lib/perp-orders.ts). The cost of a wasted refresh on validation rejects
 * (template unavailable and the like) is far smaller than "the reject says
 * refresh, the UI doesn't".
 */

/**
 * Refresh after a protection set write: the same path as place, cancel /
 * amend and close (lib/activity-sync.ts) — refresh locally once, then push
 * a reconciliation round with the exchange.
 *
 * This used to only invalidate the cache without pushing a sync, so in the
 * same "当前委托" (Open orders) table, a canceled limit order vanished in half
 * a second, while a canceled TP/SL group waited for the read endpoint's
 * staleness threshold plus panel polling, its protection legs disappearing
 * only half a minute later — users thought the cancel failed and clicked
 * again.
 */
function useTpslInvalidate() {
  const queryClient = useQueryClient();
  return () => syncActivityAfterMutation(queryClient, ['option']);
}

/**
 * The managed-leg amend is **cross-product**: the same hook serves options
 * (amending legs on position/order rows) and perp platform monitoring legs
 * (current positions → attached protection → amend one). Refreshing only the
 * options side leaves the perp position snapshot (`perp-positions`, where the
 * platform leg's trigger price is printed) un-invalidated, and the amended row
 * only updates after the panel's 10s poll. Same criterion as
 * BOTH_MARKETS_PREFIXES in lib/post-mutation-sync.ts — the two must match, or
 * the failure and success paths refresh different things.
 */
function useConditionalAmendInvalidate() {
  const queryClient = useQueryClient();
  return () => syncActivityAfterMutation(queryClient, ['perp', 'option']);
}

/**
 * Amend a managed leg (trigger price / execution type / ratio): idempotent via
 * expectedRevision CAS
 */
export function useAmendConditional() {
  const queryClient = useQueryClient();
  const invalidate = useConditionalAmendInvalidate();
  return useMutation({
    mutationKey: ['tpsl_amend'],
    mutationFn: async (args: {
      conditionalOrderId: string;
      patch: ConditionalAmendRequest;
    }) =>
      unwrap<{ ok: true; revision: number }>(
        // `/positions/trigger-orders/{conditionalOrderId}` since #1489 (next
        // to its cancel); the old `/options/conditional-orders/{id}` alias
        // was removed with #1492 stage 7
        await api.positions['trigger-orders'][':conditionalOrderId'].$patch({
          param: { conditionalOrderId: args.conditionalOrderId },
          json: args.patch,
        }),
      ),
    onSuccess: (r, args) => {
      // Write the new value (with the new revision) into both caches before
      // invalidating; reasons in the header comment of lib/tpsl-cache-patch.ts
      void patchConditionalLegCache(queryClient, args, r.revision);
      invalidate();
      toast.success(t('tpsl-updated'));
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Refusal codes of the option protection set editor (`PUT
 * /options/positions/protection`, #1492) and of its receipt items, on top of
 * the shared TP / SL table. Every code the route and its service can answer
 * has a line here or in `TPSL_ERROR_TEXT`; the shape codes reuse the
 * sentences the option rule forms already show for the same rule, so one
 * rule never reads two ways.
 */
export const OPTION_PROTECTION_ERROR_TEXT: Record<string, string> = {
  ...TPSL_ERROR_TEXT,
  protection_stale: t('tpsl-protection-changed-elsewhere-reloaded'),
  idempotency_conflict: t('perp-order-contents-changed-within-same-submission'),
  exchange_not_supported: t('tpsl-option-protection-exchange-not-supported'),
  contract_expiry_unknown: t('tpsl-option-protection-expiry-unknown'),
  contract_expired: t('tpsl-option-protection-contract-expired'),
  instrument_meta_unavailable: t(
    'tpsl-option-protection-instrument-unavailable',
  ),
  position_check_unavailable: t('tpsl-option-protection-position-unavailable'),
  short_position_unsupported: t('tpsl-option-protection-short-unsupported'),
  leg_not_adoptable: t('tpsl-option-protection-leg-not-adoptable'),
  trigger_source_not_amendable: t(
    'tpsl-option-protection-source-not-amendable',
  ),
  leg_kind_not_amendable: t('tpsl-option-protection-kind-not-amendable'),
  qty_exceeds_position: t('perp-leg-size-exceeds-position'),
  qty_off_grid: t('perp-leg-size-off-lot-grid'),
  qty_below_min_size: t('perp-leg-size-below-min-size'),
  duplicate_leg_price: t('perp-leg-duplicate-price'),
  // Shape of the set (`optionProtectionSetError`): the option rule forms'
  // own sentences where they fit this list (the forms' "same source"
  // sentence explains it by lowering, which this editor doesn't do)
  mixed_trigger_sources: t('tpsl-option-protection-one-source-per-side'),
  multiple_trailing: t('tpsl-several-trailing-rules-one-side-cannot'),
  mixed_kinds: t('tpsl-fixed-trailing-rules-cannot-mixed-trailing'),
  partial_ratio: t('tpsl-lone-trailing-rule-must-close-100'),
  too_many_stages: t('tpsl-staged-exits-allow-most-6-fixed'),
  staged_limit_unsupported: t('tpsl-staged-stop-loss-rules-must-execute'),
  breakeven_without_tp: t('perp-breakeven-needs-take-profit'),
  breakeven_tp_closes_all: t('perp-breakeven-tp-closes-all'),
  breakeven_requires_premium: t('tpsl-break-even-requires-option-mark-price'),
  // Planning a new leg against the live prices
  trigger_reference_unavailable: t(
    'tpsl-option-protection-reference-unavailable',
  ),
  activation_not_favorable: t(
    'tpsl-option-protection-activation-not-favorable',
  ),
  leg_unplannable: t('tpsl-option-protection-leg-unplannable'),
  spread_callback_unsupported: t(
    'tpsl-spread-retracement-cannot-used-orders-yet',
  ),
  // Receipt items (the write is one transaction: one failure rolls back all)
  order_gone: t('tpsl-option-protection-leg-gone'),
  layout_missing: t('perp-service-error-please-try-again-shortly'),
  platform_write_rolled_back: t('perp-platform-write-rolled-back'),
  platform_create_failed: t('perp-platform-write-rolled-back'),
  skipped_after_failure: t('perp-skipped-after-failure'),
  carrier_unsupported: t('perp-service-error-please-try-again-shortly'),
  internal_error: t('perp-service-error-please-try-again-shortly'),
};

/** A refusal / receipt code → its line (generic fallback names the code) */
export function optionProtectionErrorText(
  code: string | undefined,
  status = 422,
): string {
  return tpslMessage(status, code, OPTION_PROTECTION_ERROR_TEXT);
}

/**
 * One failed receipt item → its line. An outcome-unknown item (the platform
 * write may have landed) must not read as a rejection: it says "unknown,
 * refreshed — check before retrying", and nothing retries it.
 */
export function optionProtectionItemText(i: ProtectionReceiptItem): string {
  return i.ackUnknown
    ? t('tpsl-option-protection-item-outcome-unknown')
    : optionProtectionErrorText(i.error);
}

/**
 * Submit of the option protection set editor (`PUT
 * /options/positions/protection`, #1492 phase 5).
 *
 * Same contract as the perp editor's hook: the ack is per item; on full
 * success the dialog closes, otherwise it stays and annotates each row.
 * Never retried automatically — the editor makes a new idempotency key per
 * confirm and a retry is the user confirming again against reseeded data.
 * 409 `protection_stale` gets no toast: the dialog says "reloaded" in place
 * and reseeds.
 */
export function useSetOptionProtection() {
  const invalidate = useTpslInvalidate();
  return useMutation({
    mutationKey: ['tpsl_position_protection'],
    mutationFn: async (
      req: OptionProtectionSetRequestInput & { accountId: string },
    ) =>
      unwrap<OptionProtectionSetReceipt>(
        await api.options.positions.protection.$put({ json: req }),
        OPTION_PROTECTION_ERROR_TEXT,
      ),
    onSuccess: (r) => {
      invalidate();
      if (r.ok) {
        toast.success(t('tpsl-option-protection-updated'));
        return;
      }
      const missed = r.items.filter((i) => !i.ok);
      // Every miss is outcome-unknown: "may already be applied, check it",
      // not "partly updated" — a retry on that reading would double up
      toast.warning(
        missed.length && missed.every((i) => i.ackUnknown === true)
          ? t('tpsl-option-protection-outcome-unknown-refreshed', {
              unknown: missed.length,
            })
          : t('tpsl-option-protection-partly-updated'),
      );
    },
    onError: (e: Error) => {
      invalidate();
      if (e instanceof TpslError && e.code === 'protection_stale') return;
      toast.error(e.message);
    },
  });
}
