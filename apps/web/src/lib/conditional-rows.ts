import {
  type ConditionalOrderView,
  formatDecimal,
  isBreakevenBackstop,
} from '@hoko/schemas';
// Relative path rather than `@/i18n`: these definitions are imported
// directly by the repo-root tests/, and `bun test` runs from the repo root
// and can't resolve vite's paths alias (same as lib/api.ts, lib/auth.ts)
import { t } from '../i18n';
import { platformLegQty } from './perp-leg-drafts';
import { labelOf } from './trigger-source-labels';

/**
 * The file is `.ts` not `.tsx`: there's no JSX here, and **the repo-root
 * tests/ imports it directly** — `tests/tsconfig.json` doesn't enable
 * `--jsx`, so changing the extension breaks compilation there entirely (for
 * the same reason `t()` is imported by relative path too, see above).
 *
 * Shared definitions for **row-level display** of platform-side conditional
 * orders (`conditional_orders`): type name, status name, and the reason on
 * a terminated row.
 *
 * Why shared: the same leg now appears in three places — the option panel's
 * "当前委托" (Open orders) sub-tab (managed + recently terminated), the order
 * history column (long-term archive), and the position management page.
 * With each writing its own status mapping, "执行失败" (Execution failed)
 * would be danger-colored in one place and gray in another, and "why it
 * failed" would print in only one of them.
 */

export const CONDITIONAL_KIND_TEXT: Record<
  ConditionalOrderView['kind'],
  string
> = {
  entry: t('positions-entry-trigger'),
  timed_close: t('positions-scheduled-close'),
  tp: t('perp-take-profit'),
  sl: t('perp-stop-loss'),
};

/**
 * A conditional row's kind as printed: the breakeven backstop (#1488) is a
 * `sl` row but not a stop the user set, so it gets its own name everywhere a
 * row says what it is (history, cancel confirmations)
 */
export function conditionalKindText(l: ConditionalOrderView): string {
  return isBreakevenBackstop(l)
    ? t('tpsl-breakeven-backstop')
    : CONDITIONAL_KIND_TEXT[l.kind];
}

export const CONDITIONAL_STATUS_TEXT: Record<
  ConditionalOrderView['status'],
  string
> = {
  pending: t('perp-pending-activation'),
  active: t('tpsl-monitoring'),
  triggered: t('perp-executing'),
  done: t('option-executed'),
  canceled: t('order-canceled'),
  failed: t('option-execution-failed'),
  expired: t('order-expired'),
};

/**
 * Terminal: this leg won't change again (no cancel/amend entry points; the
 * row is drawn in terminated style)
 */
const TERMINATED: ReadonlySet<ConditionalOrderView['status']> = new Set([
  'failed',
  'expired',
  'canceled',
]);

export function isTerminatedLeg(l: ConditionalOrderView): boolean {
  return TERMINATED.has(l.status);
}

/**
 * Failure reason code → a sentence users understand. **One-to-one with
 * engine's `FAIL_REASON_TEXT`** (there it's the notification body, here the
 * panel row; the same code must read the same in both, or the push a user
 * receives contradicts the row they open). engine has separate terminal
 * sentences for a few codes (`FAIL_REASON_TEXT_FINAL`); this table only
 * serves terminal rows, so those codes use the terminal sentences.
 *
 * **Allowlist only**: besides these codes, `conditional_orders.error` may
 * hold strings like `chain: <upstream original text>` carrying exchange
 * response payloads — those have contained account fragments and internal
 * identifiers and must not be printed in the UI (same boundary as
 * [[credential-scrub-registry]]). On no match write nothing; the row still
 * shows the "执行失败" (Execution failed) status, and the exact code is in
 * the logs.
 */
const FAIL_REASON_TEXT: Record<string, string> = {
  no_position: t('tpsl-no-matching-position-may-already-closed'),
  position_gone: t('tpsl-no-matching-position-may-already-closed'),
  position_closed: t('tpsl-position-closed-manually-hoko-so-protection'),
  nothing_closable: t('tpsl-nothing-closable-right-now-orders-flight'),
  close_locked: t('tpsl-another-close-contract-still-processing'),
  close_lock_lost: t('tpsl-close-lock-lapsed-before-placing'),
  price_band_blocked: t('tpsl-opposite-price-outside-price-band'),
  meta_unavailable: t('tpsl-contract-parameters-unavailable'),
  no_liquidity: t('tpsl-no-tradable-quote-other-side'),
  book_unavailable: t('tpsl-order-book-unavailable'),
  no_mark: t('tpsl-mark-price-unavailable'),
  no_multiplier: t('tpsl-contract-multiplier-unavailable'),
  insufficient_balance: t('perp-insufficient-available-margin'),
  invalid_limit_price: t('tpsl-order-price-not-valid'),
  custom_price_missing: t('tpsl-strategy-has-no-custom-order-price'),
  price_option_missing: t(
    'tpsl-order-price-source-strategy-specifies-unavailable',
  ),
  contract_expired: t('tpsl-contract-has-expired'),
  contract_not_found: t('tpsl-contract-delisted-not-tradable'),
  no_trade_permission: t('tpsl-api-key-lacks-trade-permission'),
  market_circuit_open: t('tpsl-exchange-market-data-connection-unhealthy'),
  persist_failed: t('tpsl-order-could-not-persisted'),
  attempt_id_burnt: t('tpsl-previous-submission-had-unknown-outcome-resending'),
  pre_write_timeout: t('tpsl-exchange-timed-out-before-order-sent'),
  entry_cancel_failed: t('tpsl-trigger-order-same-group-could-not'),
  source_cancel_failed: t('tpsl-entry-orders-unfilled-remainder-could-not'),
  // These three codes use engine's **terminal** sentences
  // (FAIL_REASON_TEXT_FINAL): this table only gives reasons for terminal
  // rows, and on a terminal row they mean "retries exhausted, given up", not
  // "waiting to recheck" (#520)
  source_fill_unverified: t('tpsl-entry-order-canceled-but-fill-could'),
  source_gone_unverified: t('tpsl-exchange-reports-entry-order-no-longer'),
  ioc_fill_unverified: t('tpsl-order-accepted-but-fill-could-not'),
  execute_threw: t(
    'tpsl-internal-error-interrupted-execution-retrying-shortly',
  ),
  entry_in_flight_timeout: t('tpsl-timed-out-waiting-trigger-order-same'),
  account_inactive: t('tpsl-exchange-account-has-unlinked'),
  plan_request_missing: t('tpsl-owning-trigger-order-record-no-longer'),
  plan_rejected: t('tpsl-owning-trigger-order-rejected-exchange'),
};

/**
 * Why this row is gone — a sentence **for terminal rows only**.
 *
 * `expired` deliberately ignores `error`: it's written by the wrap-up path,
 * which has no rejection reason to write. This sentence ("合约到期前未触发"
 * (not triggered before contract expiry)) is the answer the user wants —
 * "where did my order go". A user's own cancel (canceled with no error)
 * gets nothing either: they know they cancelled it.
 */
export function conditionalFailReason(
  l: ConditionalOrderView,
): string | undefined {
  if (l.status === 'expired')
    return t('tpsl-contract-expired-before-triggered');
  if (!isTerminatedLeg(l)) return undefined;
  return l.error ? FAIL_REASON_TEXT[l.error] : undefined;
}

/**
 * What this leg's trigger source is called. Copy and parsing are both in
 * `labelOf` in `lib/trigger-source-labels` (only there, Issue #298): both
 * option and perp source sets, `basis` taking precedence over `source`,
 * unknown source codes passed through as is. Only an entry-point name stays
 * here, shared by the panel's managed rows, terminated-row briefs and the
 * option amend dialog.
 */
export function triggerSourceLabel(
  trigger: NonNullable<ConditionalOrderView['trigger']>,
): string {
  return labelOf(trigger);
}

/**
 * **One-line brief** of the trigger condition (`权利金 ≤ 0.05` (premium ≤
 * 0.05)), for places like the history list that only need to say "what it
 * was waiting for".
 *
 * Deliberately different from the option panel's `conditionalTriggerText`:
 * that one distinguishes a trailing leg's activation price, extreme and
 * actual trigger line (on managed rows these move every second, and
 * vagueness misleads); a terminated row is a frozen snapshot, so writing
 * out the original line is enough. Timed closes have no price line and
 * return undefined; the caller writes the time.
 */
export function conditionalTriggerBrief(
  l: ConditionalOrderView,
): string | undefined {
  if (!l.trigger) return undefined;
  const src = triggerSourceLabel(l.trigger);
  return `${src} ${l.trigger.direction === 'risesTo' ? '≥' : '≤'} ${l.trigger.price}`;
}

/**
 * Brief for the quantity cell.
 *
 * A protection leg's `quantity` is a **ratio** (%), not contracts — printing
 * a bare `100` reads as 100 contracts. When `baseQty` is set, the real
 * protected size = baseQty × ratioPct% (standalone tracking orders always
 * write ratioPct=100 with the real size in baseQty), so the size is printed
 * instead of the ratio, same definition as the perp panel's `qtyLabel`:
 * showing just "100%" would misreport a partial 0.5 BTC protection as the
 * whole position.
 */
export function conditionalQtyBrief(l: ConditionalOrderView): string {
  if (l.quantity === undefined) return '—';
  if (l.kind !== 'tp' && l.kind !== 'sl') return l.quantity;
  // The backstop closes "group base − group closed" (#1488), not 100% of it
  if (isBreakevenBackstop(l)) return t('tpsl-breakeven-backstop-remaining');
  if (l.baseQty) {
    // The one sizing rule (#1679): what the leg/group already closed is
    // deducted — a staged group's SL no longer reads the frozen base after
    // TP1 filled. No position here, so no position cap (0 = uncapped)
    const size = platformLegQty(l, 0);
    // String() would print 0.01 × 70% as 0.007000000000000001 (#399)
    if (Number.isFinite(size) && size > 0) return formatDecimal(size, 8);
  }
  return `${l.quantity}%`;
}
